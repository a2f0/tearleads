//! Refused folder moves: which of them run again, and which are out of date.
//!
//! A move the server refused is parked as `denied`. A wake moves it to
//! `pending` under the explicit [`WOKEN_REFUSED_MOVE_HOLD_KIND`] hold while
//! keeping its refusal code visible in the write queue, cleanly distinguishing
//! woken moves from fresh moves, moves put aside with backoff, and cancelled
//! moves.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::container_access::normalize_effective_access_level;
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::intent_ops::{
    RecordIntentErrorCas, get_local_intent, record_local_intent_error_cas,
};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
    WOKEN_REFUSED_MOVE_HOLD_KIND, list_local_intents_by_lane_status_bounded,
};
use tearleads_core::canonical::StringSet;

use crate::editing::cancelled_moves::is_cancelled;
use crate::sync::SyncError;
use crate::sync::crawl::containers_wire::ContainerSummaryWire;
use crate::sync::mutations::move_intent_replay::ContainerMoveReplayOutcome;
use crate::sync::mutations::plan_helpers::read_projection_leaf;
use crate::sync::runner::executor_trust::fetch_and_verify_container_projection;
use crate::sync::steps::repair::step_recipient_refresh::MutationPorts;

const MAX_LISTED_MOVES: usize = 4_096;

/// Closed wake/parking state of a queued `container.move` intent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::sync) enum RefusedMoveState {
    Fresh,
    ParkedDenied,
    ParkedMissingLocal,
    TerminalStructuralLimit,
    WokenForRetry,
    Cancelled,
}

/// Typed events transitioning [`RefusedMoveState`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::sync) enum RefusedMoveEvent {
    Wake,
    ParkDenied,
    ParkMissingLocal,
}

fn is_terminal_structural_limit(code: Option<&str>) -> bool {
    matches!(
        code,
        Some("path_too_deep" | "carried_rekey_limit_reached" | "container_cycle")
    )
}

/// Classifies a `container.move` intent into its closed [`RefusedMoveState`].
pub(in crate::sync) fn classify_refused_move(intent: &LocalIntentRecord) -> RefusedMoveState {
    if is_cancelled(intent) {
        RefusedMoveState::Cancelled
    } else if is_terminal_structural_limit(intent.failure_code.as_deref()) {
        RefusedMoveState::TerminalStructuralLimit
    } else if intent.sync_status == LocalIntentSyncStatus::Pending
        && matches!(
            &intent.hold,
            LocalIntentHold::Held { kind, .. } if kind == WOKEN_REFUSED_MOVE_HOLD_KIND
        )
    {
        RefusedMoveState::WokenForRetry
    } else if intent.sync_status == LocalIntentSyncStatus::Denied {
        RefusedMoveState::ParkedDenied
    } else if intent.sync_status == LocalIntentSyncStatus::Unavailable
        && intent.failure_code.as_deref() == Some("missing_local_container")
    {
        RefusedMoveState::ParkedMissingLocal
    } else {
        RefusedMoveState::Fresh
    }
}

/// Pure transition function for [`RefusedMoveState`].
pub(in crate::sync) const fn transition_refused_move(
    state: RefusedMoveState,
    event: RefusedMoveEvent,
) -> Option<RefusedMoveState> {
    use RefusedMoveEvent as E;
    use RefusedMoveState as S;
    match (state, event) {
        (S::ParkedDenied | S::ParkedMissingLocal, E::Wake) => Some(S::WokenForRetry),
        (S::Fresh | S::ParkedDenied | S::ParkedMissingLocal | S::WokenForRetry, E::ParkDenied) => {
            Some(S::ParkedDenied)
        }
        (S::Fresh | S::ParkedMissingLocal | S::WokenForRetry, E::ParkMissingLocal) => {
            Some(S::ParkedMissingLocal)
        }
        _ => None,
    }
}

/// Whether `intent` is explicitly in [`RefusedMoveState::WokenForRetry`].
pub(in crate::sync) fn is_woken(intent: &LocalIntentRecord) -> bool {
    classify_refused_move(intent) == RefusedMoveState::WokenForRetry
}

fn list_moves<S: StoragePort + ?Sized>(
    storage: &mut S,
    status: LocalIntentSyncStatus,
) -> Result<Vec<LocalIntentRecord>, RepoError> {
    list_local_intents_by_lane_status_bounded(
        storage,
        LocalIntentLane::ContainerMove,
        status,
        MAX_LISTED_MOVES,
    )
}

