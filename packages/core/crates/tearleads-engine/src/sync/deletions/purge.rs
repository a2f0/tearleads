//! Verified document purge proof cryptographic verification, terminal local
//! checkpoint pinning, local projection teardown, and deterministic post-purge
//! recreation IDs.
//!
//! Aligned with `formal/tla/backup-restore/TerminalAnchors.tla`
//! (`PurgePinsNeverChange`, `CheckpointsNeverRegress`).

use serde_json::Value;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::attachments::list_pending_attachments;
use tearleads_client::repos::calendar::delete_document_calendar;
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, DocumentPurgeCheckpoint, advance_access_manifest_checkpoint_along,
    record_document_purge_checkpoint,
};
use tearleads_client::repos::container_attribution::{
    VerifiedAccessObjectKind, record_container_verified_attribution,
};
use tearleads_client::repos::documents::{
    DocumentSyncFailure, find_document_by_server_id, replace_document_container_links,
    set_document_sync_failure,
};
use tearleads_client::repos::history::has_queued_history_updates;
use tearleads_client::repos::search::delete_document_search_entry;
use tearleads_client::repos::unused_files::delete_synced_document_records;
use tearleads_client::sync::purge_ids::{PurgeReplacementDomain, derive_purge_replacement_id};
use tearleads_core::keying::container::access::{
    AccessEventBody, Cited, verify_signed_access_event,
};
use tearleads_core::keying::document::access::{
    derive_document_link_set_snapshot, verify_document_purge_event,
};
use tearleads_core::keying::{Obligations, read_artifacts};

use crate::materializer::delete_document_projections;
pub use crate::sync::deletions::purge_http::{fetch_document_purge_proof, submit_document_purge};
use crate::sync::deletions::purge_path::settle_path;
use crate::sync::deletions::purge_standing::{PurgeGrounds, PurgeStanding, compare_with_verified};
pub use crate::sync::deletions::purge_types::{DocumentPurgeCommitContext, VerifiedContainerPath};
use crate::sync::deletions::purge_wire::ParsedPurgeProof;
pub use crate::sync::deletions::purge_wire::verify_and_commit_document_purge_proof;
use crate::sync::provenance::access_records::{RawAccessEventRef, extract_access_event_from_raw};
use crate::sync::transport::manifest_epoch::hash_at_epoch;
use crate::sync::transport::remote_reset::run_sync_savepoint;
use crate::sync::trust::served_organization::settle_false_records;
use crate::sync::{SyncError, artifact_from_json, hex_lower, verify_obligations};

/// Result of verifying and committing a terminal document purge proof.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommittedDocumentPurge {
    /// Terminal `document_purge_checkpoints` pin recorded locally.
    pub purge_checkpoint: DocumentPurgeCheckpoint,
    /// Unauthenticated server-advisory list of reclaimed blob storage keys
    /// returned alongside `POST /purge` (NOT covered by the ML-DSA-87 purge
    /// event signature; callers must treat it only as a cache-eviction hint).
    pub reclaimed_blob_storage_keys: Vec<String>,
    /// Deterministic replacement document ID when `recreation_secret` was supplied.
    pub recreation_document_id: Option<String>,
}

/// Callback invoked inside `"commit_doc_purge"` right before local purge
/// settlement so an open dirty editing session can flush its unsaved edits
/// into Recovery atomically. Returns `true` when unsaved edits were flushed.
pub(in crate::sync) type DirtyPurgeFlush<'a, S> =
    dyn FnMut(&mut S, &str) -> Result<bool, SyncError> + 'a;

/// Local settlement policy when committing a verified document purge proof.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DocumentPurgeLocalMode {
    /// Marks any existing local row `RemotelyPurged` and deletes its materialized projections.
    MarkRemotelyPurgedDeleteProjections,
    /// Tears down clean local copies completely; preserves copies with unsynced
    /// offline edits, pending attachments, or backup-restore markers as read-only
    /// detached Recovery rows (`container_id = NULL`, `sync_failure = RemotelyPurged`).
    AutoTeardownCleanOrDetachDirty,
}

