//! `container.move` local-intent replay with carried descendant rekeys,
//! already-applied adoption, structural-bound automatic reversion +
//! `local_sync_notices`, and permanent 4xx parking.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::intent_ops::delete_local_intent_cas;
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
};

use super::super::SyncError;
use super::super::executor::{DefaultSyncLaneExecutor, VerifiedContainerProjectionRef as Ctr};
use super::super::executor_trust::{
    cache_verified_container_projection, fetch_and_verify_container_projections_pair,
};
use super::super::http::SyncHttpClient;
use super::super::refused_moves::{
    fetch_superseded_source_projection, is_moved_since, is_woken, park_or_defer_missing_local,
    park_unsendable, set_status,
};
use super::plan_helpers::read_projection_leaf;
use super::wire_types::{
    CODE_CONTAINER_MUTATION_STATE_STALE, is_forbidden_error, park_or_propagate_intent_http_error,
};
use super::workflows_move_recite::{
    MovedContainerOutcome, move_container_for_replay, recite_moved_descendants,
};
use crate::editing::cancelled_moves::is_cancelled;
use crate::sync::crawl::cancelled_moves::{drop_superseded_move, settle_cancelled_container_move};
use crate::sync::crawl::places::places_parse::{
    parse_signed_projection_places, parse_verified_parent_path_summary,
};
use crate::sync::crawl::refuted_roles::ensure_destination_role_unchanged;
use crate::sync::crawl::reverted_moves::{
    revert_circular_move, revert_structural_move_refusal, structural_move_refusal_code,
};
use crate::sync::crawl::signed_places::would_wait_for_signed_child_place;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::step_recipient_refresh::MutationPorts;

