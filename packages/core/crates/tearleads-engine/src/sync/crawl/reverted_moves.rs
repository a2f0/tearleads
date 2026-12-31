//! Folder moves that can never happen as asked, and are taken back: the folder is
//! shown where the server has it, and a notice says why.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::intent_ops::{
    AbandonContainerMoveInput, abandon_container_move_intent_cas,
};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentRecord, LocalIntentSyncStatus, LocalSyncNoticeRecord,
};

use crate::sync::SyncError;
use crate::sync::crawl::cancelled_moves::abandon_or_park_for_verified_parent;
use crate::sync::crawl::places::places_parse::parse_verified_parent_path_summary;
use crate::sync::crawl::refused_moves::{is_woken, set_status};
use crate::sync::documents::document_write::random_uuid_v4;
use crate::sync::mutations::move_intent_replay::ContainerMoveReplayOutcome;
use crate::sync::mutations::{
    CODE_CONTAINER_CARRIED_REKEY_LIMIT_REACHED, CODE_CONTAINER_PATH_TOO_DEEP,
};
use crate::sync::runner::executor_trust::fetch_and_verify_container_projection;
use crate::sync::steps::policy::step_projection_checkpoints::container_projection_is_current;
use crate::sync::steps::repair::step_recipient_refresh::MutationPorts;

/// Two folders were moved into each other. Found on this device: the server
/// refuses such a move only as one that cites outdated folders.
const CODE_CONTAINER_CYCLE: &str = "container_cycle";

/// Returns the refusal code when `err` is a structural bound refusal for a
/// folder move (depth limit, carried rekey limit, or cycle).
pub(in crate::sync) fn structural_move_refusal_code(err: &SyncError) -> Option<&str> {
    match err {
        SyncError::ContainerPathTooDeep => Some(CODE_CONTAINER_PATH_TOO_DEEP),
        SyncError::ContainerCarriedRekeyLimit => Some(CODE_CONTAINER_CARRIED_REKEY_LIMIT_REACHED),
        SyncError::ContainerMoveCycle => Some(CODE_CONTAINER_CYCLE),
        SyncError::HttpStatus(http)
            if http.status == 409
                && matches!(
                    http.code.as_deref(),
                    Some(CODE_CONTAINER_PATH_TOO_DEEP | CODE_CONTAINER_CARRIED_REKEY_LIMIT_REACHED)
                ) =>
        {
            http.code.as_deref()
        }
        _ => None,
    }
}

/// Maps a wire structural refusal code to `(refusal_code, human_reason)`.
pub(in crate::sync) fn structural_move_refusal_message(code: &str) -> (&'static str, &'static str) {
    match code {
        CODE_CONTAINER_PATH_TOO_DEEP => (
            "path_too_deep",
            "the destination exceeds maximum folder nesting depth",
        ),
        CODE_CONTAINER_CYCLE => (
            CODE_CONTAINER_CYCLE,
            "moving this folder would create a hierarchy cycle",
        ),
        _ => (
            "carried_rekey_limit_reached",
            "moving this folder exceeds the maximum descendant rekey limit",
        ),
    }
}

/// Tells the user that a structural bound took a folder move back.
fn reverted_move_notice<R: RngPort + ?Sized>(
    rng: &mut R,
    organization_id: &str,
    intent: &LocalIntentRecord,
    (refusal_code, reason): (&str, &str),
    now_iso: &str,
) -> Result<LocalSyncNoticeRecord, SyncError> {
    Ok(LocalSyncNoticeRecord {
        id: random_uuid_v4(rng)?,
        kind: "container_move_reverted".to_owned(),
        organization_id: Some(organization_id.to_owned()),
        object_id: intent.subject_id.clone(),
        refusal_code: refusal_code.to_owned(),
        message: format!("Folder move was reverted because {reason}."),
        created_at: now_iso.to_owned(),
    })
}

/// Shows the folder of a move into itself where its verified `projection` has
/// it, wherever this device moved it from. Left in place, the circle would hide
/// both folders. Reading the destination can have shown that the folder has
/// moved on since, so that it is read again.
pub(in crate::sync) fn revert_circular_move<S, H, K, C, R>(
    ports: &mut MutationPorts<'_, '_, S, H, K, C, R>,
    organization_id: &str,
    intent: &LocalIntentRecord,
    mut projection: Value,
    now_iso: &str,
) -> Result<ContainerMoveReplayOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    if !container_projection_is_current(
        ports.storage,
        crate::sync::ServedProjectionRef::from_wire(&projection),
    )? {
        projection = fetch_and_verify_container_projection(
            ports.exec,
            ports.storage,
            ports.client,
            ports.held,
            &intent.subject_id,
            now_iso,
        )?;
    }
    ports.exec.clear_prefetched_doc_caches();
    let refusal = structural_move_refusal_message(CODE_CONTAINER_CYCLE);
    let notice = reverted_move_notice(ports.rng, organization_id, intent, refusal, now_iso)?;
    let summary = parse_verified_parent_path_summary(&projection)?;
    abandon_or_park_for_verified_parent(
        ports.storage,
        intent,
        &summary,
        ContainerMoveReplayOutcome::Reverted,
        Some(&notice),
        now_iso,
    )
}

/// Reverts a folder move refused on a structural bound when a fresh verified
/// projection still places it under `source_container_id`; otherwise parks it
/// as `Blocked` and clears any woken hold.
pub(in crate::sync) fn revert_structural_move_refusal<
    S: StoragePort + ?Sized,
    R: RngPort + ?Sized,
>(
    storage: &mut S,
    rng: &mut R,
    organization_id: &str,
    intent: &LocalIntentRecord,
    code: &str,
    verified_server_parent: Option<&str>,
    now_iso: &str,
) -> Result<ContainerMoveReplayOutcome, SyncError> {
    let (refusal_code, reason) = structural_move_refusal_message(code);
    let mut park_message = reason.to_owned();
    if let Some(ref prev_parent) = intent.source_container_id
        && *prev_parent != intent.target_container_id
        && verified_server_parent == Some(prev_parent.as_str())
    {
        let refusal = (refusal_code, reason);
        let notice = reverted_move_notice(rng, organization_id, intent, refusal, now_iso)?;
        match abandon_container_move_intent_cas(
            storage,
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
            Ok(_) => return Ok(ContainerMoveReplayOutcome::Reverted),
            Err(RepoError::InvalidInput(why)) => {
                park_message = format!("{reason}; cannot revert automatically: {why}");
            }
            Err(other) => return Err(other.into()),
        }
    }
    let clear_woken = is_woken(intent).then_some(&LocalIntentHold::None);
    let _ = set_status(
        storage,
        intent,
        LocalIntentSyncStatus::Blocked,
        refusal_code,
        &park_message,
        clear_woken,
        now_iso,
    )?;
    Ok(ContainerMoveReplayOutcome::Parked)
}
