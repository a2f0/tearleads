//! `container.move` local-intent replay with carried descendant rekeys,
//! already-applied adoption, structural-bound automatic reversion +
//! `local_sync_notices`, and permanent 4xx parking.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::intent_ops::{
    AbandonContainerMoveInput, RecordIntentErrorCas, abandon_container_move_intent_cas,
    delete_local_intent_cas, record_local_intent_error_cas,
};
use tearleads_client::repos::intents::{
    LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus, LocalSyncNoticeRecord,
};

use super::super::SyncError;
use super::super::cancelled_moves::settle_cancelled_container_move;
use super::super::document_write::random_uuid_v4;
use super::super::executor::DefaultSyncLaneExecutor;
use super::super::executor_trust::{
    cache_verified_container_projection, fetch_and_verify_container_projections_pair,
};
use super::super::http::SyncHttpClient;
use super::super::projections_citations::HeldProjectionCitations;
use super::plan_helpers::read_projection_leaf;
use super::wire_types::{
    CODE_CONTAINER_CARRIED_REKEY_LIMIT_REACHED, CODE_CONTAINER_MUTATION_STATE_STALE,
    CODE_CONTAINER_PATH_TOO_DEEP, park_or_propagate_intent_http_error,
};
use super::workflows_move_recite::{MovedContainerOutcome, move_container};
use crate::editing::cancelled_moves::is_cancelled;
use crate::sync::step_recipient_refresh::MutationPorts;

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
    /// Cancelled move could not reparent locally yet (missing local parent or
    /// hierarchy conflict); intent stays parked and these ancestor lanes
    /// (or root when empty) should be crawled to catch up the local tree.
    ParentCrawlNeeded {
        /// Local ancestor container IDs to crawl (empty = crawl root).
        parent_container_ids: Vec<String>,
    },
}

enum MoveReplayPrep {
    Outcome(ContainerMoveReplayOutcome),
    Ready { organization_id: String },
}

fn prepare_move_replay<S: StoragePort + ?Sized>(
    storage: &mut S,
    intent: &LocalIntentRecord,
    now_iso: &str,
) -> Result<MoveReplayPrep, SyncError> {
    let Some(container) = get_container(storage, &intent.subject_id)? else {
        let _ = delete_local_intent_cas(
            storage,
            LocalIntentLane::ContainerMove,
            &intent.subject_id,
            &intent.id,
            &intent.updated_at,
        )?;
        return Ok(MoveReplayPrep::Outcome(ContainerMoveReplayOutcome::Settled));
    };
    if container.server_created_at.is_none() {
        return Ok(MoveReplayPrep::Outcome(
            ContainerMoveReplayOutcome::Deferred,
        ));
    }
    if is_cancelled(intent) {
        return Ok(MoveReplayPrep::Ready {
            organization_id: container.organization_id,
        });
    }
    let Some(target_parent) = get_container(storage, &intent.target_container_id)? else {
        let _ = record_local_intent_error_cas(
            storage,
            &RecordIntentErrorCas {
                lane: LocalIntentLane::ContainerMove,
                subject_id: &intent.subject_id,
                expected_id: &intent.id,
                expected_updated_at: &intent.updated_at,
                sync_status: LocalIntentSyncStatus::Unavailable,
                failure_code: Some("missing_local_container"),
                last_error: "Destination folder is missing locally",
                hold: None,
                now_iso,
            },
        )?;
        return Ok(MoveReplayPrep::Outcome(ContainerMoveReplayOutcome::Parked));
    };
    if target_parent.server_created_at.is_none() {
        return Ok(MoveReplayPrep::Outcome(
            ContainerMoveReplayOutcome::Deferred,
        ));
    }
    Ok(MoveReplayPrep::Ready {
        organization_id: container.organization_id,
    })
}

fn load_move_projections<S, H, K, C, R>(
    ports: &mut MutationPorts<'_, '_, S, H, K, C, R>,
    intent: &LocalIntentRecord,
    allow_cached: bool,
    now_iso: &str,
) -> Result<(Value, Value, bool), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut cached = |container_id: &str| -> Result<Option<Value>, SyncError> {
        if !allow_cached {
            return Ok(None);
        }
        let found = ports
            .exec
            .cached_container_projection(ports.storage, container_id)?;
        Ok(found.cloned())
    };
    if let (Some(source), Some(dest)) = (
        cached(&intent.subject_id)?,
        cached(&intent.target_container_id)?,
    ) {
        return Ok((source, dest, true));
    }
    // Fetching only one of them can show that the other has changed too.
    let (source, dest) = fetch_and_verify_container_projections_pair(
        ports.exec,
        ports.storage,
        ports.client,
        ports.held,
        &intent.subject_id,
        &intent.target_container_id,
        now_iso,
    )?;
    Ok((source, dest, false))
}

