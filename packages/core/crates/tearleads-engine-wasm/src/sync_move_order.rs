//! Which folder move goes out next.
//!
//! Somebody can take a folder out of another one and then have that one moved to where more
//! people read. Sent the other way round, these people would get both. So a folder is kept
//! back while the server still has a folder in it that this device has moved out of it.
//! This says nothing about notes: they are moved after all folders.
//!
//! This follows from what is stored, and from neither the order in which the moves were made
//! nor what failed before. A failure lets other moves go first, an older move can wait for a
//! later one, and a restart forgets what failed.
//!
//! Two things keep nothing back:
//! - A move that only the user can end, because it was refused for good or waits for one that
//!   was. It could keep the folder back for good. One that is tried again after a pause does
//!   keep it back.
//! - Moves that wait for each other in a circle, such as those of two folders that exchange
//!   what is in them and are then both moved. The first that can go out opens the circle, and
//!   is the same one after a failure.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::{
    LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
    list_local_intents_by_lane_status_bounded,
};
use tearleads_client::repos::typed_places::has_held_place;
use tearleads_client::repos::waiting_moves::{
    folder_and_above, folders_with_leavers, move_waits_for_target,
};
use tearleads_core::canonical::StringSet;
use tearleads_engine::editing::{CONTAINER_METADATA_APP_KIND, is_cancelled};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::coordinator::SyncEngine;

use super::{has_unsynced_container_create_intent, will_be_created};
use crate::sync_intent_select::MAX_INTENT_SCAN;
use crate::sync_refused_moves::RefusedBefore;
use crate::sync_runtime::WasmSyncRuntime;

/// The moves that can go out, and those that wait for the creation of their new folder, in
/// the order in which they were made.
fn list_moves<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<LocalIntentRecord>, SyncError> {
    let mut list = |status| {
        let lane = LocalIntentLane::ContainerMove;
        list_local_intents_by_lane_status_bounded(storage, lane, status, MAX_INTENT_SCAN)
    };
    let mut moves = list(LocalIntentSyncStatus::Pending)?;
    if !moves.is_empty() {
        let blocked = list(LocalIntentSyncStatus::Blocked)?;
        // One with a reason was refused.
        moves.extend(blocked.into_iter().filter(|i| i.failure_code.is_none()));
        moves.sort_by(|a, b| (&a.created_at, &a.id).cmp(&(&b.created_at, &b.id)));
    }
    Ok(moves)
}

fn has_to_wait<S: StoragePort + ?Sized>(
    engine: &SyncEngine,
    storage: &mut S,
    intent: &LocalIntentRecord,
) -> Result<bool, SyncError> {
    if matches!(intent.sync_status, LocalIntentSyncStatus::Blocked)
        || engine.is_container_org_blocked(storage, &intent.subject_id)?
        || get_container(storage, &intent.subject_id)?
            .is_some_and(|ctr| ctr.server_created_at.is_none())
        || get_container(storage, &intent.target_container_id)?
            .is_some_and(|dst| engine.is_organization_sync_blocked(&dst.organization_id))
        || has_unsynced_container_create_intent(storage, &intent.subject_id)?
    {
        return Ok(true);
    }
    Ok(!is_cancelled(intent)
        && (has_held_place(storage, CONTAINER_METADATA_APP_KIND, &intent.subject_id, "")?
            || move_waits_for_target(storage, &intent.subject_id, &intent.target_container_id)?
            || get_container(storage, &intent.target_container_id)?
                .is_some_and(|dst| dst.server_created_at.is_none())))
}

/// A move, as far as the order needs it. The others are named by the folder that they move.
struct QueuedMove<'a> {
    folder: &'a str,
    /// It cannot go out now.
    waits: bool,
    /// Something that it waits for ends only when the user does something.
    waits_for_user: bool,
    /// The moves that its new place waits for.
    needs: Vec<String>,
    /// The moves that take something out of its folder.
    leavers: Vec<&'a str>,
}

