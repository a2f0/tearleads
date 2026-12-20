//! What is left to do for a cancelled move: one read that shows where its item is.

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::container_access::recompute_documents_effective_access_for_server_ids;
use tearleads_client::repos::document_runtime::{DocumentIntentLinkTarget, IntentLinkOperation};
use tearleads_client::repos::documents::find_document_by_server_id;
use tearleads_client::repos::intent_ops::{
    AbandonContainerMoveInput, abandon_container_move_intent_cas, delete_local_intent_cas,
};
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentRecord};
use tearleads_client::repos::run_in_savepoint;

use super::SyncError;
use super::document_link_set_helpers::settle_or_propagate_placement_error;
use super::executor::DefaultSyncLaneExecutor;
use super::executor_doc_purge::sync_document_links;
use super::executor_trust::{
    fetch_and_verify_container_projection, fetch_and_verify_document_projection,
};
use super::http::SyncHttpClient;
use super::mutations::plan_helpers::read_projection_leaf;
use super::projections_citations::HeldProjectionCitations;
use super::step_recipient_refresh::MutationPorts;
use crate::editing::cancelled_moves::is_cancelled;

/// Whether a placement replay must evict any cached document head first: what
/// was asked for before can have been accepted without an answer.
pub(super) fn placement_needs_fresh_head(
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
pub(super) fn settle_cancelled_placement<S, H, K>(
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
            if deleted && let Some(row) = find_document_by_server_id(tx, app_kind, document_id)? {
                sync_document_links(tx, &row.local_id, document_id, &projection, now_iso)?;
                let _ = recompute_documents_effective_access_for_server_ids(tx, &[document_id])?;
            }
            Ok(deleted)
        },
    )?)
}

/// Reads the signed path of a folder whose move was cancelled, and shows the
/// folder under the parent that it has there.
pub(super) fn settle_cancelled_container_move<S, H, K, C, R>(
    ports: &mut MutationPorts<'_, '_, S, H, K, C, R>,
    intent: &LocalIntentRecord,
    now_iso: &str,
) -> Result<(), SyncError>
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
    if let Some(parent_id) = read_projection_leaf(&projection)?.parent_id {
        let shown = AbandonContainerMoveInput {
            container_id: &intent.subject_id,
            expected_id: Some(&intent.id),
            expected_updated_at: Some(&intent.updated_at),
            previous_parent_id: parent_id,
            notice: None,
            now_iso,
        };
        match abandon_container_move_intent_cas(ports.storage, &shown) {
            // That parent is not held here, so a listing has to place the folder.
            Err(RepoError::InvalidInput(_)) => {}
            other => return Ok(other.map(drop)?),
        }
    }
    let _ = delete_local_intent_cas(
        ports.storage,
        LocalIntentLane::ContainerMove,
        &intent.subject_id,
        &intent.id,
        &intent.updated_at,
    )?;
    Ok(())
}
