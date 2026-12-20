//! Refused folder moves: which of them run again, and which are out of date.
//!
//! A move the server refused is parked as `denied`. A wake makes it `pending`
//! once more and leaves its refusal code in place, which is what tells a woken
//! move from one the user has just made.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::container_access::normalize_effective_access_level;
use tearleads_client::repos::containers::{TombstoneReason, get_container};
use tearleads_client::repos::intent_ops::{
    AbandonContainerMoveInput, RecordIntentErrorCas, abandon_container_move_intent_cas,
    delete_local_intent_cas, record_local_intent_error_cas,
};
use tearleads_client::repos::intents::{
    LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
    list_local_intents_by_lane_status_bounded,
};

use super::SyncError;
use super::containers_wire::{ContainerSummaryWire, ContainerTombstoneWire};
use super::mutations::{CODE_CONTAINER_CARRIED_REKEY_LIMIT_REACHED, CODE_CONTAINER_PATH_TOO_DEEP};
use crate::editing::cancelled_moves::is_cancelled;

const MAX_LISTED_MOVES: usize = 4_096;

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

/// Whether `intent` was refused before and has been queued once more.
pub(super) fn is_woken(intent: &LocalIntentRecord) -> bool {
    !is_cancelled(intent)
        && intent.sync_status == LocalIntentSyncStatus::Pending
        && intent.failure_code.is_some()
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
            hold: None,
            now_iso,
        },
    )
}

/// Queues one parked move once more, still showing why it was refused.
fn wake<S: StoragePort + ?Sized>(
    storage: &mut S,
    intent: &LocalIntentRecord,
    now_iso: &str,
) -> Result<bool, RepoError> {
    set_status(
        storage,
        intent,
        LocalIntentSyncStatus::Pending,
        intent
            .failure_code
            .as_deref()
            .unwrap_or("move_access_denied"),
        intent.last_error.as_deref().unwrap_or_default(),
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
        if !is_cancelled(&intent) && only.is_none_or(|id| id == intent.subject_id) {
            woken |= wake(storage, &intent, now_iso)?;
        }
    }
    Ok(woken)
}

/// Parks a move that cannot be sent as things stand, where a wake can find it.
/// A move refused before keeps the reason it was refused for.
pub(super) fn park_unsendable<S: StoragePort + ?Sized>(
    storage: &mut S,
    intent: &LocalIntentRecord,
    failure_code: &str,
    reason: &str,
    now_iso: &str,
) -> Result<bool, RepoError> {
    set_status(
        storage,
        intent,
        LocalIntentSyncStatus::Denied,
        intent.failure_code.as_deref().unwrap_or(failure_code),
        intent.last_error.as_deref().unwrap_or(reason),
        now_iso,
    )
}

/// The refused moves a listing can prove out of date: parked ones, and woken
/// ones that have not been sent yet.
pub(super) fn list_refused_folder_moves<S: StoragePort + ?Sized>(
    tx: &mut S,
) -> Result<Vec<LocalIntentRecord>, RepoError> {
    let mut refused: Vec<LocalIntentRecord> = list_moves(tx, LocalIntentSyncStatus::Denied)?
        .into_iter()
        .filter(|intent| !is_cancelled(intent))
        .collect();
    refused.extend(
        list_moves(tx, LocalIntentSyncStatus::Pending)?
            .into_iter()
            .filter(is_woken),
    );
    Ok(refused)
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

/// Drops the refused move of a folder that a listing shows elsewhere than it was
/// moved from, so the newest move wins and the older one is never sent. The
/// listing itself puts the folder under its parent.
pub(super) fn cancel_if_listed_elsewhere<S: StoragePort + ?Sized>(
    tx: &mut S,
    refused: &[LocalIntentRecord],
    listed: &ContainerSummaryWire,
) -> Result<(), RepoError> {
    match refused.iter().find(|i| i.subject_id == listed.id) {
        Some(intent) if intent.source_container_id != listed.parent_id => cancel(tx, intent),
        _ => Ok(()),
    }
}

/// Drops a woken move that the folder's verified state shows to be out of date,
/// and puts the folder back under the parent it has there.
pub(super) fn cancel_as_moved_since<S: StoragePort + ?Sized>(
    storage: &mut S,
    intent: &LocalIntentRecord,
    server_parent_id: Option<&str>,
    now_iso: &str,
) -> Result<(), RepoError> {
    let Some(previous_parent_id) = server_parent_id else {
        return cancel(storage, intent);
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
        // That parent is not held here, so a listing has to place the folder.
        Err(RepoError::InvalidInput(_)) => cancel(storage, intent),
        other => other.map(drop),
    }
}

/// Drops the moves of folders that have been deleted since. A move whose
/// destination was deleted stays, with its reason.
pub(super) fn cancel_if_deleted_since<S: StoragePort + ?Sized>(
    tx: &mut S,
    tombstones: &[ContainerTombstoneWire],
) -> Result<(), RepoError> {
    let mut queued = list_moves(tx, LocalIntentSyncStatus::Denied)?;
    queued.extend(list_moves(tx, LocalIntentSyncStatus::Pending)?);
    for intent in queued {
        if tombstones
            .iter()
            .any(|t| t.container_id == intent.subject_id && t.reason == TombstoneReason::Deleted)
        {
            cancel(tx, &intent)?;
        }
    }
    Ok(())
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
    for intent in list_moves(tx, LocalIntentSyncStatus::Denied)? {
        if !is_cancelled(&intent) && !may_move_folder(tx, &intent)? {
            waiting.push(intent);
        }
    }
    Ok(waiting)
}

/// Queues each of `waiting` once more if the applied listing or restoration has
/// given the access back. A listing that repeats the same levels wakes nothing.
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
