//! What is left to do for a cancelled move: one read that shows where its item is.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::container_access::recompute_documents_effective_access_for_server_ids;
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::document_runtime::{DocumentIntentLinkTarget, IntentLinkOperation};
use tearleads_client::repos::documents::{find_document_by_server_id, upsert_document};
use tearleads_client::repos::intent_ops::{
    AbandonContainerMoveInput, ParkCancelledMoveForParentCas, abandon_container_move_intent_cas,
    delete_local_intent_cas, park_cancelled_container_move_for_parent_cas,
};
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentRecord, LocalSyncNoticeRecord};
use tearleads_client::repos::local_sync_notices::record_local_sync_notice;
use tearleads_client::repos::run_in_savepoint;

use crate::editing::cancelled_moves::is_cancelled;
use crate::sync::SyncError;
use crate::sync::crawl::places::places_parse::{
    VerifiedParentPathSummary, parse_verified_parent_path_summary,
};
use crate::sync::documents::document_link_set_helpers::settle_or_propagate_placement_error;
use crate::sync::mutations::move_intent_replay::ContainerMoveReplayOutcome;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::runner::executor_doc_purge::show_where_head_names;
use crate::sync::runner::executor_trust::{
    fetch_and_verify_container_projection, fetch_and_verify_document_projection,
};
use crate::sync::steps::repair::step_recipient_refresh::MutationPorts;
use crate::sync::transport::http::SyncHttpClient;
use crate::sync::transport::manifest_epoch::ManifestEpoch;

/// Whether a placement replay must evict any cached document head first: what
/// was asked for before can have been accepted without an answer.
pub(in crate::sync) fn placement_needs_fresh_head(
    intent: &LocalIntentRecord,
    targets: &[DocumentIntentLinkTarget],
) -> bool {
    is_cancelled(intent)
        || targets.iter().any(|t| {
            matches!(
                t.operation,
                IntentLinkOperation::Keep | IntentLinkOperation::Undo
            )
        })
}

/// Reads the head of a document whose move was cancelled, and shows the document
/// in the folders that the head names. A refused read parks the move.
pub(in crate::sync) fn settle_cancelled_placement<S, H, K>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    intent: &LocalIntentRecord,
    now_iso: &str,
) -> Result<bool, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let document_id = intent.subject_id.as_str();
    // Caller evicted any stale projection before `leave_foreign_document_before_move`;
    // reuse a fresh read it just fetched for this turn, or fetch fresh now.
    let projection = match exec.cached_document_projection(storage, document_id) {
        Ok(Some(fresh)) => fresh,
        Ok(None) => match fetch_and_verify_document_projection(
            exec,
            storage,
            client,
            held,
            document_id,
            now_iso,
        ) {
            Ok(read) => read,
            Err(err) => {
                return settle_or_propagate_placement_error(exec, storage, intent, err, now_iso);
            }
        },
        Err(err) => {
            return settle_or_propagate_placement_error(exec, storage, intent, err, now_iso);
        }
    };
    let epoch = ManifestEpoch::of_projection(&projection)?;
    let doc_mh = projection
        .get("documentManifest")
        .and_then(|m| m.get("manifestHash"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let app_kind = exec.default_app_kind.as_str();
    Ok(run_in_savepoint(
        storage,
        "settle_cancelled_placement",
        |tx| {
            let deleted = delete_local_intent_cas(
                tx,
                LocalIntentLane::DocumentPlacement,
                document_id,
                &intent.id,
                &intent.updated_at,
            )?;
            if deleted && let Some(mut row) = find_document_by_server_id(tx, app_kind, document_id)?
            {
                row.access_epoch = epoch.get();
                row.access_state_hash.clone_from(&doc_mh);
                now_iso.clone_into(&mut row.updated_at);
                let _ = upsert_document(tx, &row)?;
                show_where_head_names(
                    tx,
                    app_kind,
                    &row.local_id,
                    document_id,
                    crate::sync::held_placements::VerifiedDocumentHeadRef::from_verified(
                        &projection,
                    ),
                    now_iso,
                )?;
                let _ = recompute_documents_effective_access_for_server_ids(tx, &[document_id])?;
            }
            Ok(deleted)
        },
    )?)
}

fn classify_reparent_block_code<S: StoragePort + ?Sized>(
    storage: &mut S,
    subject_id: &str,
    parent_id: &str,
    why: &str,
) -> Result<&'static str, RepoError> {
    if get_container(storage, subject_id)?.is_none() || get_container(storage, parent_id)?.is_none()
    {
        Ok("missing_local_container")
    } else if why.contains("maximum depth") {
        Ok("path_too_deep")
    } else {
        Ok("container_cycle")
    }
}

