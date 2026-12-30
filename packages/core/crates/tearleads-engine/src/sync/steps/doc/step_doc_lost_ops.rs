//! Durable restore-lost own-peer operation reconciliation (`#3675` Gap 4).
//!
//! When a database restore drops committed operations that a device previously
//! observed, the next pull sees either `pullPage.processedCursorMissing == true`
//! (catching restores even when later commits pushed `throughUpdateCount` above
//! the prior count) or a rewound `throughUpdateCount` / diverged `throughUpdateId`.
//! `commit_pulled_page_to_storage` durably sets `document_sync_progress.reconcile_lost_ops = 1`
//! inside the same SQLite savepoint that updates the progress row.
//!
//! While `reconcile_lost_ops == 1`, a writable device with no queued local edits
//! compares its own-peer operations against the server's O(peers)
//! `pullPage.committedVersionVector` (returned inline whenever
//! `processedCursorMissing` or `includeCommittedFrontier` is set, with a single
//! `DrainPullPagesStep::fetch_committed_frontier` fallback carrying `minLsn` if
//! the initial pull did not include it) and relays only its own missing peer
//! operations whose causal dependencies are committed on the server
//! (`PeerOwnership.tla`), keeping `reconcile_lost_ops = 1` across network
//! errors, restarts, and interleaved multi-writer dependency chains
//! (`a2 -> b3 -> a4`) until every own-peer operation is committed or durably
//! queued.

use loro::{ID, LoroDoc, PeerID, VersionVector};
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::history::{DocumentHistoryUpdate, list_queued_history_updates};
use tearleads_client::repos::verdicts::{
    DocumentSyncProgress, get_document_sync_progress, set_document_reconcile_lost_ops,
};
use tearleads_client::repos::waiting_moves::OutgoingWrites;
use tearleads_client::repos::{RepoError, run_in_savepoint};

use crate::crdt::{
    decode_version_vector, encode_encoded_version_vector, export_updates_since,
    get_import_blob_metadata, list_version_vector_spans, satisfies_version_vector,
};

use crate::sync::SyncError;
use crate::sync::documents::document_pull::ApplyPulledPageInput;
use crate::sync::documents::document_sync_types::DocumentSyncPullPageWire;
use crate::sync::documents::document_sync_wire::DocumentSyncResponseWire;
use crate::sync::documents::document_write::random_uuid_v4;
use crate::sync::documents::tail_settlement::{
    extract_local_tail_peer_ids, reconstruct_document_from_storage,
};
use crate::sync::runner::executor_doc_pull::append_outbox_row;
use crate::sync::steps::doc::step_doc::{
    DocSyncPhase, DocumentSyncStepMachine, PassEntry, PullFinishAction,
};
use crate::sync::steps::doc::step_doc_pull::DrainPullPagesStep;
use crate::sync::steps::doc::step_doc_refused::may_write_with_complete_links;
use crate::sync::steps::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};