fn is_structural_move_refusal(err: &SyncError) -> bool {
    matches!(
        err,
        SyncError::ContainerPathTooDeep | SyncError::ContainerCarriedRekeyLimit
    ) || matches!(
        err,
        SyncError::HttpStatus {
            status: 409,
            code: Some(code),
            ..
        } if matches!(
            code.as_str(),
            CODE_CONTAINER_PATH_TOO_DEEP
                | CODE_CONTAINER_CARRIED_REKEY_LIMIT_REACHED
                | "container_cycle"
        )
    )
}

fn execute_move_with_primed_retry<S, H, K, C, R>(
    ports: &mut MutationPorts<'_, '_, S, H, K, C, R>,
    organization_id: &str,
    intent: &LocalIntentRecord,
    now_iso: &str,
) -> Result<MovedContainerOutcome, Box<(SyncError, Option<String>)>>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut attempt = 0_u8;
    loop {
        let (source_proj, dest_proj, used_primed) =
            load_move_projections(ports, intent, attempt == 0, now_iso)
                .map_err(|err| Box::new((err, None)))?;
        let author = ports.exec.author_for_organization(organization_id);
        let res = ports.retry_with_current(now_iso, |ports| {
            let (ctx, known_keks) = ports
                .exec
                .split_mutation_context_with_author_mut(&author, now_iso);
            move_container(
                ports.storage,
                ports.client,
                ports.crypto,
                ports.rng,
                ports.held,
                &source_proj,
                &dest_proj,
                true,
                &ctx,
                known_keks,
            )
        });
        // Without a copy of its own, a lane has just read both folders, and
        // only a change since then is a reason to read them again. A primed
        // refusal cannot tell whether an earlier move landed on the server.
        let retry_stale_409 = matches!(
            &res,
            Err(SyncError::HttpStatus { status: 409, code, .. })
                if used_primed || code.as_deref() == Some(CODE_CONTAINER_MUTATION_STATE_STALE)
        );
        let retry_primed_structural =
            used_primed && matches!(&res, Err(err) if is_structural_move_refusal(err));
        match res {
            Err(_) if attempt == 0 && (retry_stale_409 || retry_primed_structural) => {
                ports
                    .exec
                    .remove_verified_container_projection(&intent.subject_id);
                ports
                    .exec
                    .remove_verified_container_projection(&intent.target_container_id);
                attempt = 1;
            }
            // The server can have moved it since, without an answer reaching here.
            Ok(MovedContainerOutcome::AlreadyApplied(_)) if used_primed && attempt == 0 => {
                ports
                    .exec
                    .remove_verified_container_projection(&intent.subject_id);
                attempt = 1;
            }
            Ok(outcome) => return Ok(outcome),
            Err(err) => {
                let verified_parent = (!used_primed)
                    .then(|| {
                        read_projection_leaf(&source_proj)
                            .ok()
                            .and_then(|leaf| leaf.parent_id.map(str::to_owned))
                    })
                    .flatten();
                return Err(Box::new((err, verified_parent)));
            }
        }
    }
}