/// Outcome of replaying one `container.move` local intent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ContainerMoveReplayOutcome {
    /// Move applied (or already applied on server) and local intent settled.
    Settled,
    /// The folder has been moved since the refusal; the older move was dropped unsent.
    Superseded,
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
    /// The folder's verified projection shows somebody has moved it since.
    MovedSince(Box<Value>),
    /// The destination lies inside the folder, whose verified projection this is.
    Circular(Box<Value>),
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
    if is_cancelled(intent) || is_woken(intent) {
        return Ok(MoveReplayPrep::Ready {
            organization_id: container.organization_id,
        });
    }
    let Some(target_parent) = get_container(storage, &intent.target_container_id)? else {
        let _ = set_status(
            storage,
            intent,
            LocalIntentSyncStatus::Unavailable,
            "missing_local_container",
            "Destination folder is missing locally",
            None,
            now_iso,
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
    let chosen_by = get_container(ports.storage, &intent.target_container_id)?
        .and_then(|held| held.system_slot);
    let (source, dest) = fetch_and_verify_container_projections_pair(
        ports.exec,
        ports.storage,
        ports.client,
        ports.held,
        &intent.subject_id,
        &intent.target_container_id,
        now_iso,
    )?;
    ensure_destination_role_unchanged(
        ports.storage,
        &intent.target_container_id,
        chosen_by.as_deref(),
    )?;
    Ok((source, dest, false))
}

fn forget_move_projections(exec: &mut DefaultSyncLaneExecutor, intent: &LocalIntentRecord) {
    for id in [&intent.subject_id, &intent.target_container_id] {
        exec.remove_verified_container_projection(id);
    }
}

fn is_non_2fa_read_refusal(err: &SyncError) -> bool {
    is_forbidden_error(err) || matches!(err, SyncError::HttpStatus(http) if http.status == 404)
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
            match load_move_projections(ports, intent, attempt == 0 && !woken, now_iso) {
                Ok(loaded) => loaded,
                Err(err) => {
                    if woken && is_non_2fa_read_refusal(&err) {
                        match fetch_superseded_source_projection(ports, intent, now_iso) {
                            Ok(Some(proj)) => return Ok(MoveAttempt::MovedSince(Box::new(proj))),
                            Err(fallback_err) if !is_non_2fa_read_refusal(&fallback_err) => {
                                return Err(Box::new((fallback_err, None)));
                            }
                            Ok(None) | Err(_) => {}
                        }
                    }
                    return Err(Box::new((err, None)));
                }
            };
        let source_parent = read_projection_leaf(&source_proj)
            .map_err(|e| Box::new((e, None)))?
            .parent_id;
        if woken && is_moved_since(intent, source_parent) {
            return Ok(MoveAttempt::MovedSince(Box::new(source_proj)));
        }
        let already_applied = source_parent == Some(intent.target_container_id.as_str());
        if !already_applied && used_primed && attempt == 0 {
            let places = parse_signed_projection_places(&dest_proj, Some(&intent.subject_id))
                .map_err(|e| Box::new((e, None)))?;
            if would_wait_for_signed_child_place(
                ports.exec,
                ports.storage,
                &intent.subject_id,
                &places,
            )
            .map_err(|e| Box::new((e, None)))?
            {
                forget_move_projections(ports.exec, intent);
                attempt = 1;
                continue;
            }
        }
        let author = ports.exec.author_for_organization(organization_id);
        let res = ports.retry_with_current_in(Some(organization_id), now_iso, |ports| {
            ports
                .exec
                .with_org_mutation_context(&author, now_iso, |ctx, known_keks| {
                    move_container_for_replay(
                        ports.storage,
                        ports.client,
                        ports.crypto,
                        ports.rng,
                        ports.held,
                        &source_proj,
                        &dest_proj,
                        ctx,
                        known_keks,
                    )
                })
        });
        // Without a copy of its own, a lane has just read both folders, and
        // only a change since then is a reason to read them again. A primed
        // refusal cannot tell whether an earlier move landed on the server.
        let retry_stale_409 = res.as_ref().is_err_and(|err| {
            (used_primed && err.is_http_status(409))
                || err.is_conflict_with_code(CODE_CONTAINER_MUTATION_STATE_STALE)
        });
        let retry_primed = used_primed
            && match &res {
                Err(SyncError::ContainerAuthorAccess(_)) => true,
                Err(err) => structural_move_refusal_code(err).is_some(),
                Ok(_) => false,
            };
        match res {
            Err(_) if attempt == 0 && (retry_stale_409 || retry_primed) => {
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
            Err(SyncError::ContainerMoveCycle) => {
                return Ok(MoveAttempt::Circular(Box::new(source_proj)));
            }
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
            let p = Ctr::from_verified(&rotated.writer_projection);
            cache_verified_container_projection(held, p);
            exec.prime_verified_container_projection(
                intent.subject_id.clone(),
                rotated.writer_projection,
            );
        }
        MovedContainerOutcome::AlreadyApplied(_) => {
            exec.remove_verified_container_projection(&intent.subject_id);
        }
    }
    exec.clear_prefetched_doc_caches();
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
    let mut ports = MutationPorts {
        exec,
        storage,
        client,
        crypto,
        rng,
        held,
    };
    if is_woken(intent) {
        let (ctr, dst) = (
            get_container(ports.storage, &intent.subject_id)?,
            get_container(ports.storage, &intent.target_container_id)?,
        );
        let synced = |r: &Option<tearleads_client::repos::containers::ContainerRecord>| {
            r.as_ref().is_some_and(|c| c.server_created_at.is_some())
        };
        if !synced(&ctr) || !synced(&dst) {
            ports
                .exec
                .remove_verified_container_projection(&intent.target_container_id);
            return match fetch_superseded_source_projection(&mut ports, intent, now_iso) {
                Ok(Some(proj)) => {
                    let summary = parse_verified_parent_path_summary(&proj)?;
                    drop_superseded_move(ports.exec, ports.storage, intent, &summary, now_iso)
                }
                Ok(None) => Ok(park_or_defer_missing_local(
                    ports.storage,
                    intent,
                    ctr.as_ref(),
                    dst.as_ref(),
                    now_iso,
                )?),
                Err(err) => park_or_propagate_move_error(ports.storage, intent, err, now_iso),
            };
        }
    }
    let organization_id = match prepare_move_replay(ports.storage, intent, now_iso)? {
        MoveReplayPrep::Outcome(outcome) => return Ok(outcome),
        MoveReplayPrep::Ready { organization_id } => organization_id,
    };
    if is_cancelled(intent) {
        return match settle_cancelled_container_move(&mut ports, intent, now_iso) {
            Ok(outcome) => Ok(outcome),
            Err(err) => park_or_propagate_move_error(ports.storage, intent, err, now_iso),
        };
    }
    match execute_move_with_primed_retry(&mut ports, &organization_id, intent, now_iso) {
        Ok(MoveAttempt::Done(outcome)) => {
            if let MovedContainerOutcome::Moved(ref rotated) = outcome {
                recite_moved_descendants(&mut ports, &organization_id, &rotated.ack, now_iso)?;
            }
            settle_move_outcome(ports.exec, ports.storage, ports.held, intent, outcome)
        }
        Ok(MoveAttempt::MovedSince(source_proj)) => {
            let summary = parse_verified_parent_path_summary(&source_proj)?;
            drop_superseded_move(ports.exec, ports.storage, intent, &summary, now_iso)
        }
        Ok(MoveAttempt::Circular(source_proj)) => {
            match revert_circular_move(&mut ports, &organization_id, intent, *source_proj, now_iso)
            {
                Ok(outcome) => Ok(outcome),
                Err(err) => park_or_propagate_move_error(ports.storage, intent, err, now_iso),
            }
        }
        Err(failed) => handle_move_replay_error(
            ports.storage,
            ports.rng,
            &organization_id,
            intent,
            failed.0,
            failed.1.as_deref(),
            now_iso,
        ),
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
        SyncError::HeldByPlace => Ok(ContainerMoveReplayOutcome::Parked),
        other => park_or_propagate_move_error(storage, intent, other, now_iso),
    }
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