/// Outcome of comparing this device's own-peer operations against the server's
/// verified raw history.
#[derive(Debug, PartialEq, Eq)]
pub(in crate::sync) enum LostOwnOpsPlan {
    /// Server already commits every operation on all of this device's own peers.
    AllSynced,
    /// This device still holds missing own-peer ops, but all of them causally
    /// depend on uncommitted operations from other peers.
    WaitingOnDependencies,
    /// Ready to relay a dependency-closed prefix of missing own-peer operations.
    Relay {
        /// Encoded Loro update blob carrying only `own_peers`' missing ops.
        update_bytes: Vec<u8>,
        /// True when additional own-peer ops remain blocked behind missing foreign ops.
        has_more_blocked_own_ops: bool,
    },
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

/// Decides inside `apply_pulled_page`'s SQLite savepoint whether this page
/// proves a server update-log restore/divergence and must durably mark
/// `document_sync_progress.reconcile_lost_ops = 1`.
///
/// Skips `.tbu` backup-restored rows (`backup.checkpoint`: backups follow the server).
#[allow(clippy::fn_params_excessive_bools)]
#[must_use]
pub(in crate::sync) fn should_mark_reconcile_lost_ops(
    restored_from_backup: bool,
    prev_progress: Option<&DocumentSyncProgress>,
    document_id: &str,
    pull_page: &DocumentSyncPullPageWire,
    is_first_page: bool,
    sent_processed_cursor: bool,
    deferred_empty: bool,
) -> bool {
    if restored_from_backup {
        return false;
    }
    if is_first_page && sent_processed_cursor && pull_page.processed_cursor_missing {
        return true;
    }
    if pull_page.has_more || !deferred_empty {
        return false;
    }
    prev_progress.is_some_and(|prev| {
        prev.document_id == document_id
            && prev.through_update_count.is_some_and(|prev_count| {
                is_update_log_regressed(
                    prev_count,
                    prev.through_update_id.as_deref(),
                    pull_page.through_update_count,
                    pull_page.through_update_id.as_deref(),
                )
            })
    })
}

/// Durably marks `document_sync_progress.reconcile_lost_ops = 1` inside the
/// pull-page savepoint when the page proves a server update-log restore/divergence.
pub(in crate::sync) fn maybe_mark_reconcile_lost_ops<S: StoragePort + ?Sized>(
    tx: &mut S,
    input: &ApplyPulledPageInput<'_>,
    response: &DocumentSyncResponseWire,
    prev_progress: Option<&DocumentSyncProgress>,
    restored_from_backup: bool,
    deferred_empty: bool,
) -> Result<(), RepoError> {
    let mark = should_mark_reconcile_lost_ops(
        restored_from_backup,
        prev_progress,
        &response.document_id,
        &response.pull_page,
        input.is_first_page,
        input.sent_processed_cursor.is_some(),
        deferred_empty,
    );
    if mark {
        set_document_reconcile_lost_ops(
            tx,
            input.app_kind,
            input.local_id,
            &response.document_id,
            true,
        )?;
    }
    Ok(())
}

fn collect_own_peers(
    doc_peer_id: PeerID,
    persisted_own_peers: &[String],
    tail_rows: &[DocumentHistoryUpdate],
) -> Vec<PeerID> {
    let mut peers = vec![doc_peer_id];
    for raw in persisted_own_peers
        .iter()
        .cloned()
        .chain(extract_local_tail_peer_ids(tail_rows))
    {
        if let Ok(peer_id) = raw.parse::<PeerID>()
            && !peers.contains(&peer_id)
        {
            peers.push(peer_id);
        }
    }
    peers
}

fn verify_exported_own_ops(
    update_bytes: &[u8],
    server_vv: &VersionVector,
    own_peers: &[PeerID],
) -> Result<bool, SyncError> {
    let meta = get_import_blob_metadata(update_bytes)?;
    let spans = list_version_vector_spans(
        &meta.partial_start_version_vector,
        &meta.partial_end_version_vector,
    )?;
    if spans.is_empty() {
        return Ok(false);
    }
    for span in &spans {
        let Ok(peer_id) = span.peer_id.parse::<PeerID>() else {
            return Ok(false);
        };
        let srv_ctr = server_vv.get(&peer_id).copied().unwrap_or(0);
        if !own_peers.contains(&peer_id)
            || span.start_counter < srv_ctr
            || span.end_counter <= span.start_counter
        {
            return Ok(false);
        }
    }
    let server_vv_b64 = encode_encoded_version_vector(server_vv);
    Ok(satisfies_version_vector(
        Some(&server_vv_b64),
        &meta.dependency_version_vector,
    )?)
}

/// Decodes `pullPage.committedVersionVector` and rejects negative counters.
pub(in crate::sync) fn decode_server_committed_vv(
    encoded: &str,
) -> Result<VersionVector, SyncError> {
    let vv = decode_version_vector(Some(encoded))?;
    for (&peer, &counter) in vv.iter() {
        if counter < 0 {
            return Err(SyncError::Protocol(format!(
                "server committedVersionVector has negative counter {counter} for peer {peer}"
            )));
        }
    }
    Ok(vv)
}

/// Plans recovery for `own_peers`' operations missing from `server_vv`.
///
/// Guarantees:
/// - Never includes operations from any peer outside `own_peers`.
/// - Never overlaps counters already committed in `server_vv`.
/// - Never emits an update whose dependencies exceed `server_vv`.
pub(in crate::sync) fn plan_lost_own_ops_relay(
    live: &LoroDoc,
    server_vv: &VersionVector,
    own_peers: &[PeerID],
) -> Result<LostOwnOpsPlan, SyncError> {
    if own_peers.is_empty() {
        return Ok(LostOwnOpsPlan::AllSynced);
    }
    live.commit();
    let live_vv = live.oplog_vv();

    let has_missing_own = own_peers.iter().any(|peer| {
        live_vv.get(peer).copied().unwrap_or(0) > server_vv.get(peer).copied().unwrap_or(0)
    });
    if !has_missing_own {
        return Ok(LostOwnOpsPlan::AllSynced);
    }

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
        return Ok(LostOwnOpsPlan::WaitingOnDependencies);
    }

    let has_more_blocked_own_ops = own_peers.iter().any(|peer| {
        live_vv.get(peer).copied().unwrap_or(0) > allowed_end.get(peer).copied().unwrap_or(0)
    });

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
    if update_bytes.is_empty() || !verify_exported_own_ops(&update_bytes, server_vv, own_peers)? {
        return Ok(LostOwnOpsPlan::WaitingOnDependencies);
    }
    Ok(LostOwnOpsPlan::Relay {
        update_bytes,
        has_more_blocked_own_ops,
    })
}

fn load_unblocked_local_own_ops<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
) -> Result<Option<(LoroDoc, Vec<PeerID>)>, SyncError> {
    if !list_queued_history_updates(deps.storage, app_kind, local_id)?.is_empty() {
        return Ok(None);
    }
    let persisted = get_document_sync_progress(deps.storage, app_kind, local_id)?
        .filter(|prog| prog.document_id == document_id)
        .map(|prog| prog.own_peer_ids)
        .unwrap_or_default();
    let doc_peer_id = deps
        .exec
        .peer_id_for_document(deps.storage, app_kind, local_id)?;
    let recon = reconstruct_document_from_storage(deps.storage, app_kind, local_id, doc_peer_id)?;
    let own_peers = collect_own_peers(doc_peer_id, &persisted, &recon.tail_rows);
    Ok(Some((recon.doc, own_peers)))
}

