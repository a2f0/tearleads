//! Refused folder moves: which of them run again, and which are out of date.
//!
//! A move the server refused is parked as `denied`. A wake moves it to
//! `pending` under the explicit [`WOKEN_REFUSED_MOVE_HOLD_KIND`] hold while
//! keeping its refusal code visible in the write queue, cleanly distinguishing
//! woken moves from fresh moves, moves put aside with backoff, and cancelled
//! moves.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::container_access::normalize_effective_access_level;
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::intent_ops::{
    AbandonContainerMoveInput, RecordIntentErrorCas, abandon_container_move_intent_cas,
    delete_local_intent_cas, record_local_intent_error_cas,
};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
    WOKEN_REFUSED_MOVE_HOLD_KIND, list_local_intents_by_lane_status_bounded,
};

use super::SyncError;
use super::containers_wire::ContainerSummaryWire;
use super::mutations::{CODE_CONTAINER_CARRIED_REKEY_LIMIT_REACHED, CODE_CONTAINER_PATH_TOO_DEEP};
use crate::editing::cancelled_moves::is_cancelled;

const MAX_LISTED_MOVES: usize = 4_096;

/// Closed wake/parking state of a queued `container.move` intent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum RefusedMoveState {
    Fresh,
    ParkedDenied,
    WokenForRetry,
    Cancelled,
}

/// Typed events transitioning [`RefusedMoveState`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum RefusedMoveEvent {
    Wake,
    ParkDenied,
}

/// Classifies a `container.move` intent into its closed [`RefusedMoveState`].
pub(super) fn classify_refused_move(intent: &LocalIntentRecord) -> RefusedMoveState {
    if is_cancelled(intent) {
        RefusedMoveState::Cancelled
    } else if intent.sync_status == LocalIntentSyncStatus::Pending
        && matches!(
            &intent.hold,
            LocalIntentHold::Held { kind, .. } if kind == WOKEN_REFUSED_MOVE_HOLD_KIND
        )
    {
        RefusedMoveState::WokenForRetry
    } else if intent.sync_status == LocalIntentSyncStatus::Denied {
        RefusedMoveState::ParkedDenied
    } else {
        RefusedMoveState::Fresh
    }
}

/// Pure transition function for [`RefusedMoveState`].
pub(super) const fn transition_refused_move(
    state: RefusedMoveState,
    event: RefusedMoveEvent,
) -> Option<RefusedMoveState> {
    match (state, event) {
        (RefusedMoveState::ParkedDenied, RefusedMoveEvent::Wake) => {
            Some(RefusedMoveState::WokenForRetry)
        }
        (
            RefusedMoveState::Fresh
            | RefusedMoveState::ParkedDenied
            | RefusedMoveState::WokenForRetry,
            RefusedMoveEvent::ParkDenied,
        ) => Some(RefusedMoveState::ParkedDenied),
        _ => None,
    }
}

/// Outcome of abandoning a woken move proven superseded by a verified parent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum MovedSinceSettlement {
    /// Local tree reparented under the verified server parent.
    Reparented,
    /// Superseded intent dropped, but the verified parent is not held locally yet.
    CrawlNeeded,
}

/// Returns the refusal code when `err` is a structural bound refusal for a
/// folder move (depth limit, carried rekey limit, or cycle).
pub(super) fn structural_move_refusal_code(err: &SyncError) -> Option<&str> {
    match err {
        SyncError::ContainerPathTooDeep => Some(CODE_CONTAINER_PATH_TOO_DEEP),
        SyncError::ContainerCarriedRekeyLimit => Some(CODE_CONTAINER_CARRIED_REKEY_LIMIT_REACHED),
        SyncError::HttpStatus {
            status: 409,
            code: Some(code),
            ..
        } if matches!(
            code.as_str(),
            CODE_CONTAINER_PATH_TOO_DEEP
                | CODE_CONTAINER_CARRIED_REKEY_LIMIT_REACHED
                | "container_cycle"
        ) =>
        {
            Some(code.as_str())
        }
        _ => None,
    }
}

/// Maps a wire structural refusal code to `(refusal_code, human_reason)`.
pub(super) fn structural_move_refusal_message(code: &str) -> (&'static str, &'static str) {
    match code {
        CODE_CONTAINER_PATH_TOO_DEEP => (
            "path_too_deep",
            "the destination exceeds maximum folder nesting depth",
        ),
        "container_cycle" => (
            "container_cycle",
            "moving this folder would create a hierarchy cycle",
        ),
        _ => (
            "carried_rekey_limit_reached",
            "moving this folder exceeds the maximum descendant rekey limit",
        ),
    }
}

