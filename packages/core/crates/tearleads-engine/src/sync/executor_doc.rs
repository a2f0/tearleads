//! Document sync lane execution (`DocumentSync`) for
//! [`super::executor::DefaultSyncLaneExecutor`]: verified projection fetch,
//! healed push loop with `409`/`400` recovery, multi-page pull & projection
//! materialization, and deferred-tail CAS compaction.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::checkpoints::get_document_purge_checkpoint;

use super::SyncError;
use super::document_push::DocumentPushOutcome;
use super::document_stale_heal::push_queued_document_updates_with_heal;
use super::document_sync_wire::{DocumentPullFrontier, DocumentSyncConflictKind};
use super::document_write::random_uuid_v4;
use super::executor::DefaultSyncLaneExecutor;
use super::executor_doc_pull::{
    apply_peer_refusal_recovery, apply_response_and_drain_pages, pull_and_apply_all_pages,
    resolve_document_peer_id,
};
use super::executor_doc_purge::{
    build_current_frontier, read_bundle_epoch, sync_document_access_metadata,
};
use super::executor_trust::fetch_and_verify_document_projection;
use super::http::SyncHttpClient;
use super::projections_citations::HeldProjectionCitations;
use super::tail_settlement::compact_deferred_tail_cas;

const MAX_DOCUMENT_SYNC_PASSES: u32 = 16;
pub(super) const MAX_STATE_STALE_RETRIES: u32 = 3;
const MAX_PEER_REBASE_RETRIES: u32 = 3;
const MAX_CONFLICT_RETRIES: u32 = 3;

#[derive(Default)]
struct PushLoopBudget {
    rekey_passes: u32,
    stale_retries: u32,
    epoch_ahead_retried: bool,
    rebase_retries: u32,
    conflict_retries: u32,
}

enum PushPassControl {
    Continue,
    Break,
    DoneNotFound,
}

/// Executes one complete `DocumentSync` lane pass.
#[allow(clippy::too_many_arguments)]
pub(super) fn execute_document_sync<S, H, C, K, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    now_iso: &str,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    if get_document_purge_checkpoint(storage, document_id)?.is_some() {
        return Err(SyncError::Protocol(format!(
            "refusing document sync for terminally purged document {document_id}"
        )));
    }

    let mut doc_projection = fetch_and_verify_document_projection(
        exec,
        storage,
        client,
        held_citations,
        document_id,
        now_iso,
    )?;
    let mut budget = PushLoopBudget::default();

    for _pass in 0..MAX_DOCUMENT_SYNC_PASSES {
        match run_one_push_pass(
            exec,
            storage,
            client,
            crypto,
            rng,
            held_citations,
            app_kind,
            local_id,
            document_id,
            &mut doc_projection,
            &mut budget,
            now_iso,
        )? {
            PushPassControl::Continue => {}
            PushPassControl::Break => break,
            PushPassControl::DoneNotFound => {
                exec.stats_mut().document_syncs_run =
                    exec.stats_mut().document_syncs_run.saturating_add(1);
                return Ok(());
            }
        }
    }

    sync_document_access_metadata(
        storage,
        app_kind,
        local_id,
        document_id,
        &doc_projection,
        now_iso,
    )?;
    let new_rev = random_uuid_v4(rng)?;
    let doc_peer_id = resolve_document_peer_id(
        storage,
        app_kind,
        local_id,
        exec.peer_id(),
        &exec.author().signer_user_id,
    )?;
    let _ = compact_deferred_tail_cas(storage, app_kind, local_id, doc_peer_id, &new_rev, now_iso)?;
    exec.stats_mut().document_syncs_run = exec.stats_mut().document_syncs_run.saturating_add(1);
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn run_one_push_pass<S, H, C, K, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    doc_projection: &mut Value,
    budget: &mut PushLoopBudget,
    now_iso: &str,
) -> Result<PushPassControl, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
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
    let push_result = {
        let (ctx, known_keks) = exec.split_mutation_context_mut(now_iso);
        push_queued_document_updates_with_heal(
            storage,
            client,
            crypto,
            rng,
            held_citations,
            app_kind,
            local_id,
            document_id,
            doc_projection.clone(),
            &frontier,
            budget.rekey_passes,
            &ctx,
            known_keks,
        )?
    };
    if let Some(healed) = push_result.healed_material {
        exec.stats_mut().stale_heals_run = exec.stats_mut().stale_heals_run.saturating_add(1);
        if let Some(obj) = doc_projection.as_object_mut() {
            obj.insert("contentKeyBundle".to_owned(), healed.response_bundle);
        }
    }
    handle_push_outcome(
        exec,
        storage,
        client,
        crypto,
        rng,
        held_citations,
        app_kind,
        local_id,
        document_id,
        doc_projection,
        &frontier,
        sent_cursor.as_deref(),
        push_result.outcome,
        budget,
        now_iso,
    )
}

