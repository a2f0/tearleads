//! Multi-page document pull, durable per-document peer-salt resolution,
//! `409` peer-refusal rebase/relay recovery, DEK/KEK log recovery, writer
//! authorization verification, and transactional projection materialization
//! for [`super::executor::DefaultSyncLaneExecutor`].

use std::collections::BTreeSet;

use loro::LoroDoc;
use serde_json::Value;
use tearleads_client::ports::{
    BulkCryptoPort, ClockPort, HttpPort, RngPort, SqlQuery, SqlValue, StoragePort,
};
use tearleads_client::repos::documents::{get_document, upsert_document};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, HistoryUpdateState, append_history_updates,
    list_queued_history_updates, save_history_checkpoint_cas,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};

use crate::crdt::{
    derive_peer_id, encode_base64, encode_version_vector, export_full_history_snapshot,
};
use crate::materializer::DocumentMaterializationInput;

use super::SyncError;
use super::document_pull::{
    ApplyPulledPageInput, judge_and_apply_pulled_document_page, pull_document_page,
};
use super::document_stale_heal_seal::extract_doc_org_id;
use super::document_sync_wire::{
    DocumentPeerFrontier, DocumentPullFrontier, DocumentSyncResponseWire,
};
use super::document_write::random_uuid_v4;
use super::executor::DefaultSyncLaneExecutor;
use super::executor_authz::build_document_write_authorizations_for_updates;
use super::executor_doc::MAX_STATE_STALE_RETRIES;
use super::executor_doc_purge::build_current_frontier;
use super::executor_keys::recover_document_deks_for_pull;
use super::executor_trust::fetch_and_verify_document_projection;
use super::http::SyncHttpClient;
use super::peer_rebase::{
    PeerRefusalKind, PeerRefusalRecovery, QueuedRangeBounds, plan_peer_refusal_recovery,
};
use super::projections_citations::HeldProjectionCitations;
use super::tail_settlement::reconstruct_document_from_storage;

const MAX_PULL_PAGES_PER_SYNC: u32 = 64;

/// Derives the deterministic per-document Loro peer ID when `documents.peer_salt`
/// is persisted (after a `409` peer-refusal rebase), falling back to `base_peer_id`
/// while `peer_salt` is `None`.
pub(super) fn resolve_document_peer_id<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    base_peer_id: u64,
    user_id: &str,
) -> Result<u64, SyncError> {
    let salt = get_document(storage, app_kind, local_id)?.and_then(|row| row.peer_salt);
    match salt {
        Some(ref s) if !s.is_empty() => derive_salted_peer_id(base_peer_id, user_id, local_id, s),
        _ => Ok(base_peer_id),
    }
}

pub(super) fn derive_salted_peer_id(
    base_peer_id: u64,
    user_id: &str,
    local_id: &str,
    peer_salt: &str,
) -> Result<u64, SyncError> {
    let base_str = base_peer_id.to_string();
    let seed = serde_json::to_string(&[base_str.as_str(), user_id, local_id, peer_salt])
        .map_err(|err| SyncError::Protocol(format!("failed to encode peer salt seed: {err}")))?;
    Ok(derive_peer_id(seed.as_bytes()))
}

#[allow(clippy::too_many_arguments)]
pub(super) fn pull_and_apply_all_pages<S, H, C, K>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    held_citations: &mut HeldProjectionCitations,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    doc_projection: &mut Value,
    now_iso: &str,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
{
    for attempt in 0..=MAX_STATE_STALE_RETRIES {
        let doc_peer_id = resolve_document_peer_id(
            storage,
            app_kind,
            local_id,
            exec.peer_id(),
            &exec.author().signer_user_id,
        )?;
        let (frontier, sent_cursor) = build_current_frontier(
            storage,
            app_kind,
            local_id,
            document_id,
            doc_projection,
            doc_peer_id,
        )?;
        match pull_document_page(client, &frontier) {
            Ok(first_page) => {
                return apply_response_and_drain_pages(
                    exec,
                    storage,
                    client,
                    crypto,
                    app_kind,
                    local_id,
                    document_id,
                    doc_projection,
                    &frontier,
                    sent_cursor.as_deref(),
                    first_page,
                    now_iso,
                );
            }
            Err(SyncError::HttpStatus {
                status: 409,
                code: Some(ref code),
                ..
            }) if code == "document_sync_state_stale" && attempt < MAX_STATE_STALE_RETRIES => {
                *doc_projection = fetch_and_verify_document_projection(
                    exec,
                    storage,
                    client,
                    held_citations,
                    document_id,
                    now_iso,
                )?;
            }
            Err(err) => return Err(err),
        }
    }
    Err(SyncError::Protocol(format!(
        "document pull exhausted state-stale retries for {document_id}"
    )))
}