pub(in crate::sync) fn set_status<S: StoragePort + ?Sized>(
    storage: &mut S,
    intent: &LocalIntentRecord,
    sync_status: LocalIntentSyncStatus,
    failure_code: &str,
    last_error: &str,
    hold: Option<&LocalIntentHold>,
    now_iso: &str,
) -> Result<bool, RepoError> {
    record_local_intent_error_cas(
        storage,
        &RecordIntentErrorCas {
            lane: intent.lane,
            subject_id: &intent.subject_id,
            expected_id: &intent.id,
            expected_updated_at: &intent.updated_at,
            sync_status,
            failure_code: Some(failure_code),
            last_error,
            hold,
            now_iso,
        },
    )
}

/// Queues one parked move once more under [`WOKEN_REFUSED_MOVE_HOLD_KIND`],
/// still showing why it was refused.
fn wake<S: StoragePort + ?Sized>(
    storage: &mut S,
    intent: &LocalIntentRecord,
    now_iso: &str,
) -> Result<bool, RepoError> {
    if transition_refused_move(classify_refused_move(intent), RefusedMoveEvent::Wake).is_none() {
        return Ok(false);
    }
    let woken_hold = LocalIntentHold::Held {
        kind: WOKEN_REFUSED_MOVE_HOLD_KIND.to_owned(),
        since: now_iso.to_owned(),
    };
    set_status(
        storage,
        intent,
        LocalIntentSyncStatus::Pending,
        intent
            .failure_code
            .as_deref()
            .unwrap_or("move_access_denied"),
        intent.last_error.as_deref().unwrap_or_default(),
        Some(&woken_hold),
        now_iso,
    )
}

/// Queues refused folder moves once more: the move of `only`, or every one, and
/// returns whether it queued any. The replay parks one again, with its reason,
/// if its folder or destination is not held here.
///
/// # Errors
/// Returns [`RepoError`] on SQLite failure.
pub fn wake_refused_folder_moves<S: StoragePort + ?Sized>(
    storage: &mut S,
    only: Option<&str>,
    now_iso: &str,
) -> Result<bool, RepoError> {
    if let Some(id) = only {
        let Some(intent) = get_local_intent(storage, LocalIntentLane::ContainerMove, id)? else {
            return Ok(false);
        };
        return wake(storage, &intent, now_iso);
    }
    let mut woken = false;
    for intent in list_parked_refused_folder_moves(storage)? {
        woken |= wake(storage, &intent, now_iso)?;
    }
    Ok(woken)
}

/// Parks a move that cannot be sent as things stand, where a wake can find it.
/// A woken move preserves the refusal reason it already carried; a fresh move
/// records `(failure_code, reason)`. Clears any woken hold marker.
pub(in crate::sync) fn park_unsendable<S: StoragePort + ?Sized>(
    storage: &mut S,
    intent: &LocalIntentRecord,
    failure_code: &str,
    reason: &str,
    now_iso: &str,
) -> Result<bool, RepoError> {
    if transition_refused_move(classify_refused_move(intent), RefusedMoveEvent::ParkDenied)
        .is_none()
    {
        return Ok(false);
    }
    let keep_prior = is_woken(intent);
    let code = keep_prior
        .then_some(intent.failure_code.as_deref())
        .flatten()
        .unwrap_or(failure_code);
    let msg = keep_prior
        .then_some(intent.last_error.as_deref())
        .flatten()
        .unwrap_or(reason);
    set_status(
        storage,
        intent,
        LocalIntentSyncStatus::Denied,
        code,
        msg,
        Some(&LocalIntentHold::None),
        now_iso,
    )
}

/// Parked refused moves (and moves parked for a missing local destination)
/// that a listing, restoration, retry, or launch may wake for a verified check.
pub(in crate::sync) fn list_parked_refused_folder_moves<S: StoragePort + ?Sized>(
    tx: &mut S,
) -> Result<Vec<LocalIntentRecord>, RepoError> {
    let mut parked = list_moves(tx, LocalIntentSyncStatus::Denied)?;
    parked.extend(list_moves(tx, LocalIntentSyncStatus::Unavailable)?);
    parked.retain(|intent| {
        matches!(
            classify_refused_move(intent),
            RefusedMoveState::ParkedDenied | RefusedMoveState::ParkedMissingLocal
        )
    });
    Ok(parked)
}

/// Whether the folder has left the parent it was moved from, other than for the
/// destination itself: somebody has moved it since. A root projection
/// (`parent_id == None`) cannot represent a moved child folder.
pub(in crate::sync) fn is_moved_since(
    intent: &LocalIntentRecord,
    server_parent_id: Option<&str>,
) -> bool {
    let Some(parent_id) = server_parent_id else {
        return false;
    };
    intent.source_container_id.as_deref() != Some(parent_id)
        && parent_id != intent.target_container_id.as_str()
}