fn apply_local_document_purge_mode<S: StoragePort + ?Sized>(
    tx: &mut S,
    app_kind: &str,
    doc_row: &tearleads_client::repos::documents::DocumentRecord,
    local_mode: DocumentPurgeLocalMode,
    now_iso: &str,
    flushed_dirty_session: bool,
) -> Result<(), tearleads_client::repos::RepoError> {
    match local_mode {
        DocumentPurgeLocalMode::MarkRemotelyPurgedDeleteProjections => {
            let _ = set_document_sync_failure(
                tx,
                app_kind,
                &doc_row.local_id,
                &DocumentSyncFailure::RemotelyPurged {
                    message: "Document was terminally purged on the server".to_owned(),
                    attempted_at: now_iso.to_owned(),
                },
                now_iso,
            )?;
            delete_document_projections(tx, &doc_row.local_id)?;
        }
        DocumentPurgeLocalMode::AutoTeardownCleanOrDetachDirty => {
            let has_unsynced = flushed_dirty_session
                || doc_row.restored_from_backup
                || has_queued_history_updates(tx, app_kind, &doc_row.local_id)?
                || !list_pending_attachments(tx, &doc_row.local_id)?.is_empty();
            if has_unsynced {
                let _ = delete_document_search_entry(tx, &doc_row.local_id)?;
                delete_document_calendar(tx, &doc_row.local_id)?;
                let _ = tx.exec(&SqlQuery {
                    sql: r#"UPDATE "document_projection" SET container_id = NULL WHERE local_id = ?1"#
                        .to_owned(),
                    bindings: vec![SqlValue::Text(doc_row.local_id.clone())],
                })?;
                let _ = tx.exec(&SqlQuery {
                    sql: r#"UPDATE "documents" SET restored_from_backup = 0 WHERE app_kind = ?1 AND local_id = ?2"#
                        .to_owned(),
                    bindings: vec![
                        SqlValue::Text(app_kind.to_owned()),
                        SqlValue::Text(doc_row.local_id.clone()),
                    ],
                })?;
                let _ = set_document_sync_failure(
                    tx,
                    app_kind,
                    &doc_row.local_id,
                    &DocumentSyncFailure::RemotelyPurged {
                        message: "Document was terminally purged on the server".to_owned(),
                        attempted_at: now_iso.to_owned(),
                    },
                    now_iso,
                )?;
            } else {
                let _ = delete_synced_document_records(tx, app_kind, &doc_row.local_id)?;
                delete_document_projections(tx, &doc_row.local_id)?;
            }
        }
    }
    Ok(())
}

/// Verifies a parsed terminal `document.purge` proof and commits the local
/// purge checkpoint and teardown/detachment state according to `local_mode`.
///
/// The proof has to follow from what this device has verified of the document and of
/// the folders on the path, or from what the caller has verified since: `grounds`.
/// This is compared where the copy is removed, so that nothing can move in between.
///
/// # Errors
/// Returns [`SyncError`] on malformed proof, target/org mismatch, ML-DSA-87
/// signature refusal, unauthorized signer, checkpoint rollback, or pin equivocation.
pub(in crate::sync) fn verify_and_commit_parsed_purge_proof<S: StoragePort + ?Sized>(
    storage: &mut S,
    proof: &ParsedPurgeProof,
    ctx: &DocumentPurgeCommitContext<'_>,
    local_mode: DocumentPurgeLocalMode,
    grounds: &PurgeGrounds,
    mut flush_dirty_session: Option<&mut DirtyPurgeFlush<'_, S>>,
) -> Result<CommittedDocumentPurge, SyncError> {
    let expected_document_id = ctx.document_id.as_str();
    let expected_organization_id = ctx.organization_id.as_str();
    let purge_event_hash = verify_purge_proof_cryptography(proof, ctx)?;

    // 3. Atomically advance manifest checkpoint, record terminal purge pin, and settle local state.
    let pin = DocumentPurgeCheckpoint {
        document_id: expected_document_id.to_owned(),
        organization_id: expected_organization_id.to_owned(),
        document_manifest_hash: proof.doc_manifest_hash.clone(),
        purge_event_hash,
        updated_at: ctx.now_iso.to_owned(),
    };
    let standing_input = proof.standing_input(ctx.authorizing_path)?;
    let committed_pin = run_sync_savepoint(storage, "commit_doc_purge", |tx| {
        let (_, standing, false_records) =
            compare_with_verified(tx, &standing_input, ctx.document_id)?;
        if standing != PurgeStanding::VerifiedHead && grounds.head.as_ref() != Some(&standing) {
            return Err(SyncError::MissingPurgeProof);
        }
        settle_path(
            tx,
            ctx.authorizing_path,
            ctx.organization_id,
            grounds,
            ctx.now_iso,
        )?;
        settle_false_records(tx, false_records, ctx.now_iso)?;
        // Nothing comes after the state that was deleted.
        let last = AccessManifestCheckpoint {
            object_kind: "document".to_owned(),
            organization_id: expected_organization_id.to_owned(),
            object_id: expected_document_id.to_owned(),
            epoch: proof.doc_epoch,
            manifest_hash: proof.doc_manifest_hash.clone(),
            updated_at: ctx.now_iso.to_owned(),
        };
        let links = grounds.links_of_document();
        let shown_at = |epoch| hash_at_epoch(&last.manifest_hash, epoch, &links);
        let _ = advance_access_manifest_checkpoint_along(tx, &last, true, &shown_at)?;
        let recorded = record_document_purge_checkpoint(tx, &pin)?;
        if let Some(rec) = extract_access_event_from_raw(&RawAccessEventRef {
            object_kind: VerifiedAccessObjectKind::Document,
            organization_id: expected_organization_id,
            object_id: expected_document_id,
            epoch: 0,
            manifest_hash: None,
            event_hash: Some(&pin.purge_event_hash),
            event: &proof.raw_event,
            body: Some(&proof.raw_body),
        }) {
            record_container_verified_attribution(tx, &[rec])?;
        }
        replace_document_container_links(tx, expected_document_id, &[], ctx.now_iso)?;
        if let Some(doc_row) = find_document_by_server_id(tx, ctx.app_kind, expected_document_id)? {
            if doc_row.local_id != expected_document_id {
                replace_document_container_links(tx, &doc_row.local_id, &[], ctx.now_iso)?;
            }
            let flushed_dirty = if matches!(
                local_mode,
                DocumentPurgeLocalMode::AutoTeardownCleanOrDetachDirty
            ) && let Some(flush) = flush_dirty_session.as_mut()
            {
                flush(tx, &doc_row.local_id)?
            } else {
                false
            };
            apply_local_document_purge_mode(
                tx,
                ctx.app_kind,
                &doc_row,
                local_mode,
                ctx.now_iso,
                flushed_dirty,
            )?;
        }
        Ok(recorded)
    })?;

    let recreation_document_id = match ctx.recreation_secret {
        Some(secret) => Some(
            derive_purge_replacement_id(
                PurgeReplacementDomain::Document,
                expected_organization_id,
                expected_document_id,
                secret,
            )
            .map_err(|err| SyncError::Crypto(err.to_string()))?,
        ),
        None => None,
    };

    Ok(CommittedDocumentPurge {
        purge_checkpoint: committed_pin,
        reclaimed_blob_storage_keys: proof.reclaimed_blob_storage_keys.clone(),
        recreation_document_id,
    })
}

