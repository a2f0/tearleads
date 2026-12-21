//! `container.move` local-intent replay with carried descendant rekeys,
//! already-applied adoption, structural-bound automatic reversion +
//! `local_sync_notices`, and permanent 4xx parking.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::intent_ops::{
    AbandonContainerMoveInput, abandon_container_move_intent_cas, delete_local_intent_cas,
};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
    LocalSyncNoticeRecord,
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
use super::super::refused_moves::{
    MovedSinceSettlement, cancel_as_moved_since, is_moved_since, is_woken, park_unsendable,
    set_status, structural_move_refusal_code, structural_move_refusal_message,
};
use super::plan_helpers::read_projection_leaf;
use super::wire_types::{CODE_CONTAINER_MUTATION_STATE_STALE, park_or_propagate_intent_http_error};
use super::workflows_move_recite::{MovedContainerOutcome, move_container};
use crate::editing::cancelled_moves::is_cancelled;
use crate::sync::step_recipient_refresh::MutationPorts;

/// Outcome of replaying one `container.move` local intent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ContainerMoveReplayOutcome {
    /// Move applied (or already applied on server) and local intent settled.
    Settled,
    /// The folder has been moved since the refusal; the older move was dropped unsent.
    Superseded,
    /// Same as `Superseded`, but the verified server parent is not held locally yet.
    SupersededCrawlNeeded,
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

/// What came of trying one move against the verified folders.
enum MoveAttempt {
    Done(MovedContainerOutcome),
    /// The folder is now under this parent, where somebody has moved it since.
    MovedSince(Option<String>),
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
        if is_cancelled(intent) {
            let _ = delete_local_intent_cas(
                storage,
                LocalIntentLane::ContainerMove,
                &intent.subject_id,
                &intent.id,
                &intent.updated_at,
            )?;
            return Ok(MoveReplayPrep::Outcome(ContainerMoveReplayOutcome::Settled));
        }
        // Unsigned discovery tombstones leave queued moves intact (LocalWorkSurvives),
        // so a missing local container parks the move in sight instead of dropping it.
        let _ = park_unsendable(
            storage,
            intent,
            "missing_local_container",
            "The folder is missing locally",
            now_iso,
        )?;
        return Ok(MoveReplayPrep::Outcome(ContainerMoveReplayOutcome::Parked));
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
        let reason = "Destination folder is missing locally";
        if is_woken(intent) {
            let _ = park_unsendable(storage, intent, "missing_local_container", reason, now_iso)?;
        } else {
            let _ = set_status(
                storage,
                intent,
                LocalIntentSyncStatus::Unavailable,
                "missing_local_container",
                reason,
                None,
                now_iso,
            )?;
        }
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

fn forget_move_projections(exec: &mut DefaultSyncLaneExecutor, intent: &LocalIntentRecord) {
    for id in [&intent.subject_id, &intent.target_container_id] {
        exec.remove_verified_container_projection(id);
    }
}

fn execute_move_with_primed_retry<S, H, K, C, R>(
    ports: &mut MutationPorts<'_, '_, S, H, K, C, R>,
    organization_id: &str,
    intent: &LocalIntentRecord,
    now_iso: &str,
) -> Result<MoveAttempt, Box<(SyncError, Option<String>)>>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut attempt = 0_u8;
    loop {
        let woken = is_woken(intent);
        if woken {
            forget_move_projections(ports.exec, intent);
        }
        let (source_proj, dest_proj, used_primed) =
            load_move_projections(ports, intent, attempt == 0 && !woken, now_iso)
                .map_err(|err| Box::new((err, None)))?;
        if woken {
            let parent_id = read_projection_leaf(&source_proj)
                .map_err(|err| Box::new((err, None)))?
                .parent_id;
            if is_moved_since(intent, parent_id) {
                return Ok(MoveAttempt::MovedSince(parent_id.map(str::to_owned)));
            }
        }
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
        let retry_primed_structural = used_primed
            && res
                .as_ref()
                .err()
                .and_then(structural_move_refusal_code)
                .is_some();
        let retry_primed_access =
            used_primed && matches!(&res, Err(SyncError::ContainerAuthorAccess(_)));
        match res {
            Err(_)
                if attempt == 0
                    && (retry_stale_409 || retry_primed_structural || retry_primed_access) =>
            {
                forget_move_projections(ports.exec, intent);
                attempt = 1;
            }
            // The server can have moved it since, without an answer reaching here.
            Ok(MovedContainerOutcome::AlreadyApplied(_)) if used_primed && attempt == 0 => {
                ports
                    .exec
                    .remove_verified_container_projection(&intent.subject_id);
                attempt = 1;
            }
            Ok(outcome) => return Ok(MoveAttempt::Done(outcome)),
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
        Ok(MoveAttempt::Done(outcome)) => {
            settle_move_outcome(ports.exec, ports.storage, ports.held, intent, outcome)
        }
        Ok(MoveAttempt::MovedSince(parent_id)) => {
            match cancel_as_moved_since(ports.storage, intent, parent_id.as_deref(), now_iso)? {
                MovedSinceSettlement::Reparented => Ok(ContainerMoveReplayOutcome::Superseded),
                MovedSinceSettlement::CrawlNeeded => {
                    Ok(ContainerMoveReplayOutcome::SupersededCrawlNeeded)
                }
            }
        }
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
    if let Some(code) = structural_move_refusal_code(&err) {
        return revert_structural_move_refusal(
            storage,
            rng,
            organization_id,
            intent,
            code,
            verified_server_parent,
            now_iso,
        );
    }
    match err {
        // Left queued, it would be tried again on every pass. Always record
        // `"move_access_denied"` directly (and clear any woken hold) so stale
        // codes such as `"two_factor_required"` never survive a permission loss.
        SyncError::ContainerAuthorAccess(reason) => {
            let _ = set_status(
                storage,
                intent,
                LocalIntentSyncStatus::Denied,
                "move_access_denied",
                &reason,
                Some(&LocalIntentHold::None),
                now_iso,
            )?;
            Ok(ContainerMoveReplayOutcome::Parked)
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
    let (refusal_code, reason) = structural_move_refusal_message(code);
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