/// Whether `start` waits for itself, through others that have not `gone`.
fn is_in_circle(queue: &[QueuedMove<'_>], start: &QueuedMove<'_>, gone: &StringSet) -> bool {
    let mut seen = StringSet::new();
    let mut open = vec![start];
    while let Some(queued) = open.pop() {
        for other in queue.iter().filter(|other| !gone.contains(other.folder)) {
            let mut needs = queued.needs.iter();
            let is_before =
                needs.any(|id| id == other.folder) || queued.leavers.contains(&other.folder);
            if is_before && seen.insert(other.folder.to_owned()) {
                open.push(other);
            }
        }
    }
    seen.contains(start.folder)
}

/// The folders whose move is kept back.
fn keep_back(queue: &[QueuedMove<'_>]) -> StringSet {
    let mut never = StringSet::new();
    while let Some(queued) = queue.iter().find(|queued| {
        let mut needs = queued.needs.iter();
        !never.contains(queued.folder)
            && (queued.waits_for_user || needs.any(|other| never.contains(other)))
    }) {
        let _ = never.insert(queued.folder.to_owned());
    }
    let mut kept_back = StringSet::new();
    for queued in queue {
        if queued.leavers.iter().any(|other| !never.contains(other)) {
            let _ = kept_back.insert(queued.folder.to_owned());
        }
    }

    // Nothing waits for what never goes.
    let mut gone = never.clone();
    loop {
        while let Some(queued) = queue.iter().find(|queued| {
            let mut needs = queued.needs.iter();
            let mut leavers = queued.leavers.iter();
            !gone.contains(queued.folder)
                && needs.all(|other| gone.contains(other))
                && leavers.all(|other| gone.contains(other))
        }) {
            let _ = gone.insert(queued.folder.to_owned());
        }
        // The rest waits in a circle, or for one. Only what is in it can open it.
        let mut rest = queue.iter().filter(|queued| !gone.contains(queued.folder));
        let Some(first) = rest.find(|queued| !queued.waits && is_in_circle(queue, queued, &gone))
        else {
            return kept_back;
        };
        let mut leavers = first.leavers.iter();
        if !leavers.any(|other| gone.contains(other) && !never.contains(other)) {
            let _ = kept_back.remove(first.folder);
        }
        let _ = gone.insert(first.folder.to_owned());
    }
}

fn has_unsettled_move<S: StoragePort + ?Sized>(
    storage: &mut S,
    folder: &str,
) -> Result<bool, SyncError> {
    let intent = get_local_intent(storage, LocalIntentLane::ContainerMove, folder)?;
    Ok(intent.is_some_and(|i| !matches!(i.sync_status, LocalIntentSyncStatus::Synced)))
}

fn find_kept_back<S: StoragePort + ?Sized>(
    runtime: &WasmSyncRuntime,
    storage: &mut S,
    moves: &[LocalIntentRecord],
) -> Result<StringSet, SyncError> {
    if moves.len() < 2 {
        return Ok(StringSet::new());
    }
    let with_leavers = folders_with_leavers(storage)?;
    if with_leavers.is_empty() {
        return Ok(StringSet::new());
    }
    let folders: StringSet = moves.iter().map(|m| m.subject_id.clone()).collect();
    let mut queue = Vec::with_capacity(moves.len());
    for intent in moves {
        let folder = intent.subject_id.as_str();
        let waits = has_to_wait(&runtime.engine, storage, intent)?;
        let mut needs = Vec::new();
        let mut waits_for_creation = false;
        let mut waits_for_user = false;
        if waits {
            for id in &folder_and_above(storage, &intent.target_container_id)? {
                match will_be_created(storage, id)? {
                    Some(true) => waits_for_creation = true,
                    Some(false) => waits_for_user = true,
                    None => {}
                }
                if id != folder && folders.contains(id) {
                    needs.push(id.clone());
                } else if id != folder && has_unsettled_move(storage, id)? {
                    waits_for_user = true;
                }
            }
            // Nothing in its new place explains it, such as a bill that is to be paid.
            waits_for_user = waits_for_user || !waits_for_creation && needs.is_empty();
        }
        let mut leavers = Vec::new();
        // What is taken back goes to where it was.
        if !is_cancelled(intent) {
            let pairs = with_leavers.iter().filter(|(left, _)| left == folder);
            let ids = pairs.map(|(_, leaver)| leaver.as_str());
            leavers.extend(ids.filter(|leaver| folders.contains(leaver)));
        }
        queue.push(QueuedMove {
            folder,
            waits,
            waits_for_user,
            needs,
            leavers,
        });
    }
    Ok(keep_back(&queue))
}

pub(crate) fn select_move_intent<S: StoragePort + ?Sized>(
    runtime: &WasmSyncRuntime,
    storage: &mut S,
    later: &mut RefusedBefore,
) -> Result<Option<LocalIntentRecord>, SyncError> {
    let moves = list_moves(storage)?;
    let kept_back = find_kept_back(runtime, storage, &moves)?;
    for intent in moves {
        if kept_back.contains(&intent.subject_id) || has_to_wait(&runtime.engine, storage, &intent)?
        {
            continue;
        }
        let next = runtime.unless_refused_before(intent, later);
        if next.is_some() {
            return Ok(next);
        }
    }
    Ok(None)
}
