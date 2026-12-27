//! Restore-lost own-peer operation reconciliation (`#3675` Gap 4).
//!
//! When a database restore drops committed operations that a writer's device
//! previously observed, an append-only server log's `throughUpdateCount`
//! rewinds (or `throughUpdateId` diverges at the same count). On a writable
//! device with no local queued edits, this module detects that regression,
//! compares the local Loro oplog against the server's verified raw history,
//! and queues only this device's own missing peer operations whose causal
//! dependencies are already committed on the server (`PeerOwnership.tla`).

use loro::{ID, LoroDoc, PeerID, VersionVector};
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::documents::get_document;
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, SettledTailOrigin, list_queued_history_updates,
};
use tearleads_client::repos::run_in_savepoint;
use tearleads_client::repos::verdicts::get_document_sync_progress;
use tearleads_client::repos::waiting_moves::OutgoingWrites;

use crate::crdt::{
    decode_base64, encode_encoded_version_vector, export_updates_since, get_import_blob_metadata,
    list_version_vector_spans, satisfies_version_vector,
};

use super::super::SyncError;
use super::super::document_write::random_uuid_v4;
use super::super::executor_doc_pull::append_outbox_row;
use super::super::step_doc::{DocSyncPhase, DocumentSyncStepMachine, PassEntry, PullFinishAction};
use super::super::step_doc_pull::DrainPullPagesStep;
use super::super::step_doc_refused::may_write_with_complete_links;
use super::super::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use super::super::tail_settlement::reconstruct_document_from_storage;

/// Explicit state tracking whether a normal document pull observed the server's
/// update log rewind relative to this device's prior `document_sync_progress`.
#[derive(Default, Debug, Clone, PartialEq, Eq)]
pub(in crate::sync) enum PullRegressionState {
    /// Prior `document_sync_progress` has not yet been sampled in this pull.
    #[default]
    Uncaptured,
    /// Prior `(through_update_count, through_update_id)` captured before page 1.
    Tracking {
        baseline: Option<(i64, Option<String>)>,
    },
    /// Final complete page regressed below the captured baseline.
    Regressed,
}

impl PullRegressionState {
    /// Captures the local sync progress baseline once, before page 1 mutates
    /// `document_sync_progress`. Skips `.tbu` backup-restored rows (`backup.checkpoint`).
    pub(in crate::sync) fn capture_before_page<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        app_kind: &str,
        local_id: &str,
        document_id: &str,
    ) -> Result<(), SyncError> {
        if !matches!(self, Self::Uncaptured) {
            return Ok(());
        }
        let baseline = if get_document(storage, app_kind, local_id)?
            .is_some_and(|doc| doc.restored_from_backup)
        {
            None
        } else {
            get_document_sync_progress(storage, app_kind, local_id)?.and_then(|prog| {
                (prog.document_id == document_id)
                    .then(|| {
                        prog.through_update_count
                            .map(|c| (c, prog.through_update_id))
                    })
                    .flatten()
            })
        };
        *self = Self::Tracking { baseline };
        Ok(())
    }

    /// Evaluates the final complete page (no `hasMore` and no deferred updates)
    /// against the captured baseline.
    pub(in crate::sync) fn observe_final_page(
        &mut self,
        server_count: i64,
        server_id: Option<&str>,
    ) {
        if let Self::Tracking {
            baseline: Some((prev_count, prev_id)),
        } = self
            && is_update_log_regressed(*prev_count, prev_id.as_deref(), server_count, server_id)
        {
            *self = Self::Regressed;
        }
    }

    #[must_use]
    pub(in crate::sync) const fn is_regressed(&self) -> bool {
        matches!(self, Self::Regressed)
    }
}

/// Reports whether an append-only server update log regressed relative to a
/// previously observed `(prev_count, prev_id)` progress checkpoint.
#[must_use]
pub(in crate::sync) fn is_update_log_regressed(
    prev_count: i64,
    prev_id: Option<&str>,
    server_count: i64,
    server_id: Option<&str>,
) -> bool {
    server_count < prev_count
        || (server_count == prev_count && prev_count > 0 && prev_id != server_id)
}