/// Whether `intent` is explicitly in [`RefusedMoveState::WokenForRetry`].
pub(super) fn is_woken(intent: &LocalIntentRecord) -> bool {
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

pub(super) fn set_status<S: StoragePort + ?Sized>(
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
    let mut woken = false;
    for intent in list_moves(storage, LocalIntentSyncStatus::Denied)? {
        if only.is_none_or(|id| id == intent.subject_id) {
            woken |= wake(storage, &intent, now_iso)?;
        }
    }
    Ok(woken)
}

/// Parks a move that cannot be sent as things stand, where a wake can find it.
/// A woken move preserves the refusal reason it already carried; a fresh move
/// records `(failure_code, reason)`. Clears any woken hold marker.
pub(super) fn park_unsendable<S: StoragePort + ?Sized>(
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

/// Parked refused moves that a listing may wake for a verified server check.
pub(super) fn list_parked_refused_folder_moves<S: StoragePort + ?Sized>(
    tx: &mut S,
) -> Result<Vec<LocalIntentRecord>, RepoError> {
    Ok(list_moves(tx, LocalIntentSyncStatus::Denied)?
        .into_iter()
        .filter(|intent| classify_refused_move(intent) == RefusedMoveState::ParkedDenied)
        .collect())
}

fn cancel<S: StoragePort + ?Sized>(
    tx: &mut S,
    intent: &LocalIntentRecord,
) -> Result<(), RepoError> {
    let _ = delete_local_intent_cas(
        tx,
        intent.lane,
        &intent.subject_id,
        &intent.id,
        &intent.updated_at,
    )?;
    Ok(())
}

/// Whether the folder has left the parent it was moved from, other than for the
/// destination itself: somebody has moved it since.
pub(super) fn is_moved_since(intent: &LocalIntentRecord, server_parent_id: Option<&str>) -> bool {
    intent.source_container_id.as_deref() != server_parent_id
        && server_parent_id != Some(intent.target_container_id.as_str())
}

/// Wakes a parked refused move when an unsigned parent-lane listing reports the
/// folder under another parent than it was moved from. Never deletes the move
/// on an unsigned listing: the woken replay verifies the signed projection
/// before cancelling or adopting.
pub(super) fn wake_if_listed_elsewhere<S: StoragePort + ?Sized>(
    tx: &mut S,
    parked: &[LocalIntentRecord],
    listed: &ContainerSummaryWire,
    now_iso: &str,
) -> Result<bool, RepoError> {
    match parked.iter().find(|i| i.subject_id == listed.id) {
        Some(intent) if intent.source_container_id != listed.parent_id => wake(tx, intent, now_iso),
        _ => Ok(false),
    }
}

/// Drops a woken move that the folder's verified state shows to be out of date,
/// and puts the folder back under the parent it has there (or requests a crawl
/// if that verified parent is not held locally yet).
pub(super) fn cancel_as_moved_since<S: StoragePort + ?Sized>(
    storage: &mut S,
    intent: &LocalIntentRecord,
    server_parent_id: Option<&str>,
    now_iso: &str,
) -> Result<MovedSinceSettlement, RepoError> {
    let Some(previous_parent_id) = server_parent_id else {
        cancel(storage, intent)?;
        return Ok(MovedSinceSettlement::CrawlNeeded);
    };
    match abandon_container_move_intent_cas(
        storage,
        &AbandonContainerMoveInput {
            container_id: &intent.subject_id,
            expected_id: Some(&intent.id),
            expected_updated_at: Some(&intent.updated_at),
            previous_parent_id,
            notice: None,
            now_iso,
        },
    ) {
        // That verified parent is not held here yet, so drop the older move
        // and let a fresh crawl place the folder.
        Err(RepoError::InvalidInput(_)) => {
            cancel(storage, intent)?;
            Ok(MovedSinceSettlement::CrawlNeeded)
        }
        Ok(_) => Ok(MovedSinceSettlement::Reparented),
        Err(other) => Err(other),
    }
}

/// Whether this device's levels allow the move, as the app asks for it:
/// `admin` on the folder and write access on its destination.
fn may_move_folder<S: StoragePort + ?Sized>(
    tx: &mut S,
    intent: &LocalIntentRecord,
) -> Result<bool, RepoError> {
    let mut level = |id: &str| -> Result<Option<&'static str>, RepoError> {
        Ok(get_container(tx, id)?
            .map(|c| normalize_effective_access_level(&c.effective_access_level)))
    };
    Ok(level(&intent.subject_id)? == Some("admin")
        && matches!(level(&intent.target_container_id)?, Some("write" | "admin")))
}

/// The parked moves that this device's levels do not allow at present.
pub(super) fn list_moves_without_access<S: StoragePort + ?Sized>(
    tx: &mut S,
) -> Result<Vec<LocalIntentRecord>, RepoError> {
    let mut waiting = Vec::new();
    for intent in list_parked_refused_folder_moves(tx)? {
        if !may_move_folder(tx, &intent)? {
            waiting.push(intent);
        }
    }
    Ok(waiting)
}

/// Queues each of `waiting` once more if the applied listing, restoration, or
/// membership sweep has given the access back. Repeating the same levels wakes
/// nothing.
pub(super) fn wake_for_restored_access<S: StoragePort + ?Sized>(
    tx: &mut S,
    waiting: &[LocalIntentRecord],
    now_iso: &str,
) -> Result<bool, RepoError> {
    let mut woken = false;
    for intent in waiting {
        if may_move_folder(tx, intent)? {
            woken |= wake(tx, intent, now_iso)?;
        }
    }
    Ok(woken)
}