fn verify_purge_proof_cryptography(
    proof: &ParsedPurgeProof,
    ctx: &DocumentPurgeCommitContext<'_>,
) -> Result<String, SyncError> {
    // 1. Verify signed purge event and settle ML-DSA-87 signature FIRST.
    let ev_art = artifact_from_json(&proof.raw_event)?;
    let body_art = artifact_from_json(&proof.raw_body)?;
    let mut obligations = Obligations::new();
    let purge_event_hash = read_artifacts(
        [(Some(&body_art), "body"), (Some(&ev_art), "event")],
        |[body_val, ev_val]| {
            let verified = verify_signed_access_event(
                AccessEventBody::Value(body_val),
                ev_val,
                ctx.signer_public_key,
                &mut obligations,
            )?;
            Ok(hex_lower(&verified.event_hash))
        },
    )??;
    verify_obligations(&obligations)?;

    // 1b. Verify `documentManifest.state` actually derives `documentManifest.manifestHash`.
    let state_art = artifact_from_json(&Value::Object(proof.doc_state.clone()))?;
    read_artifacts([(Some(&state_art), "documentState")], |[state_val]| {
        derive_document_link_set_snapshot(state_val, Cited::Text(&proof.doc_manifest_hash))
            .map(|_| ())
    })??;

    // 2. Verify purge body, single-container link set, path contiguity, and admin authority.
    let evidence = crate::json_obj! {
        "event": crate::json_obj! { "eventHash": &purge_event_hash, "event": &proof.raw_event },
        "documentManifest": crate::json_obj! {
            "manifestHash": &proof.doc_manifest_hash,
            "state": &proof.doc_state,
        },
        "authorizingContainerPath": ctx.authorizing_path.as_value(),
        "expectedDocumentId": ctx.document_id.as_str(),
        "principalPolicies": ctx.principal_policies.cloned().unwrap_or(Value::Null),
    };
    let purge_evidence_art = artifact_from_json(&evidence)?;
    read_artifacts(
        [
            (Some(&body_art), "body"),
            (Some(&purge_evidence_art), "evidence"),
        ],
        |[body_val, evi_val]| verify_document_purge_event(body_val, evi_val),
    )??;
    Ok(purge_event_hash)
}
