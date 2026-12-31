//! Work that was queued for a folder because of a role that its signed head
//! then refutes: a delete into a folder that only looked like Trash, a contact
//! made in one that only looked like Contacts. Someone else may read that
//! folder, so nothing that was meant for the role goes there.
//!
//! A role changes in one place, where a verified path is committed. The same
//! transaction withdraws the queued work, so neither the age of a move nor the
//! read that brought the signed head makes a difference.

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::container_access::recompute_documents_effective_access_for_server_ids;
use tearleads_client::repos::containers::{get_container, list_all_containers};
use tearleads_client::repos::document_runtime::{IntentLinkOperation, list_intent_link_targets};
use tearleads_client::repos::documents::REFUTED_FOLDER_ROLE_REFUSAL_CODE;
use tearleads_client::repos::intent_ops::{
    AbandonContainerMoveInput, RecordIntentErrorCas, abandon_container_move_intent_cas,
    get_local_intent, record_local_intent_error_cas,
};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
    LocalSyncNoticeRecord, WOKEN_REFUSED_MOVE_HOLD_KIND,
};
use tearleads_client::repos::refuted_container_roles::{
    REFUTED_FOLDER_ROLE_MESSAGE, hold_unsent_documents_in_container,
    list_unsent_container_intents_into_container, list_unsent_moves_into_container,
    save_refuted_container_role,
};
use tearleads_client::repos::watermarks::{ContainerSyncLane, delete_container_sync_watermark};
use tearleads_core::canonical::StringSet;

use crate::editing::document_relink_intent::{
    RelinkProjectionInput, fallback_primary_container, invert_placement_intent_links,
    load_placed_document, mark_parked_placement_reconciled,
    request_revalidation_for_unreconciled_parked_move, write_relink_projections,
};
use crate::editing::{DOCUMENTS_APP_KIND, EditingError};
use crate::sync::SyncError;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::runner::executor_trust::fetch_and_verify_container_projection;
use crate::sync::transport::http::SyncHttpClient;

/// Returns [`SyncError::FolderRoleRefuted`] if `container_id` previously had a
/// stored `system_slot` (`chosen_by`) that a verified head has since changed.
pub(in crate::sync) fn ensure_destination_role_unchanged<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    chosen_by: Option<&str>,
) -> Result<(), SyncError> {
    if chosen_by.is_some()
        && get_container(storage, container_id)?
            .and_then(|held| held.system_slot)
            .as_deref()
            != chosen_by
    {
        return Err(SyncError::FolderRoleRefuted);
    }
    Ok(())
}

/// Snapshots the currently stored `system_slot` for each candidate destination.
pub(in crate::sync) fn capture_destination_roles<'a, S: StoragePort + ?Sized>(
    storage: &mut S,
    container_ids: impl IntoIterator<Item = &'a String>,
) -> Result<Vec<(String, String)>, RepoError> {
    let mut out = Vec::new();
    for cid in container_ids {
        if let Some(slot) = get_container(storage, cid)?.and_then(|held| held.system_slot) {
            out.push((cid.clone(), slot));
        }
    }
    Ok(out)
}

/// Checks a previously snapshotted destination role from [`capture_destination_roles`].
pub(in crate::sync) fn check_captured_destination_role<S: StoragePort + ?Sized>(
    storage: &mut S,
    captured: &[(String, String)],
    container_id: &str,
) -> Result<(), SyncError> {
    let chosen_by = captured
        .iter()
        .find(|(id, _)| id == container_id)
        .map(|(_, slot)| slot.as_str());
    ensure_destination_role_unchanged(storage, container_id, chosen_by)
}