#[allow(clippy::too_many_arguments)]
pub(super) fn apply_response_and_drain_pages<S, H, C, K>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    doc_projection: &Value,
    base_frontier: &DocumentPullFrontier,
    sent_cursor: Option<&str>,
    initial_response: DocumentSyncResponseWire,
    now_iso: &str,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let organization_id = extract_doc_org_id(doc_projection)?;
    let primary_container = doc_projection
        .get("documentManifest")
        .and_then(|m| m.get("state"))
        .and_then(|s| s.get("linkedContainerIds"))
        .and_then(Value::as_array)
        .and_then(|a| a.first())
        .and_then(Value::as_str)
        .map(str::to_owned);
    let doc_peer_id = resolve_document_peer_id(
        storage,
        app_kind,
        local_id,
        exec.peer_id(),
        &exec.author().signer_user_id,
    )?;
    let mut response = initial_response;
    let mut is_first_page = true;

    for _page in 0..MAX_PULL_PAGES_PER_SYNC {
        let deks = {
            let caller = exec.caller_keys().clone();
            recover_document_deks_for_pull(
                client,
                crypto,
                document_id,
                doc_projection,
                &response.updates,
                &caller,
                exec.known_container_keks_mut(),
            )?
        };
        let auths = build_document_write_authorizations_for_updates(
            doc_projection,
            &response.content_key_bundles,
            &response.updates,
            exec.group_policies(),
        )?;
        let proj_meta = DocumentMaterializationInput {
            local_id,
            document_id: Some(document_id),
            container_id: primary_container.as_deref(),
            organization_id: Some(organization_id.as_str()),
            icon: None,
            updated_at: now_iso,
        };
        let applied = judge_and_apply_pulled_document_page(
            storage,
            crypto,
            &response,
            &ApplyPulledPageInput {
                app_kind,
                local_id,
                organization_id: &organization_id,
                own_peer_id: doc_peer_id,
                deks: &deks,
                writer_public_keys: exec.signer_public_keys(),
                document_authorizations: &auths,
                is_first_page,
                sent_processed_cursor: if is_first_page { sent_cursor } else { None },
                rebuild_budget_bytes: None,
                projection_metadata: Some(&proj_meta),
                now_iso,
            },
        )?;
        exec.stats_mut().incr_pull_page();
        if !applied.has_more {
            return Ok(());
        }
        let Some(next_cursor) = response.pull_page.next_cursor.clone() else {
            return Ok(());
        };
        let mut next_frontier = base_frontier.clone();
        next_frontier.local_version_vector = Some(applied.frontier_version_vector);
        next_frontier.processed_through_update_id = None;
        next_frontier.pull_cursor = Some(next_cursor);
        response = pull_document_page(client, &next_frontier)?;
        is_first_page = false;
    }
    Err(SyncError::Protocol(format!(
        "document pull exceeded {MAX_PULL_PAGES_PER_SYNC} pages for {document_id}"
    )))
}