fn collect_own_peers(doc_peer_id: PeerID, tail_rows: &[DocumentHistoryUpdate]) -> Vec<PeerID> {
    let mut peers = vec![doc_peer_id];
    for row in tail_rows {
        if !matches!(
            row.state,
            HistoryUpdateState::SettledTail {
                origin: SettledTailOrigin::Local,
                ..
            }
        ) {
            continue;
        }
        let Ok(bytes) = decode_base64(&row.update_data) else {
            continue;
        };
        let Ok(meta) = get_import_blob_metadata(&bytes) else {
            continue;
        };
        let Ok(spans) = list_version_vector_spans(
            &meta.partial_start_version_vector,
            &meta.partial_end_version_vector,
        ) else {
            continue;
        };
        for span in spans {
            if span.end_counter > span.start_counter
                && let Ok(peer_id) = span.peer_id.parse::<PeerID>()
                && !peers.contains(&peer_id)
            {
                peers.push(peer_id);
            }
        }
    }
    peers
}

/// Plans a minimal relay update carrying only `own_peers`' operations that
/// `live` holds beyond `server_signed` and whose causal dependencies are
/// satisfied by `server_signed` (plus earlier relayed own-peer ops).
///
/// Guarantees:
/// - Never includes operations from any peer outside `own_peers`.
/// - Never overlaps counters already committed in `server_signed`.
/// - Never emits an update whose dependencies exceed `server_signed`.
pub(in crate::sync) fn plan_lost_own_ops_relay(
    live: &LoroDoc,
    server_signed: &LoroDoc,
    own_peers: &[PeerID],
) -> Result<Option<Vec<u8>>, SyncError> {
    if own_peers.is_empty() {
        return Ok(None);
    }
    live.commit();
    server_signed.commit();
    let live_vv = live.oplog_vv();
    let server_vv = server_signed.oplog_vv();

    let mut allowed_end = VersionVector::new();
    for (&peer, &live_ctr) in live_vv.iter() {
        let srv_ctr = server_vv.get(&peer).copied().unwrap_or(0);
        let shared = live_ctr.min(srv_ctr);
        if shared > 0 {
            allowed_end.insert(peer, shared);
        }
    }

    let mut advanced = false;
    loop {
        let mut progressed = false;
        for &peer in own_peers {
            let target_end = live_vv.get(&peer).copied().unwrap_or(0);
            let mut cur = allowed_end.get(&peer).copied().unwrap_or(0);
            while cur < target_end {
                let Some(change) = live.get_change(ID::new(peer, cur)) else {
                    break;
                };
                let deps_ok = change
                    .deps
                    .iter()
                    .all(|dep| dep.counter < allowed_end.get(&dep.peer).copied().unwrap_or(0));
                if !deps_ok {
                    break;
                }
                let Ok(change_len) = i32::try_from(change.len) else {
                    break;
                };
                if change_len <= 0 {
                    break;
                }
                let next_ctr = change.id.counter.saturating_add(change_len).min(target_end);
                if next_ctr <= cur {
                    break;
                }
                cur = next_ctr;
                allowed_end.insert(peer, cur);
                progressed = true;
                advanced = true;
            }
        }
        if !progressed {
            break;
        }
    }

    if !advanced {
        return Ok(None);
    }

    let mut export_base = allowed_end.clone();
    for &peer in own_peers {
        let live_ctr = live_vv.get(&peer).copied().unwrap_or(0);
        let srv_ctr = server_vv.get(&peer).copied().unwrap_or(0);
        let shared = live_ctr.min(srv_ctr);
        if shared > 0 {
            export_base.insert(peer, shared);
        } else {
            let _ = export_base.remove(&peer);
        }
    }

    let fork = live
        .fork_at(&live.vv_to_frontiers(&allowed_end))
        .map_err(|err| SyncError::Crdt(err.into()))?;
    let base_b64 = encode_encoded_version_vector(&export_base);
    let update_bytes = export_updates_since(&fork, Some(&base_b64))?;
    if update_bytes.is_empty() {
        return Ok(None);
    }

    let meta = get_import_blob_metadata(&update_bytes)?;
    let spans = list_version_vector_spans(
        &meta.partial_start_version_vector,
        &meta.partial_end_version_vector,
    )?;
    if spans.is_empty() {
        return Ok(None);
    }
    for span in &spans {
        let Ok(peer_id) = span.peer_id.parse::<PeerID>() else {
            return Ok(None);
        };
        let srv_ctr = server_vv.get(&peer_id).copied().unwrap_or(0);
        if !own_peers.contains(&peer_id)
            || span.start_counter < srv_ctr
            || span.end_counter <= span.start_counter
        {
            return Ok(None);
        }
    }
    let server_vv_b64 = encode_encoded_version_vector(&server_vv);
    if !satisfies_version_vector(Some(&server_vv_b64), &meta.dependency_version_vector)? {
        return Ok(None);
    }
    Ok(Some(update_bytes))
}

