//! `container.move` local-intent replay with carried descendant rekeys,
//! already-applied adoption, structural-bound automatic reversion +
//! `local_sync_notices`, and permanent 4xx parking.

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::intent_ops::{
    AbandonContainerMoveInput, RecordIntentErrorCas, abandon_container_move_intent_cas,
    delete_local_intent_cas, record_local_intent_error_cas,
};
use tearleads_client::repos::intents::{
    LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus, LocalSyncNoticeRecord,
};

use super::super::SyncError;
use super::super::document_write::random_uuid_v4;
use super::super::executor::DefaultSyncLaneExecutor;
use super::super::http::SyncHttpClient;
use super::super::projections_citations::HeldProjectionCitations;
use super::wire_types::{CODE_CONTAINER_CARRIED_REKEY_LIMIT_REACHED, CODE_CONTAINER_PATH_TOO_DEEP};
use super::workflows_move_recite::{MovedContainerOutcome, replay_move_container};

/// Outcome of replaying one `container.move` local intent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ContainerMoveReplayOutcome {
    /// Move applied (or already applied on server) and local intent settled.
    Settled,
    /// Target parent is still local-only; wait for its create to settle.
    Deferred,
    /// Server refused move on a structural bound; local parent reverted with notice.
    Reverted,
    /// Permanent 4xx refusal parked in `local_intents`.
    Parked,
}

/// Replays one queued `container.move` local intent against the server.
///
/// # Errors
/// Returns [`SyncError`] only on transient network/5xx/storage failures.
#[allow(clippy::too_many_arguments)]
pub fn replay_container_move_intent<S, H, K, C, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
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
    let Some(container) = get_container(storage, &intent.subject_id)? else {
        let _ = delete_local_intent_cas(
            storage,
            LocalIntentLane::ContainerMove,
            &intent.subject_id,
            &intent.id,
            &intent.updated_at,
        )?;
        return Ok(ContainerMoveReplayOutcome::Settled);
    };
    let Some(target_parent) = get_container(storage, &intent.target_container_id)? else {
        let _ = record_local_intent_error_cas(
            storage,
            &RecordIntentErrorCas {
                lane: LocalIntentLane::ContainerMove,
                subject_id: &intent.subject_id,
                expected_id: &intent.id,
                expected_updated_at: &intent.updated_at,
                sync_status: LocalIntentSyncStatus::Unavailable,
                failure_code: Some("container_not_found"),
                last_error: "Destination folder is missing locally",
                hold: None,
                now_iso,
            },
        )?;
        return Ok(ContainerMoveReplayOutcome::Parked);
    };
    if target_parent.server_created_at.is_none() || container.server_created_at.is_none() {
        return Ok(ContainerMoveReplayOutcome::Deferred);
    }

    let move_res = {
        let (ctx, known_keks) = exec.split_mutation_context_mut(now_iso);
        replay_move_container(
            storage,
            client,
            crypto,
            rng,
            held,
            &intent.subject_id,
            &intent.target_container_id,
            &ctx,
            known_keks,
        )
    };
    match move_res {
        Ok(MovedContainerOutcome::Moved(_) | MovedContainerOutcome::AlreadyApplied(_)) => {
            let _ = delete_local_intent_cas(
                storage,
                LocalIntentLane::ContainerMove,
                &intent.subject_id,
                &intent.id,
                &intent.updated_at,
            )?;
            Ok(ContainerMoveReplayOutcome::Settled)
        }
        Err(SyncError::ContainerPathTooDeep) => revert_structural_move_refusal(
            storage,
            rng,
            &container.organization_id,
            intent,
            CODE_CONTAINER_PATH_TOO_DEEP,
            now_iso,
        ),
        Err(SyncError::ContainerCarriedRekeyLimit) => revert_structural_move_refusal(
            storage,
            rng,
            &container.organization_id,
            intent,
            CODE_CONTAINER_CARRIED_REKEY_LIMIT_REACHED,
            now_iso,
        ),
        Err(SyncError::HttpStatus {
            status: 409,
            code: Some(ref code),
            ..
        }) if code == CODE_CONTAINER_PATH_TOO_DEEP
            || code == CODE_CONTAINER_CARRIED_REKEY_LIMIT_REACHED
            || code == "container_cycle" =>
        {
            revert_structural_move_refusal(
                storage,
                rng,
                &container.organization_id,
                intent,
                code,
                now_iso,
            )
        }
        Err(err) => park_or_propagate_move_error(storage, intent, err, now_iso),
    }
}

