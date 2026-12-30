//! Verified document purge proof fetching, submission, cryptographic
//! verification (`GET/POST /documents/{id}/purge`), terminal local checkpoint
//! pinning, local projection teardown, and deterministic post-purge recreation IDs.
//!
//! Aligned with `formal/tla/backup-restore/TerminalAnchors.tla`
//! (`PurgePinsNeverChange`, `CheckpointsNeverRegress`).

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::attachments::list_pending_attachments;
use tearleads_client::repos::calendar::delete_document_calendar;
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, DocumentPurgeCheckpoint, advance_access_manifest_checkpoint_along,
    record_document_purge_checkpoint,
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

use crate::sync::deletions::purge_path::settle_path;
use crate::sync::deletions::purge_standing::{PurgeGrounds, PurgeStanding, compare_with_verified};
use crate::sync::transport::http::SyncHttpClient;
use crate::sync::transport::manifest_epoch::hash_at_epoch;
use crate::sync::transport::remote_reset::run_sync_savepoint;
use crate::sync::trust::served_organization::settle_false_records;
use crate::sync::{
    SyncError, artifact_from_json, hex_lower, is_sha256_hex, validate_path_segment,
    verify_obligations,
};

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

/// Fetches a document purge proof via
/// `GET /documents/{documentId}/purge?documentCheckpointManifestHash=...`.
///
/// # Errors
/// Returns [`SyncError`] on invalid path ID/hash, HTTP failure, or malformed JSON.
pub fn fetch_document_purge_proof<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    document_id: &str,
    checkpoint_manifest_hash: Option<&str>,
) -> Result<Value, SyncError> {
    validate_path_segment(document_id, "documentId")?;
    let path = match checkpoint_manifest_hash {
        Some(hash) => {
            if !is_sha256_hex(hash) {
                return Err(SyncError::protocol(
                    "documentCheckpointManifestHash must be 64-char lowercase hex",
                ));
            }
            format!("/documents/{document_id}/purge?documentCheckpointManifestHash={hash}")
        }
        None => format!("/documents/{document_id}/purge"),
    };
    client.get_json_verified(storage, &path, true)
}

/// Submits a signed `document.purge` mutation via `POST /documents/{documentId}/purge`.
///
/// # Errors
/// Returns [`SyncError`] on invalid path ID or HTTP error.
pub fn submit_document_purge<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    document_id: &str,
    request_body: &Value,
) -> Result<Value, SyncError> {
    validate_path_segment(document_id, "documentId")?;
    let path = format!("/documents/{document_id}/purge");
    client.post_json_verified(storage, &path, Some(request_body), true)
}

struct ExtractedPurgeProof<'a> {
    proof_obj: &'a serde_json::Map<String, Value>,
    raw_event: &'a Value,
    raw_body: &'a Value,
    doc_manifest_hash: &'a str,
    doc_state: &'a serde_json::Map<String, Value>,
    doc_epoch: i64,
}

fn extract_purge_proof<'a>(
    proof: &'a Value,
    expected_document_id: &str,
    expected_organization_id: &str,
) -> Result<ExtractedPurgeProof<'a>, SyncError> {
    let proof_obj = proof
        .as_object()
        .ok_or_else(|| SyncError::protocol("document purge proof must be a JSON object"))?;
    if proof_obj.get("documentId").and_then(Value::as_str) != Some(expected_document_id) {
        return Err(SyncError::protocol(
            "document purge proof targets the wrong document",
        ));
    }
    let purge_event_bundle = proof_obj
        .get("purgeEvent")
        .and_then(Value::as_object)
        .ok_or_else(|| SyncError::protocol("document purge proof missing purgeEvent"))?;
    let raw_event = purge_event_bundle
        .get("event")
        .ok_or_else(|| SyncError::protocol("document purge proof missing purgeEvent.event"))?;
    let raw_body = purge_event_bundle
        .get("body")
        .ok_or_else(|| SyncError::protocol("document purge proof missing purgeEvent.body"))?;
    let doc_manifest = proof_obj
        .get("documentManifest")
        .and_then(Value::as_object)
        .ok_or_else(|| SyncError::protocol("document purge proof missing documentManifest"))?;
    let doc_manifest_hash = doc_manifest
        .get("manifestHash")
        .and_then(Value::as_str)
        .filter(|h| is_sha256_hex(h))
        .ok_or_else(|| {
            SyncError::protocol("document purge proof documentManifest missing valid manifestHash")
        })?;
    let doc_state = doc_manifest
        .get("state")
        .and_then(Value::as_object)
        .ok_or_else(|| {
            SyncError::protocol("document purge proof documentManifest missing state")
        })?;
    if doc_state.get("organizationId").and_then(Value::as_str) != Some(expected_organization_id) {
        return Err(SyncError::protocol(
            "document purge proof belongs to another organization",
        ));
    }
    let doc_epoch = doc_state
        .get("epoch")
        .and_then(Value::as_i64)
        .filter(|&e| e >= 1)
        .ok_or_else(|| SyncError::protocol("document purge proof missing positive state.epoch"))?;
    Ok(ExtractedPurgeProof {
        proof_obj,
        raw_event,
        raw_body,
        doc_manifest_hash,
        doc_state,
        doc_epoch,
    })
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