#[allow(clippy::too_many_arguments)]
fn handle_push_outcome<S, H, C, K, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    doc_projection: &mut Value,
    frontier: &DocumentPullFrontier,
    sent_cursor: Option<&str>,
    outcome: DocumentPushOutcome,
    budget: &mut PushLoopBudget,
    now_iso: &str,
) -> Result<PushPassControl, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    match outcome {
        DocumentPushOutcome::Synced {
            response,
            settlement,
            ..
        } => {
            apply_response_and_drain_pages(
                exec,
                storage,
                client,
                crypto,
                app_kind,
                local_id,
                document_id,
                doc_projection,
                frontier,
                sent_cursor,
                response,
                now_iso,
            )?;
            budget.rekey_passes = settlement.next_rekey_only_pass_count;
            Ok(if settlement.should_rearm {
                PushPassControl::Continue
            } else {
                PushPassControl::Break
            })
        }
        DocumentPushOutcome::NothingQueued => {
            pull_and_apply_all_pages(
                exec,
                storage,
                client,
                crypto,
                held_citations,
                app_kind,
                local_id,
                document_id,
                doc_projection,
                now_iso,
            )?;
            Ok(PushPassControl::Break)
        }
        DocumentPushOutcome::RekeyedForRetry { settlement, .. } => {
            exec.stats_mut().rekey_retries_run =
                exec.stats_mut().rekey_retries_run.saturating_add(1);
            budget.rekey_passes = settlement.next_rekey_only_pass_count;
            if settlement.should_rearm {
                return Ok(PushPassControl::Continue);
            }
            pull_and_apply_all_pages(
                exec,
                storage,
                client,
                crypto,
                held_citations,
                app_kind,
                local_id,
                document_id,
                doc_projection,
                now_iso,
            )?;
            Ok(PushPassControl::Break)
        }
        DocumentPushOutcome::AuthoritativeNotFound => Ok(PushPassControl::DoneNotFound),
        retryable => handle_push_retryable_outcome(
            exec,
            storage,
            client,
            crypto,
            rng,
            held_citations,
            app_kind,
            local_id,
            document_id,
            doc_projection,
            frontier,
            retryable,
            budget,
            now_iso,
        ),
    }
}

#[allow(clippy::too_many_arguments)]
fn handle_push_retryable_outcome<S, H, C, K, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    doc_projection: &mut Value,
    frontier: &DocumentPullFrontier,
    outcome: DocumentPushOutcome,
    budget: &mut PushLoopBudget,
    now_iso: &str,
) -> Result<PushPassControl, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    match outcome {
        DocumentPushOutcome::PeerRefusal {
            kind,
            peer_frontiers,
        } => {
            if budget.rebase_retries < MAX_PEER_REBASE_RETRIES
                && apply_peer_refusal_recovery(
                    storage,
                    rng,
                    exec.peer_id(),
                    &exec.author().signer_user_id,
                    app_kind,
                    local_id,
                    kind,
                    &peer_frontiers,
                    now_iso,
                )?
            {
                budget.rebase_retries = budget.rebase_retries.saturating_add(1);
                exec.stats_mut().peer_rebases_run =
                    exec.stats_mut().peer_rebases_run.saturating_add(1);
                return Ok(PushPassControl::Continue);
            }
            pull_and_apply_all_pages(
                exec,
                storage,
                client,
                crypto,
                held_citations,
                app_kind,
                local_id,
                document_id,
                doc_projection,
                now_iso,
            )?;
            Ok(PushPassControl::Break)
        }
        DocumentPushOutcome::StateStale { .. }
            if budget.stale_retries < MAX_STATE_STALE_RETRIES =>
        {
            budget.stale_retries = budget.stale_retries.saturating_add(1);
            *doc_projection = fetch_and_verify_document_projection(
                exec,
                storage,
                client,
                held_citations,
                document_id,
                now_iso,
            )?;
            Ok(PushPassControl::Continue)
        }
        DocumentPushOutcome::ContentKeyEpochAhead if !budget.epoch_ahead_retried => {
            budget.epoch_ahead_retried = true;
            let refreshed = fetch_and_verify_document_projection(
                exec,
                storage,
                client,
                held_citations,
                document_id,
                now_iso,
            )?;
            if read_bundle_epoch(&refreshed)? < frontier.content_key_epoch {
                *doc_projection = refreshed;
                return Ok(PushPassControl::Continue);
            }
            Err(SyncError::Protocol(format!(
                "server refused contentKeyEpoch {} as ahead without reporting an older epoch",
                frontier.content_key_epoch
            )))
        }
        DocumentPushOutcome::Conflict(DocumentSyncConflictKind::Conflict)
            if budget.conflict_retries < MAX_CONFLICT_RETRIES =>
        {
            budget.conflict_retries = budget.conflict_retries.saturating_add(1);
            *doc_projection = fetch_and_verify_document_projection(
                exec,
                storage,
                client,
                held_citations,
                document_id,
                now_iso,
            )?;
            pull_and_apply_all_pages(
                exec,
                storage,
                client,
                crypto,
                held_citations,
                app_kind,
                local_id,
                document_id,
                doc_projection,
                now_iso,
            )?;
            Ok(PushPassControl::Continue)
        }
        other => Err(SyncError::Protocol(format!(
            "document sync push stopped with unrecoverable outcome: {other:?}"
        ))),
    }
}