fn revert_structural_move_refusal<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
    storage: &mut S,
    rng: &mut R,
    organization_id: &str,
    intent: &LocalIntentRecord,
    code: &str,
    now_iso: &str,
) -> Result<ContainerMoveReplayOutcome, SyncError> {
    let (refusal_code, reason) = if code == CODE_CONTAINER_PATH_TOO_DEEP {
        (
            "path_too_deep",
            "the destination exceeds maximum folder nesting depth",
        )
    } else if code == "container_cycle" {
        (
            "container_cycle",
            "moving this folder would create a hierarchy cycle",
        )
    } else {
        (
            "carried_rekey_limit_reached",
            "moving this folder exceeds the maximum descendant rekey limit",
        )
    };
    if let Some(ref prev_parent) = intent.source_container_id {
        let notice = LocalSyncNoticeRecord {
            id: random_uuid_v4(rng)?,
            kind: "container_move_reverted".to_owned(),
            organization_id: Some(organization_id.to_owned()),
            object_id: intent.subject_id.clone(),
            refusal_code: refusal_code.to_owned(),
            message: format!("Folder move was reverted because {reason}."),
            created_at: now_iso.to_owned(),
        };
        let _ = abandon_container_move_intent_cas(
            storage,
            &AbandonContainerMoveInput {
                container_id: &intent.subject_id,
                expected_id: Some(&intent.id),
                expected_updated_at: Some(&intent.updated_at),
                previous_parent_id: prev_parent,
                notice: Some(&notice),
                now_iso,
            },
        )?;
        return Ok(ContainerMoveReplayOutcome::Reverted);
    }
    let _ = record_local_intent_error_cas(
        storage,
        &RecordIntentErrorCas {
            lane: LocalIntentLane::ContainerMove,
            subject_id: &intent.subject_id,
            expected_id: &intent.id,
            expected_updated_at: &intent.updated_at,
            sync_status: LocalIntentSyncStatus::Blocked,
            failure_code: Some(refusal_code),
            last_error: reason,
            hold: None,
            now_iso,
        },
    )?;
    Ok(ContainerMoveReplayOutcome::Parked)
}

fn park_or_propagate_move_error<S: StoragePort + ?Sized>(
    storage: &mut S,
    intent: &LocalIntentRecord,
    err: SyncError,
    now_iso: &str,
) -> Result<ContainerMoveReplayOutcome, SyncError> {
    let classification = match &err {
        SyncError::HttpStatus { status: 403, .. } | SyncError::TwoFactorRequired { .. } => {
            Some((LocalIntentSyncStatus::Denied, "move_access_denied"))
        }
        SyncError::HttpStatus { status: 404, .. } => {
            Some((LocalIntentSyncStatus::Unavailable, "container_not_found"))
        }
        SyncError::HttpStatus {
            status: 400 | 409 | 422,
            ..
        } => Some((LocalIntentSyncStatus::Blocked, "server_rejected")),
        _ => None,
    };
    if let Some((status, code)) = classification {
        let msg = err.to_string();
        let _ = record_local_intent_error_cas(
            storage,
            &RecordIntentErrorCas {
                lane: LocalIntentLane::ContainerMove,
                subject_id: &intent.subject_id,
                expected_id: &intent.id,
                expected_updated_at: &intent.updated_at,
                sync_status: status,
                failure_code: Some(code),
                last_error: &msg,
                hold: None,
                now_iso,
            },
        )?;
        return Ok(ContainerMoveReplayOutcome::Parked);
    }
    Err(err)
}