fn collect_local_crawl_ancestors<S: StoragePort + ?Sized>(
    storage: &mut S,
    path_container_ids: &[&str],
    subject_id: &str,
) -> Result<Vec<String>, SyncError> {
    let mut ancestors = Vec::new();
    for &cid in path_container_ids {
        if cid.is_empty() || cid == subject_id {
            continue;
        }
        if get_container(storage, cid)?.is_some() {
            ancestors.push(cid.to_owned());
        }
    }
    Ok(ancestors)
}

/// Abandons `intent` and reparents its folder under the verified parent in
/// `summary`. When the local tree cannot accept that parent yet (missing
/// parent or local hierarchy conflict), parks `intent` under `CANCELLED_HOLD_KIND`
/// so writes stay held and returns `ParentCrawlNeeded` for the locally held
/// ancestors in `summary.path_container_ids` (or root when none are held). `notice`
/// tells the user why, unless the intent has changed meanwhile.
pub(in crate::sync) fn abandon_or_park_for_verified_parent<S: StoragePort + ?Sized>(
    storage: &mut S,
    intent: &LocalIntentRecord,
    summary: &VerifiedParentPathSummary<'_>,
    settled_outcome: ContainerMoveReplayOutcome,
    notice: Option<&LocalSyncNoticeRecord>,
    now_iso: &str,
) -> Result<ContainerMoveReplayOutcome, SyncError> {
    if let Some(parent_id) = summary.parent_id {
        let shown = AbandonContainerMoveInput {
            container_id: &intent.subject_id,
            expected_id: Some(&intent.id),
            expected_updated_at: Some(&intent.updated_at),
            previous_parent_id: parent_id,
            notice,
            user_chose_place: false,
            now_iso,
        };
        match abandon_container_move_intent_cas(storage, &shown) {
            Ok(_) => return Ok(settled_outcome),
            Err(RepoError::InvalidInput(why)) => {
                let code =
                    classify_reparent_block_code(storage, &intent.subject_id, parent_id, &why)?;
                let park = ParkCancelledMoveForParentCas {
                    subject_id: &intent.subject_id,
                    expected_id: &intent.id,
                    expected_updated_at: &intent.updated_at,
                    server_parent_id: parent_id,
                    failure_code: code,
                    last_error: &why,
                    now_iso,
                };
                run_in_savepoint(storage, "park_cancelled_move", |tx| {
                    let parked = park_cancelled_container_move_for_parent_cas(tx, &park)?;
                    if parked && let Some(notice) = notice {
                        record_local_sync_notice(tx, notice)?;
                    }
                    Ok::<_, RepoError>(())
                })?;
                let parent_container_ids = collect_local_crawl_ancestors(
                    storage,
                    &summary.path_container_ids,
                    &intent.subject_id,
                )?;
                return Ok(ContainerMoveReplayOutcome::ParentCrawlNeeded {
                    parent_container_ids,
                });
            }
            Err(other) => return Err(other.into()),
        }
    }
    let _ = delete_local_intent_cas(
        storage,
        LocalIntentLane::ContainerMove,
        &intent.subject_id,
        &intent.id,
        &intent.updated_at,
    )?;
    Ok(settled_outcome)
}

/// Shows the folder where somebody else has moved it, and drops the older move.
pub(in crate::sync) fn drop_superseded_move<S: StoragePort + ?Sized>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    intent: &LocalIntentRecord,
    summary: &VerifiedParentPathSummary<'_>,
    now_iso: &str,
) -> Result<ContainerMoveReplayOutcome, SyncError> {
    exec.clear_prefetched_doc_caches();
    let outcome = ContainerMoveReplayOutcome::Superseded;
    abandon_or_park_for_verified_parent(storage, intent, summary, outcome, None, now_iso)
}

/// Reads the signed path of a folder whose move was cancelled, and shows the
/// folder under the parent that it has there. If the local tree cannot accept
/// that parent yet (missing parent or local hierarchy conflict), keeps the
/// cancelled move parked so writes stay held and schedules ancestor crawls.
pub(in crate::sync) fn settle_cancelled_container_move<S, H, K, C, R>(
    ports: &mut MutationPorts<'_, '_, S, H, K, C, R>,
    intent: &LocalIntentRecord,
    now_iso: &str,
) -> Result<ContainerMoveReplayOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    ports
        .exec
        .remove_verified_container_projection(&intent.subject_id);
    let projection = fetch_and_verify_container_projection(
        ports.exec,
        ports.storage,
        ports.client,
        ports.held,
        &intent.subject_id,
        now_iso,
    )?;
    ports.exec.clear_prefetched_doc_caches();
    let summary = parse_verified_parent_path_summary(&projection)?;
    abandon_or_park_for_verified_parent(
        ports.storage,
        intent,
        &summary,
        ContainerMoveReplayOutcome::Settled,
        None,
        now_iso,
    )
}
