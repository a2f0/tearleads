//! Shared durable `document.placement` local-intent writer reused by
//! [`super::document_relink`] and post-adoption create-retry move queueing.

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::document_runtime::{
    IntentLinkOperation, list_intent_link_targets, replace_intent_link_targets,
};
use tearleads_client::repos::intent_ops::{delete_local_intent_by_lane_subject, get_local_intent};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus, upsert_local_intent,
};
use tearleads_client::repos::run_in_savepoint;

pub(crate) struct DocumentPlacementIntentWrite<'a> {
    pub intent_id: &'a str,
    pub old_intent_id: &'a str,
    pub intent_type: &'a str,
    pub server_doc_id: &'a str,
    pub local_id: &'a str,
    pub target_container_id: &'a str,
    pub source_container_id: Option<String>,
    pub replace_linked_containers: bool,
    pub blocked_by_local_target: bool,
    pub created_at: String,
    pub now_iso: &'a str,
    pub targets: &'a [(IntentLinkOperation, String)],
}

/// Returns `true` when `intent` is still actively replayable (`Pending`, or
/// `Blocked` solely on an unsynced local target without a recorded failure).
#[must_use]
pub(crate) fn is_replayable_placement_intent(intent: &LocalIntentRecord) -> bool {
    matches!(intent.sync_status, LocalIntentSyncStatus::Pending)
        || (matches!(intent.sync_status, LocalIntentSyncStatus::Blocked)
            && intent.failure_code.is_none()
            && intent.last_error.is_none())
}

/// Clears stale `document_intent_link_targets` and resets
/// `replace_linked_containers = 0` on an intent whose local links now match the
/// server head, preserving `targets == local - server` for subsequent moves.
pub(crate) fn clear_intent_targets_and_replace_flag<S: StoragePort + ?Sized>(
    tx: &mut S,
    intent_id: &str,
) -> Result<(), RepoError> {
    replace_intent_link_targets(tx, intent_id, intent_id, &[])?;
    let _ = tx.exec(&SqlQuery {
        sql: r#"UPDATE "local_intents" SET replace_linked_containers = 0 WHERE id = ?1"#.to_owned(),
        bindings: vec![SqlValue::Text(intent_id.to_owned())],
    })?;
    Ok(())
}

/// Clears stale targets and `replace_linked_containers` on any parked
/// (non-replayable) `document.placement` intent for `server_doc_id` after a
/// server listing or tombstone overwrites local container links.
pub(crate) fn clear_parked_placement_targets_for_doc<S: StoragePort + ?Sized>(
    tx: &mut S,
    server_doc_id: &str,
) -> Result<(), RepoError> {
    if let Some(prev) = get_local_intent(tx, LocalIntentLane::DocumentPlacement, server_doc_id)?
        && !is_replayable_placement_intent(&prev)
    {
        clear_intent_targets_and_replace_flag(tx, &prev.id)?;
    }
    Ok(())
}

/// Deletes a parked (non-replayable) `document.placement` intent when a relink
/// or cancel confirms the already-reconciled local links (`links_changed == false`),
/// only if parking already reconciled local links back to the server head (cleared
/// `document_intent_link_targets`). Unreconciled parked moves keep their failure
/// visible until explicitly reverted.
pub(crate) fn clear_parked_document_placement_intent<S: StoragePort + ?Sized>(
    storage: &mut S,
    server_doc_id: &str,
) -> Result<bool, RepoError> {
    run_in_savepoint(storage, "clear_parked_relink_intent", |tx| {
        if let Some(prev) = get_local_intent(tx, LocalIntentLane::DocumentPlacement, server_doc_id)?
            && !is_replayable_placement_intent(&prev)
            && list_intent_link_targets(tx, std::slice::from_ref(&prev.id))?
                .get(&prev.id)
                .is_none_or(Vec::is_empty)
        {
            return delete_local_intent_by_lane_subject(
                tx,
                LocalIntentLane::DocumentPlacement,
                server_doc_id,
            );
        }
        Ok(false)
    })
}

pub(crate) fn write_document_placement_intent<S: StoragePort + ?Sized>(
    tx: &mut S,
    write: DocumentPlacementIntentWrite<'_>,
) -> Result<(), RepoError> {
    let intent = LocalIntentRecord {
        id: write.intent_id.to_owned(),
        lane: LocalIntentLane::DocumentPlacement,
        intent_type: write.intent_type.to_owned(),
        subject_id: write.server_doc_id.to_owned(),
        local_id: Some(write.local_id.to_owned()),
        target_container_id: write.target_container_id.to_owned(),
        source_container_id: write.source_container_id,
        replace_linked_containers: write.replace_linked_containers,
        remote_container_id: None,
        remote_metadata_document_id: None,
        remote_metadata_access_state_hash: None,
        sync_status: if write.blocked_by_local_target {
            LocalIntentSyncStatus::Blocked
        } else {
            LocalIntentSyncStatus::Pending
        },
        hold: LocalIntentHold::None,
        failure_code: None,
        last_error: None,
        last_attempted_at: None,
        created_at: write.created_at,
        updated_at: write.now_iso.to_owned(),
    };
    upsert_local_intent(tx, &intent)?;
    replace_intent_link_targets(tx, write.old_intent_id, write.intent_id, write.targets)
}