fn apply_lost_own_ops_plan<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    server_vv: &VersionVector,
) -> Result<bool, SyncError> {
    let Some((doc, own_peers)) =
        load_unblocked_local_own_ops(deps, app_kind, local_id, document_id)?
    else {
        return Ok(false);
    };
    match plan_lost_own_ops_relay(&doc, server_vv, &own_peers)? {
        LostOwnOpsPlan::AllSynced => {
            set_document_reconcile_lost_ops(deps.storage, app_kind, local_id, document_id, false)?;
            Ok(false)
        }
        LostOwnOpsPlan::WaitingOnDependencies => Ok(false),
        LostOwnOpsPlan::Relay {
            update_bytes,
            has_more_blocked_own_ops,
        } => {
            let outbox_uid = random_uuid_v4(deps.rng)?;
            let now_iso = deps.env.now_iso;
            let queued = run_in_savepoint(deps.storage, "queue_lost_own_ops", |tx| {
                if !list_queued_history_updates(tx, app_kind, local_id)?.is_empty() {
                    return Ok(false);
                }
                append_outbox_row(
                    tx,
                    app_kind,
                    local_id,
                    &outbox_uid,
                    &update_bytes,
                    false,
                    now_iso,
                )?;
                set_document_reconcile_lost_ops(
                    tx,
                    app_kind,
                    local_id,
                    document_id,
                    has_more_blocked_own_ops,
                )?;
                Ok(true)
            })?;
            Ok(queued)
        }
    }
}

impl DocumentSyncStepMachine {
    fn apply_encoded_server_vv<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        encoded_vv: &str,
    ) -> Result<bool, SyncError> {
        let queued = decode_server_committed_vv(encoded_vv).and_then(|server_vv| {
            apply_lost_own_ops_plan(
                deps,
                &self.app_kind,
                &self.local_id,
                &self.document_id,
                &server_vv,
            )
        });
        match queued {
            Ok(true) => {
                self.phase = DocSyncPhase::StartPass(PassEntry::Fresh);
                Ok(true)
            }
            Ok(false) => Ok(false),
            Err(err) => {
                let _ = self.finalize_sync(deps);
                Err(err)
            }
        }
    }

    /// Reconciles missing own-peer ops inline when `pulled_server_vv` arrived,
    /// clears the marker for pure readers with zero own-peer ops, or falls back
    /// to one `fetch_committed_frontier` pull carrying `minLsn`.
    pub(super) fn try_start_lost_own_ops_reconcile<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        pulled_server_vv: Option<String>,
    ) -> Result<bool, SyncError> {
        let reconcile_owed =
            get_document_sync_progress(deps.storage, &self.app_kind, &self.local_id)?.is_some_and(
                |prog| prog.document_id == self.document_id && prog.reconcile_lost_ops,
            );
        if !reconcile_owed || self.budget.lost_ops_reconcile_attempts > 0 {
            return Ok(false);
        }
        let Some((doc, own_peers)) =
            load_unblocked_local_own_ops(deps, &self.app_kind, &self.local_id, &self.document_id)?
        else {
            return Ok(false);
        };
        let live_vv = doc.oplog_vv();
        if !own_peers
            .iter()
            .any(|peer| live_vv.get(peer).copied().unwrap_or(0) > 0)
        {
            set_document_reconcile_lost_ops(
                deps.storage,
                &self.app_kind,
                &self.local_id,
                &self.document_id,
                false,
            )?;
            return Ok(false);
        }
        if self.outgoing != OutgoingWrites::Send
            || !may_write_with_complete_links(deps.exec, self.current_projection()?)?
        {
            return Ok(false);
        }
        self.budget.lost_ops_reconcile_attempts = 1;
        if let Some(encoded_vv) = pulled_server_vv {
            return self.apply_encoded_server_vv(deps, &encoded_vv);
        }
        let proj = self.take_projection()?;
        self.phase = DocSyncPhase::DrainPull {
            sub: Box::new(DrainPullPagesStep::fetch_committed_frontier(
                self.app_kind.clone(),
                self.local_id.clone(),
                self.document_id.clone(),
                proj,
            )),
            after: PullFinishAction::ReconcileLostOwnOps,
        };
        Ok(true)
    }

    /// Finishes the fallback committed-frontier fetch and re-enters
    /// `StartPass(Fresh)` if missing own-peer operations were queued for relay.
    pub(super) fn finish_lost_own_ops_reconcile<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut sub: Box<DrainPullPagesStep>,
    ) -> Result<Option<SyncStepProgress<()>>, SyncError> {
        if let Some(encoded_vv) = sub.take_server_committed_vv()
            && self.apply_encoded_server_vv(deps, &encoded_vv)?
        {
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