/// Fetches and verifies `intent.subject_id` alone to detect whether a newer
/// verified server move superseded `intent`, even when the old destination is
/// missing locally or unreadable remotely.
pub(in crate::sync) fn fetch_superseded_source_projection<S, H, K, C, R>(
    ports: &mut MutationPorts<'_, '_, S, H, K, C, R>,
    intent: &LocalIntentRecord,
    now_iso: &str,
) -> Result<Option<Value>, SyncError>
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
    let source_proj = fetch_and_verify_container_projection(
        ports.exec,
        ports.storage,
        ports.client,
        ports.held,
        &intent.subject_id,
        now_iso,
    )?;
    let parent_id = read_projection_leaf(&source_proj)?.parent_id;
    Ok(is_moved_since(intent, parent_id).then_some(source_proj))
}

/// Parks or defers a woken move whose folder or destination is absent/unsynced
/// locally after verifying the folder has not been moved elsewhere.
pub(in crate::sync) fn park_or_defer_missing_local<S: StoragePort + ?Sized>(
    storage: &mut S,
    intent: &LocalIntentRecord,
    container: Option<&tearleads_client::repos::containers::ContainerRecord>,
    target_parent: Option<&tearleads_client::repos::containers::ContainerRecord>,
    now_iso: &str,
) -> Result<ContainerMoveReplayOutcome, RepoError> {
    let missing_reason = if container.is_none() {
        Some("The folder is missing locally")
    } else if container.is_some_and(|c| c.server_created_at.is_some()) && target_parent.is_none() {
        Some("Destination folder is missing locally")
    } else {
        None
    };
    if let Some(reason) = missing_reason {
        if container.is_some()
            && intent.failure_code.as_deref() == Some("missing_local_container")
            && transition_refused_move(
                classify_refused_move(intent),
                RefusedMoveEvent::ParkMissingLocal,
            )
            .is_some()
        {
            let _ = set_status(
                storage,
                intent,
                LocalIntentSyncStatus::Unavailable,
                "missing_local_container",
                reason,
                Some(&LocalIntentHold::None),
                now_iso,
            )?;
        } else {
            let _ = park_unsendable(storage, intent, "missing_local_container", reason, now_iso)?;
        }
        Ok(ContainerMoveReplayOutcome::Parked)
    } else {
        Ok(ContainerMoveReplayOutcome::Deferred)
    }
}

/// Wakes a parked refused move when an unsigned parent-lane listing reports the
/// folder under another parent than it was moved from. Never deletes the move
/// on an unsigned listing: the woken replay verifies the signed projection
/// before cancelling or adopting.
pub(in crate::sync) fn wake_if_listed_elsewhere<S: StoragePort + ?Sized>(
    tx: &mut S,
    parked: &[LocalIntentRecord],
    listed: &ContainerSummaryWire,
    now_iso: &str,
) -> Result<bool, RepoError> {
    match parked.iter().find(|i| i.subject_id == listed.id) {
        Some(intent)
            if listed.parent_id.is_some() && intent.source_container_id != listed.parent_id =>
        {
            wake(tx, intent, now_iso)
        }
        _ => Ok(false),
    }
}

/// Whether this device's levels allow the move, as the app asks for it:
/// `admin` on the folder and write access on its destination, with neither
/// container belonging to a paused organization.
fn may_move_folder<S: StoragePort + ?Sized>(
    tx: &mut S,
    intent: &LocalIntentRecord,
    paused_org_ids: &StringSet,
) -> Result<bool, RepoError> {
    let mut level = |id: &str| -> Result<Option<&'static str>, RepoError> {
        Ok(get_container(tx, id)?
            .filter(|c| !paused_org_ids.contains(&c.organization_id))
            .map(|c| normalize_effective_access_level(&c.effective_access_level)))
    };
    Ok(level(&intent.subject_id)? == Some("admin")
        && matches!(level(&intent.target_container_id)?, Some("write" | "admin")))
}

/// The parked moves that this device's levels do not allow at present.
pub(in crate::sync) fn list_moves_without_access<S: StoragePort + ?Sized>(
    tx: &mut S,
    paused_org_ids: &StringSet,
) -> Result<Vec<LocalIntentRecord>, RepoError> {
    let mut waiting = Vec::new();
    for intent in list_parked_refused_folder_moves(tx)? {
        if !may_move_folder(tx, &intent, paused_org_ids)? {
            waiting.push(intent);
        }
    }
    Ok(waiting)
}

/// Queues each of `waiting` once more if the applied listing, restoration, or
/// membership sweep has given the access back. Repeating the same levels wakes
/// nothing, and paused organizations never wake.
pub(in crate::sync) fn wake_for_restored_access<S: StoragePort + ?Sized>(
    tx: &mut S,
    waiting: &[LocalIntentRecord],
    paused_org_ids: &StringSet,
    now_iso: &str,
) -> Result<bool, RepoError> {
    let mut woken = false;
    for intent in waiting {
        if may_move_folder(tx, intent, paused_org_ids)? {
            woken |= wake(tx, intent, now_iso)?;
        }
    }
    Ok(woken)
}