fn settle_move_outcome<S: StoragePort + ?Sized>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    held: &mut HeldProjectionCitations,
    intent: &LocalIntentRecord,
    outcome: MovedContainerOutcome,
) -> Result<ContainerMoveReplayOutcome, SyncError> {
    match outcome {
        MovedContainerOutcome::Moved(rotated) => {
            cache_verified_container_projection(held, &rotated.writer_projection);
            exec.prime_verified_container_projection(
                intent.subject_id.clone(),
                rotated.writer_projection,
            );
            exec.clear_prefetched_doc_caches();
        }
        MovedContainerOutcome::AlreadyApplied(_) => {
            exec.remove_verified_container_projection(&intent.subject_id);
            exec.clear_prefetched_doc_caches();
        }
    }
    let _ = delete_local_intent_cas(
        storage,
        LocalIntentLane::ContainerMove,
        &intent.subject_id,
        &intent.id,
        &intent.updated_at,
    )?;
    Ok(ContainerMoveReplayOutcome::Settled)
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
    let organization_id = match prepare_move_replay(storage, intent, now_iso)? {
        MoveReplayPrep::Outcome(outcome) => return Ok(outcome),
        MoveReplayPrep::Ready { organization_id } => organization_id,
    };
    let mut ports = MutationPorts {
        exec,
        storage,
        client,
        crypto,
        rng,
        held,
    };
    if is_cancelled(intent) {
        return match settle_cancelled_container_move(&mut ports, intent, now_iso) {
            Ok(outcome) => Ok(outcome),
            Err(err) => park_or_propagate_move_error(ports.storage, intent, err, now_iso),
        };
    }
    match execute_move_with_primed_retry(&mut ports, &organization_id, intent, now_iso) {
        Ok(outcome) => settle_move_outcome(ports.exec, ports.storage, ports.held, intent, outcome),
        Err(failed) => {
            let (err, verified_server_parent) = *failed;
            handle_move_replay_error(
                ports.storage,
                ports.rng,
                &organization_id,
                intent,
                err,
                verified_server_parent.as_deref(),
                now_iso,
            )
        }
    }
}

fn handle_move_replay_error<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
    storage: &mut S,
    rng: &mut R,
    organization_id: &str,
    intent: &LocalIntentRecord,
    err: SyncError,
    verified_server_parent: Option<&str>,
    now_iso: &str,
) -> Result<ContainerMoveReplayOutcome, SyncError> {
    match err {
        SyncError::ContainerPathTooDeep => revert_structural_move_refusal(
            storage,
            rng,
            organization_id,
            intent,
            CODE_CONTAINER_PATH_TOO_DEEP,
            verified_server_parent,
            now_iso,
        ),
        SyncError::ContainerCarriedRekeyLimit => revert_structural_move_refusal(
            storage,
            rng,
            organization_id,
            intent,
            CODE_CONTAINER_CARRIED_REKEY_LIMIT_REACHED,
            verified_server_parent,
            now_iso,
        ),
        SyncError::HttpStatus {
            status: 409,
            code: Some(ref code),
            ..
        } if code == CODE_CONTAINER_PATH_TOO_DEEP
            || code == CODE_CONTAINER_CARRIED_REKEY_LIMIT_REACHED
            || code == "container_cycle" =>
        {
            revert_structural_move_refusal(
                storage,
                rng,
                organization_id,
                intent,
                code,
                verified_server_parent,
                now_iso,
            )
        }
        other => park_or_propagate_move_error(storage, intent, other, now_iso),
    }
}

fn revert_structural_move_refusal<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
    storage: &mut S,
    rng: &mut R,
    organization_id: &str,
    intent: &LocalIntentRecord,
    code: &str,
    verified_server_parent: Option<&str>,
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
    let mut park_message = reason.to_owned();
    // Only revert locally when a fresh server projection still puts the folder
    // under `prev_parent`; otherwise an earlier move may have landed elsewhere.
    if let Some(ref prev_parent) = intent.source_container_id
        && *prev_parent != intent.target_container_id
        && verified_server_parent == Some(prev_parent.as_str())
    {
        let notice = LocalSyncNoticeRecord {
            id: random_uuid_v4(rng)?,
            kind: "container_move_reverted".to_owned(),
            organization_id: Some(organization_id.to_owned()),
            object_id: intent.subject_id.clone(),
            refusal_code: refusal_code.to_owned(),
            message: format!("Folder move was reverted because {reason}."),
            created_at: now_iso.to_owned(),
        };
        match abandon_container_move_intent_cas(
            storage,
            &AbandonContainerMoveInput {
                container_id: &intent.subject_id,
                expected_id: Some(&intent.id),
                expected_updated_at: Some(&intent.updated_at),
                previous_parent_id: prev_parent,
                notice: Some(&notice),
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
    let _ = record_local_intent_error_cas(
        storage,
        &RecordIntentErrorCas {
            lane: LocalIntentLane::ContainerMove,
            subject_id: &intent.subject_id,
            expected_id: &intent.id,
            expected_updated_at: &intent.updated_at,
            sync_status: LocalIntentSyncStatus::Blocked,
            failure_code: Some(refusal_code),
            last_error: &park_message,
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
    let _ = park_or_propagate_intent_http_error(
        storage,
        LocalIntentLane::ContainerMove,
        intent,
        err,
        "move_access_denied",
        now_iso,
    )?;
    Ok(ContainerMoveReplayOutcome::Parked)
}