/// Cryptographically verifies a `DocumentPurgeProof` (settling the purge event's
/// ML-DSA-87 signature obligation BEFORE trusting any field), verifies admin
/// authorization along the authorizing container path via
/// [`verify_document_purge_event`], enforces monotonic `access_manifest_checkpoints`,
/// records the immutable `document_purge_checkpoints` pin, transitions any local
/// document record into terminal [`DocumentSyncFailure::RemotelyPurged`], and
/// deletes its materialized projections inside one savepoint.
///
/// # Errors
/// Returns [`SyncError`] on malformed proof, target/org mismatch, ML-DSA-87
/// signature refusal, unauthorized signer, checkpoint rollback, or pin equivocation,
/// and [`SyncError::MissingPurgeProof`] if the proof deletes another head than the one
/// this device has verified, or names another path.
#[allow(clippy::too_many_arguments)]
pub fn verify_and_commit_document_purge_proof<S: StoragePort + ?Sized>(
    storage: &mut S,
    proof: &Value,
    expected_document_id: &str,
    expected_organization_id: &str,
    purge_signer_public_key: &[u8],
    verified_authorizing_container_path: &Value,
    principal_policies: Option<&Value>,
    recreation_secret: Option<&[u8]>,
    app_kind: &str,
    now_iso: &str,
) -> Result<CommittedDocumentPurge, SyncError> {
    verify_and_commit_document_purge_proof_with_mode(
        storage,
        proof,
        expected_document_id,
        expected_organization_id,
        purge_signer_public_key,
        verified_authorizing_container_path,
        principal_policies,
        recreation_secret,
        app_kind,
        now_iso,
        DocumentPurgeLocalMode::MarkRemotelyPurgedDeleteProjections,
        &PurgeGrounds::default(),
        None,
    )
}

/// Verifies and commits a signed document purge proof using `local_mode` to
/// govern local row teardown vs read-only Recovery detachment.
///
/// # Errors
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