/// Runs [`plan_peer_refusal_recovery`] with a CSPRNG-sampled per-document
/// `peer_salt` (persisted atomically in `documents.peer_salt` only when the
/// history checkpoint CAS succeeds) and commits either a `Rebase` or `Relay`.
#[allow(clippy::too_many_arguments)]
pub(super) fn apply_peer_refusal_recovery<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
    storage: &mut S,
    rng: &mut R,
    base_peer_id: u64,
    user_id: &str,
    app_kind: &str,
    local_id: &str,
    kind: PeerRefusalKind,
    frontiers: &[DocumentPeerFrontier],
    now_iso: &str,
) -> Result<bool, SyncError> {
    let current_peer =
        resolve_document_peer_id(storage, app_kind, local_id, base_peer_id, user_id)?;
    let recon = reconstruct_document_from_storage(storage, app_kind, local_id, current_peer)?;
    let Some(mut doc_row) = get_document(storage, app_kind, local_id)? else {
        return Ok(false);
    };
    let queued = list_queued_history_updates(storage, app_kind, local_id)?;
    let queued_bounds: Vec<QueuedRangeBounds> = queued
        .iter()
        .filter_map(|row| match &row.state {
            HistoryUpdateState::QueuedLocal {
                partial: Some(p), ..
            }
            | HistoryUpdateState::Outbox {
                partial: Some(p), ..
            } => Some(QueuedRangeBounds {
                partial_start_version_vector: p.start_version_vector.clone(),
                partial_end_version_vector: p.end_version_vector.clone(),
            }),
            _ => None,
        })
        .collect();
    let prev_rev = recon.checkpoint.as_ref().map(|c| c.revision.clone());
    let consumed_row_ids: Vec<String> = recon
        .tail_rows
        .iter()
        .chain(&queued)
        .map(|row| row.id.clone())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    let (new_salt, new_peer) = sample_fresh_peer_salt(
        rng,
        &recon.doc,
        base_peer_id,
        current_peer,
        user_id,
        local_id,
    )?;
    let plan = plan_peer_refusal_recovery(
        &recon.doc,
        new_peer,
        kind,
        frontiers,
        doc_row.committed_version.as_deref(),
        &[doc_row.pending_base_version.as_deref()],
        &queued_bounds,
    )?;
    let (snap, end_vv, committed_version, update_bytes, salt_opt) = match plan {
        PeerRefusalRecovery::Rebase {
            committed_version,
            fork,
            update_bytes,
        } => (
            export_full_history_snapshot(&fork)?,
            encode_version_vector(&fork),
            committed_version,
            update_bytes,
            Some(new_salt.as_str()),
        ),
        PeerRefusalRecovery::Relay {
            committed_version,
            update_bytes,
        } => (
            // Fold full recon.doc (including QueuedLocal tail rows) into a
            // CAS-protected checkpoint so unsent edits survive relay failure.
            // Paired with `plan_peer_refusal_recovery` exporting `update_bytes`
            // from the same `recon.doc` (`peer_rebase.rs:238`).
            export_full_history_snapshot(&recon.doc)?,
            encode_version_vector(&recon.doc),
            committed_version,
            update_bytes,
            None,
        ),
        PeerRefusalRecovery::NothingToCut | PeerRefusalRecovery::NothingToRelay => {
            return Ok(false);
        }
    };
    let new_rev = random_uuid_v4(rng)?;
    let outbox_uid = random_uuid_v4(rng)?;
    commit_peer_recovery_cas(
        storage,
        &mut doc_row,
        &PeerRecoveryCommit {
            app_kind,
            local_id,
            expected_prev_rev: prev_rev.as_deref(),
            new_rev: &new_rev,
            snap: &snap,
            end_vv: &end_vv,
            outbox_uid: &outbox_uid,
            update_bytes: &update_bytes,
            committed_version: &committed_version,
            new_salt: salt_opt,
            consumed_row_ids: &consumed_row_ids,
            now_iso,
        },
    )
}

/// Inputs for an atomic, history-checkpoint-CAS-guarded peer-refusal recovery
/// commit (`Rebase` sets `new_salt: Some(...)`, `Relay` sets `new_salt: None`).
pub(super) struct PeerRecoveryCommit<'a> {
    pub(super) app_kind: &'a str,
    pub(super) local_id: &'a str,
    pub(super) expected_prev_rev: Option<&'a str>,
    pub(super) new_rev: &'a str,
    pub(super) snap: &'a [u8],
    pub(super) end_vv: &'a str,
    pub(super) outbox_uid: &'a str,
    pub(super) update_bytes: &'a [u8],
    pub(super) committed_version: &'a str,
    pub(super) new_salt: Option<&'a str>,
    pub(super) consumed_row_ids: &'a [String],
    pub(super) now_iso: &'a str,
}