/// Loads the verified folder that a document is about to be encrypted for.
///
/// # Errors
/// Returns [`SyncError::FolderRoleRefuted`] if the folder's signed head takes
/// away the role it was chosen by, or [`SyncError`] if it cannot be verified.
pub(in crate::sync) fn fetch_and_verify_destination<S, H, K>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    container_id: &str,
    now_iso: &str,
) -> Result<Value, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let chosen_by = get_container(storage, container_id)?.and_then(|held| held.system_slot);
    let projection =
        fetch_and_verify_container_projection(exec, storage, client, held, container_id, now_iso)?;
    ensure_destination_role_unchanged(storage, container_id, chosen_by.as_deref())?;
    Ok(projection)
}

/// Takes back everything unsent that went to `container_id` while this device
/// took it for the system folder `lost_slot`. A moved document is back in the
/// folder it came from. One that the server has not seen stays visible here
/// and waits for the folder that really has the role.
pub(in crate::sync) fn withdraw_work_for_lost_role<S: StoragePort + ?Sized>(
    tx: &mut S,
    container_id: &str,
    lost_slot: &str,
    now_iso: &str,
) -> Result<(), RepoError> {
    save_refuted_container_role(tx, container_id, lost_slot)?;
    if let Some(held) = get_container(tx, container_id)? {
        if let Some(parent_id) = held.parent_id.filter(|pid| !pid.is_empty()) {
            let _ =
                delete_container_sync_watermark(tx, &ContainerSyncLane::Parent(Some(parent_id)))?;
        }
        for root in list_all_containers(tx)? {
            if root.parent_id.is_none() && root.organization_id == held.organization_id {
                let _ =
                    delete_container_sync_watermark(tx, &ContainerSyncLane::Parent(Some(root.id)))?;
            }
        }
    }
    for document_id in list_unsent_moves_into_container(tx, container_id)? {
        if let Some(intent) =
            get_local_intent(tx, LocalIntentLane::DocumentPlacement, &document_id)?
        {
            withdraw_move(tx, &intent, container_id, now_iso)?;
        }
    }
    for subject_id in list_unsent_container_intents_into_container(
        tx,
        LocalIntentLane::ContainerMove,
        container_id,
    )? {
        if let Some(intent) = get_local_intent(tx, LocalIntentLane::ContainerMove, &subject_id)? {
            withdraw_container_move(tx, &intent, now_iso)?;
        }
    }
    for subject_id in list_unsent_container_intents_into_container(
        tx,
        LocalIntentLane::ContainerCreate,
        container_id,
    )? {
        if let Some(intent) = get_local_intent(tx, LocalIntentLane::ContainerCreate, &subject_id)? {
            let _ = park_refuted_intent(tx, LocalIntentLane::ContainerCreate, &intent, now_iso)?;
        }
    }
    hold_unsent_documents_in_container(tx, DOCUMENTS_APP_KIND, container_id, now_iso)
}

fn park_refuted_intent<S: StoragePort + ?Sized>(
    tx: &mut S,
    lane: LocalIntentLane,
    intent: &LocalIntentRecord,
    now_iso: &str,
) -> Result<bool, RepoError> {
    let clear_woken = matches!(
        &intent.hold,
        LocalIntentHold::Held { kind, .. } if kind == WOKEN_REFUSED_MOVE_HOLD_KIND
    );
    record_local_intent_error_cas(
        tx,
        &RecordIntentErrorCas {
            lane,
            subject_id: &intent.subject_id,
            expected_id: &intent.id,
            expected_updated_at: &intent.updated_at,
            sync_status: LocalIntentSyncStatus::Blocked,
            failure_code: Some(REFUTED_FOLDER_ROLE_REFUSAL_CODE),
            last_error: REFUTED_FOLDER_ROLE_MESSAGE,
            hold: clear_woken.then_some(&LocalIntentHold::None),
            now_iso,
        },
    )
}