/// Verifies a signed terminal `document.purge` proof and commits the local
/// purge checkpoint and teardown/detachment state according to `local_mode`.
///
/// The proof has to follow from what this device has verified of the document and of
/// the folders on the path, or from what the caller has verified since: `grounds`.
/// This is compared where the copy is removed, so that nothing can move in between.
///
/// # Errors
/// Returns [`SyncError`] on malformed proof, target/org mismatch, ML-DSA-87
/// signature refusal, unauthorized signer, checkpoint rollback, or pin equivocation.
#[allow(clippy::too_many_arguments)]
pub(in crate::sync) fn verify_and_commit_document_purge_proof_with_mode<S: StoragePort + ?Sized>(
    storage: &mut S,
    proof: &Value,
    expected_document_id: &str,
    expected_organization_id: &str,
    purge_signer_public_key: &[u8],
    verified_authorizing_container_path: &Value,
    principal_policies: Option<&Value>,
    recreation_secret: Option<&[u8]>,
    app_kind: &str,
    now_iso: &str,
    local_mode: DocumentPurgeLocalMode,
    grounds: &PurgeGrounds,
    mut flush_dirty_session: Option<&mut DirtyPurgeFlush<'_, S>>,
) -> Result<CommittedDocumentPurge, SyncError> {
    let extracted = extract_purge_proof(proof, expected_document_id, expected_organization_id)?;

    let purge_event_hash = verify_purge_proof_cryptography(
        &extracted,
        expected_document_id,
        purge_signer_public_key,
        verified_authorizing_container_path,
        principal_policies,
    )?;

    // 3. Atomically advance manifest checkpoint, record terminal purge pin, and settle local state.
    let pin = DocumentPurgeCheckpoint {
        document_id: expected_document_id.to_owned(),
        organization_id: expected_organization_id.to_owned(),
        document_manifest_hash: extracted.doc_manifest_hash.to_owned(),
        purge_event_hash,
        updated_at: now_iso.to_owned(),
    };
    let path = verified_authorizing_container_path.as_array();
    let path = path.map_or(&[][..], Vec::as_slice);
    let committed_pin = run_sync_savepoint(storage, "commit_doc_purge", |tx| {
        let (_, standing, false_records) =
            compare_with_verified(tx, proof, path, expected_document_id)?;
        if standing != PurgeStanding::VerifiedHead && grounds.head.as_ref() != Some(&standing) {
            return Err(SyncError::MissingPurgeProof);
        }
        settle_path(tx, path, expected_organization_id, grounds, now_iso)?;
        settle_false_records(tx, false_records, now_iso)?;
        // Nothing comes after the state that was deleted.
        let last = AccessManifestCheckpoint {
            object_kind: "document".to_owned(),
            organization_id: expected_organization_id.to_owned(),
            object_id: expected_document_id.to_owned(),
            epoch: extracted.doc_epoch,
            manifest_hash: extracted.doc_manifest_hash.to_owned(),
            updated_at: now_iso.to_owned(),
        };
        let links = grounds.links_of_document();
        let shown_at = |epoch| hash_at_epoch(&last.manifest_hash, epoch, &links);
        let _ = advance_access_manifest_checkpoint_along(tx, &last, true, &shown_at)?;
        let recorded = record_document_purge_checkpoint(tx, &pin)?;
        replace_document_container_links(tx, expected_document_id, &[], now_iso)?;
        if let Some(doc_row) = find_document_by_server_id(tx, app_kind, expected_document_id)? {
            if doc_row.local_id != expected_document_id {
                replace_document_container_links(tx, &doc_row.local_id, &[], now_iso)?;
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
                app_kind,
                &doc_row,
                local_mode,
                now_iso,
                flushed_dirty,
            )?;
        }
        Ok(recorded)
    })?;

    let reclaimed = extracted
        .proof_obj
        .get("reclaimedBlobStorageKeys")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let recreation_document_id = match recreation_secret {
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
        reclaimed_blob_storage_keys: reclaimed,
        recreation_document_id,
    })
}

fn verify_purge_proof_cryptography(
    extracted: &ExtractedPurgeProof<'_>,
    expected_document_id: &str,
    purge_signer_public_key: &[u8],
    verified_authorizing_container_path: &Value,
    principal_policies: Option<&Value>,
) -> Result<String, SyncError> {
    // 1. Verify signed purge event and settle ML-DSA-87 signature FIRST.
    let ev_art = artifact_from_json(extracted.raw_event)?;
    let body_art = artifact_from_json(extracted.raw_body)?;
    let mut obligations = Obligations::new();
    let purge_event_hash = read_artifacts(
        [(Some(&body_art), "body"), (Some(&ev_art), "event")],
        |[body_val, ev_val]| {
            let verified = verify_signed_access_event(
                AccessEventBody::Value(body_val),
                ev_val,
                purge_signer_public_key,
                &mut obligations,
            )?;
            Ok(hex_lower(&verified.event_hash))
        },
    )??;
    verify_obligations(&obligations)?;

    // 1b. Verify `documentManifest.state` actually derives `documentManifest.manifestHash`.
    let state_art = artifact_from_json(&Value::Object(extracted.doc_state.clone()))?;
    read_artifacts([(Some(&state_art), "documentState")], |[state_val]| {
        derive_document_link_set_snapshot(state_val, Cited::Text(extracted.doc_manifest_hash))
            .map(|_| ())
    })??;

    // 2. Verify purge body, single-container link set, path contiguity, and admin authority.
    let evidence = crate::json_obj! {
        "event": crate::json_obj! { "eventHash": &purge_event_hash, "event": extracted.raw_event },
        "documentManifest": crate::json_obj! {
            "manifestHash": extracted.doc_manifest_hash,
            "state": extracted.doc_state,
        },
        "authorizingContainerPath": verified_authorizing_container_path,
        "expectedDocumentId": expected_document_id,
        "principalPolicies": principal_policies.cloned().unwrap_or(Value::Null),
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