pub(super) fn commit_peer_recovery_cas<S: StoragePort + ?Sized>(
    storage: &mut S,
    doc_row: &mut tearleads_client::repos::documents::DocumentRecord,
    input: &PeerRecoveryCommit<'_>,
) -> Result<bool, SyncError> {
    let saved = run_in_savepoint(storage, "exec_peer_recovery", |tx| {
        let ok = save_history_checkpoint_cas(
            tx,
            &DocumentHistoryCheckpoint {
                app_kind: input.app_kind.to_owned(),
                local_id: input.local_id.to_owned(),
                snapshot: encode_base64(input.snap),
                end_version_vector: input.end_vv.to_owned(),
                revision: input.new_rev.to_owned(),
                updated_at: input.now_iso.to_owned(),
            },
            input.expected_prev_rev,
        )?;
        if !ok {
            return Ok(false);
        }
        delete_history_rows_by_id(tx, input.app_kind, input.local_id, input.consumed_row_ids)?;
        append_outbox_row(
            tx,
            input.app_kind,
            input.local_id,
            input.outbox_uid,
            input.update_bytes,
            input.now_iso,
        )?;
        if let Some(salt) = input.new_salt {
            doc_row.peer_salt = Some(salt.to_owned());
        }
        doc_row.committed_version = Some(input.committed_version.to_owned());
        input.end_vv.clone_into(&mut doc_row.snapshot_end_version);
        input.now_iso.clone_into(&mut doc_row.updated_at);
        let _ = upsert_document(tx, doc_row)?;
        Ok(true)
    })?;
    Ok(saved)
}

fn sample_fresh_peer_salt<R: RngPort + ?Sized>(
    rng: &mut R,
    doc: &LoroDoc,
    base_peer_id: u64,
    current_peer: u64,
    user_id: &str,
    local_id: &str,
) -> Result<(String, u64), SyncError> {
    let vv = doc.oplog_vv();
    for _ in 0..32_u8 {
        let salt = random_uuid_v4(rng)?;
        let candidate = derive_salted_peer_id(base_peer_id, user_id, local_id, &salt)?;
        if candidate > 0 && candidate != current_peer && !vv.contains_key(&candidate) {
            return Ok((salt, candidate));
        }
    }
    Err(SyncError::Protocol(
        "failed to sample unused Loro peer salt".to_owned(),
    ))
}

fn delete_history_rows_by_id<S: StoragePort + ?Sized>(
    tx: &mut S,
    app_kind: &str,
    local_id: &str,
    row_ids: &[String],
) -> Result<(), RepoError> {
    for row_id in row_ids {
        let _ = tx.exec(&SqlQuery {
            sql: r#"DELETE FROM "document_history_updates"
               WHERE app_kind = ?1 AND local_id = ?2 AND id = ?3"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(app_kind.to_owned()),
                SqlValue::Text(local_id.to_owned()),
                SqlValue::Text(row_id.clone()),
            ],
        })?;
    }
    Ok(())
}

fn append_outbox_row<S: StoragePort + ?Sized>(
    tx: &mut S,
    app_kind: &str,
    local_id: &str,
    outbox_uid: &str,
    update_bytes: &[u8],
    now_iso: &str,
) -> Result<(), RepoError> {
    append_history_updates(
        tx,
        &[DocumentHistoryUpdate {
            id: format!("outbox:{outbox_uid}"),
            app_kind: app_kind.to_owned(),
            local_id: local_id.to_owned(),
            update_data: encode_base64(update_bytes),
            created_at: now_iso.to_owned(),
            state: HistoryUpdateState::Outbox {
                update_id: outbox_uid.to_owned(),
                rekey_count: 0,
                partial: None,
            },
        }],
    )
}