fn load_unblocked_local_own_ops<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    app_kind: &str,
    local_id: &str,
) -> Result<Option<(LoroDoc, Vec<PeerID>)>, SyncError> {
    if !list_queued_history_updates(deps.storage, app_kind, local_id)?.is_empty() {
        return Ok(None);
    }
    let doc_peer_id = deps
        .exec
        .peer_id_for_document(deps.storage, app_kind, local_id)?;
    let recon = reconstruct_document_from_storage(deps.storage, app_kind, local_id, doc_peer_id)?;
    let own_peers = collect_own_peers(doc_peer_id, &recon.tail_rows);
    Ok(Some((recon.doc, own_peers)))
}

fn has_local_own_peer_candidate<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    app_kind: &str,
    local_id: &str,
) -> Result<bool, SyncError> {
    let Some((doc, own_peers)) = load_unblocked_local_own_ops(deps, app_kind, local_id)? else {
        return Ok(false);
    };
    let live_vv = doc.oplog_vv();
    Ok(own_peers
        .iter()
        .any(|peer| live_vv.get(peer).copied().unwrap_or(0) > 0))
}

fn queue_lost_own_ops_relay<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    app_kind: &str,
    local_id: &str,
    server_signed: &LoroDoc,
) -> Result<bool, SyncError> {
    let Some((doc, own_peers)) = load_unblocked_local_own_ops(deps, app_kind, local_id)? else {
        return Ok(false);
    };
    let Some(update_bytes) = plan_lost_own_ops_relay(&doc, server_signed, &own_peers)? else {
        return Ok(false);
    };
    let outbox_uid = random_uuid_v4(deps.rng)?;
    let now_iso = deps.env.now_iso;
    let queued = run_in_savepoint(deps.storage, "queue_lost_own_ops", |tx| {
        if !list_queued_history_updates(tx, app_kind, local_id)?.is_empty() {
            return Ok(false);
        }
        append_outbox_row(tx, app_kind, local_id, &outbox_uid, &update_bytes, now_iso)?;
        Ok(true)
    })?;
    Ok(queued)
}

impl DocumentSyncStepMachine {
    /// Starts a single read-only raw pull to inspect the server's committed
    /// frontier when a normal pull saw `throughUpdateCount` regress on a
    /// writable device holding own-peer operations.
    pub(super) fn try_start_lost_own_ops_reconcile<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        update_log_regressed: bool,
    ) -> Result<bool, SyncError> {
        if !update_log_regressed
            || self.outgoing != OutgoingWrites::Send
            || self.budget.lost_ops_reconcile_attempts > 0
        {
            return Ok(false);
        }
        let proj = self.current_projection()?;
        if !may_write_with_complete_links(deps.exec, proj)?
            || !has_local_own_peer_candidate(deps, &self.app_kind, &self.local_id)?
        {
            return Ok(false);
        }
        self.budget.lost_ops_reconcile_attempts = 1;
        let proj = self.take_projection()?;
        self.phase = DocSyncPhase::DrainPull {
            sub: Box::new(DrainPullPagesStep::verify_raw(
                self.app_kind.clone(),
                self.local_id.clone(),
                self.document_id.clone(),
                proj,
            )),
            after: PullFinishAction::ReconcileLostOwnOps,
        };
        Ok(true)
    }

    /// Finishes the raw frontier inspection and re-enters `StartPass(Fresh)` if
    /// missing own-peer operations were queued for relay.
    pub(super) fn finish_lost_own_ops_reconcile<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut sub: Box<DrainPullPagesStep>,
    ) -> Result<Option<SyncStepProgress<()>>, SyncError> {
        if let Some(verify) = sub.take_verify_scratch()
            && !verify.is_incomplete
            && queue_lost_own_ops_relay(deps, &self.app_kind, &self.local_id, &verify.signed)?
        {
            self.phase = DocSyncPhase::StartPass(PassEntry::Fresh);
            return Ok(None);
        }
        self.finalize_sync(deps)?;
        Ok(Some(SyncStepProgress::Done(())))
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
#[path = "step_doc_lost_ops_tests.rs"]
mod tests;