/// Reverts a queued folder move back to its previous parent with a notice when
/// possible, or parks it so the folder is never moved into the refuted target.
fn withdraw_container_move<S: StoragePort + ?Sized>(
    tx: &mut S,
    intent: &LocalIntentRecord,
    now_iso: &str,
) -> Result<(), RepoError> {
    if let Some(ref prev_parent) = intent.source_container_id
        && !prev_parent.is_empty()
        && *prev_parent != intent.target_container_id
        && get_container(tx, prev_parent)?.is_some()
    {
        let organization_id = get_container(tx, &intent.subject_id)?
            .map(|ctr| ctr.organization_id)
            .filter(|s| !s.is_empty());
        let notice = LocalSyncNoticeRecord {
            id: ["refuted-role-move-", &intent.id].concat(),
            kind: "container_move_reverted".to_owned(),
            organization_id,
            object_id: intent.subject_id.clone(),
            refusal_code: REFUTED_FOLDER_ROLE_REFUSAL_CODE.to_owned(),
            message: REFUTED_FOLDER_ROLE_MESSAGE.to_owned(),
            created_at: now_iso.to_owned(),
        };
        match abandon_container_move_intent_cas(
            tx,
            &AbandonContainerMoveInput {
                container_id: &intent.subject_id,
                expected_id: Some(&intent.id),
                expected_updated_at: Some(&intent.updated_at),
                previous_parent_id: prev_parent,
                notice: Some(&notice),
                user_chose_place: false,
                now_iso,
            },
        ) {
            Ok(_) => return Ok(()),
            Err(RepoError::InvalidInput(_)) => {}
            Err(other) => return Err(other),
        }
    }
    let _ = park_refuted_intent(tx, LocalIntentLane::ContainerMove, intent, now_iso)?;
    Ok(())
}

/// Parks the move with its reason first, so that it is never sent, even if the
/// folder it came from is gone and the document cannot go back there.
fn withdraw_move<S: StoragePort + ?Sized>(
    tx: &mut S,
    intent: &LocalIntentRecord,
    refuted_container_id: &str,
    now_iso: &str,
) -> Result<(), RepoError> {
    let parked = park_refuted_intent(tx, LocalIntentLane::DocumentPlacement, intent, now_iso)?;
    let subject = Some(intent.subject_id.as_str());
    let placed = match load_placed_document(tx, intent.local_id.as_deref(), subject) {
        Ok(placed) => placed,
        Err(EditingError::DocumentNotFound(_)) => return Ok(()),
        Err(EditingError::Repo(err)) => return Err(err),
        Err(other) => return Err(RepoError::InvalidInput(other.to_string())),
    };
    let links = placed.links();
    let has_keep_for_refuted = list_intent_link_targets(tx, std::slice::from_ref(&intent.id))?
        .remove(&intent.id)
        .unwrap_or_default()
        .iter()
        .any(|t| {
            t.container_id == refuted_container_id && t.operation == IntentLinkOperation::Keep
        });
    let restored = invert_placement_intent_links(tx, intent, &links)?;
    let mut can_go_back = parked && !has_keep_for_refuted && !restored.is_empty();
    for container_id in restored.difference(&links) {
        can_go_back = can_go_back && get_container(tx, container_id)?.is_some();
    }
    if !can_go_back {
        return request_revalidation_for_unreconciled_parked_move(tx, intent, now_iso);
    }
    let source = intent.source_container_id.as_deref();
    let primary = fallback_primary_container(source, placed.primary(), &restored);
    let empty = StringSet::new();
    let _ = write_relink_projections(
        tx,
        &RelinkProjectionInput {
            local_id: &placed.row.local_id,
            server_doc_id: subject,
            primary_container_id: &primary,
            expected_org: placed.organization_id(),
            links: &restored,
            chosen: &empty,
        },
        now_iso,
    )?;
    mark_parked_placement_reconciled(tx, &intent.id, now_iso)?;
    let _ = recompute_documents_effective_access_for_server_ids(tx, &[&intent.subject_id])?;
    Ok(())
}

#[cfg(test)]
#[path = "refuted_roles_listing_tests.rs"]
mod listing_tests;
