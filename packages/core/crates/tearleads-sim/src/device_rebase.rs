//! Peer-refusal (`409 document_sync_peer_owned` / `document_sync_dependency_uncommitted`)
//! rebase persistence helper for [`crate::device_executor::SimLaneExecutor`].

use tearleads_client::ports::{RngPort, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::documents::{get_document, upsert_document};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, HistoryUpdateState, append_history_updates,
    get_history_checkpoint, list_queued_history_updates, save_history_checkpoint_cas,
};
use tearleads_client::repos::run_in_savepoint;
use tearleads_engine::crdt::{encode_base64, encode_version_vector, export_full_history_snapshot};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::document_push::random_uuid_v4;
use tearleads_engine::sync::document_sync_wire::DocumentPeerFrontier;
use tearleads_engine::sync::peer_rebase::{
    PeerRefusalKind, PeerRefusalRecovery, QueuedRangeBounds, plan_peer_refusal_recovery,
};
use tearleads_engine::sync::tail_settlement::reconstruct_document_from_storage;

pub(crate) struct PeerRefusalRebaseTarget<'a> {
    pub(crate) app_kind: &'a str,
    pub(crate) local_id: &'a str,
    pub(crate) kind: PeerRefusalKind,
    pub(crate) frontiers: &'a [DocumentPeerFrontier],
    pub(crate) now_iso: &'a str,
}

/// Runs [`plan_peer_refusal_recovery`] against SQLite durable history and, when
/// a rebase is planned, atomically writes the forked checkpoint and single
/// `Outbox` update while updating `*peer_id` to the rotated peer.
///
/// # Errors
/// Returns [`SyncError`] on Loro, RNG, or SQLite failure.
pub(crate) fn apply_peer_refusal_rebase<S, R>(
    storage: &mut S,
    rng: &mut R,
    peer_id: &mut u64,
    target: &PeerRefusalRebaseTarget<'_>,
) -> Result<bool, SyncError>
where
    S: StoragePort + ?Sized,
    R: RngPort + ?Sized,
{
    let (app_kind, local_id, now_iso) = (target.app_kind, target.local_id, target.now_iso);
    let recon = reconstruct_document_from_storage(storage, app_kind, local_id, *peer_id)?;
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
    let new_peer = peer_id.wrapping_add(10_000);
    let plan = plan_peer_refusal_recovery(
        &recon.doc,
        new_peer,
        target.kind,
        target.frontiers,
        doc_row.committed_version.as_deref(),
        &[doc_row.pending_base_version.as_deref()],
        &queued_bounds,
    )?;
    match plan {
        PeerRefusalRecovery::Rebase {
            committed_version,
            fork,
            update_bytes,
        } => {
            *peer_id = new_peer;
            let snap = export_full_history_snapshot(&fork)?;
            let end_vv = encode_version_vector(&fork);
            let prev_rev = get_history_checkpoint(storage, app_kind, local_id)?.map(|c| c.revision);
            let new_rev = random_uuid_v4(rng)?;
            let outbox_uid = random_uuid_v4(rng)?;
            run_in_savepoint(storage, "sim_peer_rebase", |tx| {
                let saved = save_history_checkpoint_cas(
                    tx,
                    &DocumentHistoryCheckpoint {
                        app_kind: app_kind.to_owned(),
                        local_id: local_id.to_owned(),
                        snapshot: encode_base64(&snap),
                        end_version_vector: end_vv.clone(),
                        revision: new_rev.clone(),
                        updated_at: now_iso.to_owned(),
                    },
                    prev_rev.as_deref(),
                )?;
                if !saved {
                    return Ok(());
                }
                let _ = tx.exec(&SqlQuery {
                    sql: r#"DELETE FROM "document_history_updates"
                       WHERE app_kind = ?1 AND local_id = ?2"#
                        .to_owned(),
                    bindings: vec![
                        SqlValue::Text(app_kind.to_owned()),
                        SqlValue::Text(local_id.to_owned()),
                    ],
                })?;
                append_history_updates(
                    tx,
                    &[DocumentHistoryUpdate {
                        id: format!("outbox:{outbox_uid}"),
                        app_kind: app_kind.to_owned(),
                        local_id: local_id.to_owned(),
                        update_data: encode_base64(&update_bytes),
                        created_at: now_iso.to_owned(),
                        state: HistoryUpdateState::Outbox {
                            update_id: outbox_uid.clone(),
                            rekey_count: 0,
                            partial: None,
                        },
                    }],
                )?;
                doc_row.committed_version = Some(committed_version.clone());
                doc_row.snapshot_end_version = end_vv;
                now_iso.clone_into(&mut doc_row.updated_at);
                let _ = upsert_document(tx, &doc_row)?;
                Ok(())
            })?;
            Ok(true)
        }
        PeerRefusalRecovery::Relay { .. }
        | PeerRefusalRecovery::NothingToCut
        | PeerRefusalRecovery::NothingToRelay => Ok(false),
    }
}
