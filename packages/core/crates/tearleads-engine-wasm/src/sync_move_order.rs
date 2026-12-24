//! Which folder move goes out next.
//!
//! Somebody can take a folder or a note out of a folder and then have that one moved to where
//! more people read. Sent the other way round, these people would get both. So a folder is
//! kept back while the server still has something in it that this device has moved out of it.
//! Notes are moved after all folders that can go, and so before one that is kept back.
//!
//! This follows from what is stored, and from neither the order in which the moves were made
//! nor what failed before. A failure lets other moves go first, an older move can wait for a
//! later one, and a restart forgets what failed.
//!
//! Two things keep nothing back:
//! - A move that is not tried again until the user does something, or that waits for one like
//!   that. It could keep the folder back for good. One that the server refused and that is
//!   tried again after a pause does keep it back.
//! - Moves that wait for each other in a circle, such as those of two folders that exchange
//!   what is in them and are then both moved. The first folder that can go out opens the
//!   circle, and is the same one after a failure.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::{
    LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
    list_local_intents_by_lane_status_bounded,
};
use tearleads_client::repos::move_leavers::{Leaver, folder_and_above, folders_with_leavers};
use tearleads_client::repos::typed_places::has_held_place;
use tearleads_client::repos::waiting_moves::move_waits_for_target;
use tearleads_core::canonical::StringSet;
use tearleads_engine::editing::{CONTAINER_METADATA_APP_KIND, is_cancelled};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::coordinator::SyncEngine;

use super::{has_unsynced_container_create_intent, takes_no_note_yet, will_be_created};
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

/// Whether the user has to act first: pay a bill, or confirm the new place.
fn waits_for_user<S: StoragePort + ?Sized>(
    engine: &SyncEngine,
    storage: &mut S,
    intent: &LocalIntentRecord,
) -> Result<bool, SyncError> {
    Ok(
        engine.is_container_org_blocked(storage, &intent.subject_id)?
            || is_org_of_blocked(engine, storage, &intent.target_container_id)?
            || !is_cancelled(intent)
                && has_held_place(storage, CONTAINER_METADATA_APP_KIND, &intent.subject_id, "")?,
    )
}

fn is_org_of_blocked<S: StoragePort + ?Sized>(
    engine: &SyncEngine,
    storage: &mut S,
    folder: &str,
) -> Result<bool, SyncError> {
    let folder = get_container(storage, folder)?;
    Ok(folder.is_some_and(|ctr| engine.is_organization_sync_blocked(&ctr.organization_id)))
}

fn has_to_wait<S: StoragePort + ?Sized>(
    engine: &SyncEngine,
    storage: &mut S,
    intent: &LocalIntentRecord,
) -> Result<bool, SyncError> {
    if matches!(intent.sync_status, LocalIntentSyncStatus::Blocked)
        || waits_for_user(engine, storage, intent)?
        || get_container(storage, &intent.subject_id)?
            .is_some_and(|ctr| ctr.server_created_at.is_none())
        || has_unsynced_container_create_intent(storage, &intent.subject_id)?
    {
        return Ok(true);
    }
    Ok(!is_cancelled(intent)
        && (move_waits_for_target(storage, &intent.subject_id, &intent.target_container_id)?
            || get_container(storage, &intent.target_container_id)?
                .is_some_and(|dst| dst.server_created_at.is_none())))
}

/// A move, as far as the order needs it.
struct QueuedMove {
    /// The folder that it moves, or a name for all notes that go to the same folders.
    name: String,
    /// It cannot go out now.
    waits: bool,
    /// Something that it waits for ends only when the user does something.
    waits_for_user: bool,
    /// The moves that its new place waits for.
    needs: Vec<String>,
    /// The moves that take something out of its folder.
    leavers: Vec<String>,
}

/// Whether `start` waits for itself, through others that have not `gone`.
fn is_in_circle(queue: &[QueuedMove], start: &QueuedMove, gone: &StringSet) -> bool {
    let mut seen = StringSet::new();
    let mut open = vec![start];
    while let Some(queued) = open.pop() {
        for other in queue.iter().filter(|other| !gone.contains(&other.name)) {
            let mut needs = queued.needs.iter();
            let is_before =
                needs.any(|id| *id == other.name) || queued.leavers.contains(&other.name);
            if is_before && seen.insert(other.name.clone()) {
                open.push(other);
            }
        }
    }
    seen.contains(&start.name)
}

/// The folders whose move is kept back.
fn keep_back(queue: &[QueuedMove]) -> StringSet {
    let mut never = StringSet::new();
    while let Some(queued) = queue.iter().find(|queued| {
        let mut needs = queued.needs.iter();
        !never.contains(&queued.name)
            && (queued.waits_for_user || needs.any(|other| never.contains(other)))
    }) {
        let _ = never.insert(queued.name.clone());
    }
    let mut kept_back = StringSet::new();
    for queued in queue {
        if queued.leavers.iter().any(|other| !never.contains(other)) {
            let _ = kept_back.insert(queued.name.clone());
        }
    }

    // Nothing waits for what never goes.
    let mut gone = never.clone();
    loop {
        while let Some(queued) = queue.iter().find(|queued| {
            let mut needs = queued.needs.iter();
            let mut leavers = queued.leavers.iter();
            !gone.contains(&queued.name)
                && needs.all(|other| gone.contains(other))
                && leavers.all(|other| gone.contains(other))
        }) {
            let _ = gone.insert(queued.name.clone());
        }
        // The rest waits in a circle, or for one. Only what is in it can open it.
        let mut rest = queue.iter().filter(|queued| !gone.contains(&queued.name));
        let Some(first) = rest.find(|queued| !queued.waits && is_in_circle(queue, queued, &gone))
        else {
            return kept_back;
        };
        let mut leavers = first.leavers.iter();
        if !leavers.any(|other| gone.contains(other) && !never.contains(other)) {
            let _ = kept_back.remove(&first.name);
        }
        let _ = gone.insert(first.name.clone());
    }
}

fn has_unsettled_move<S: StoragePort + ?Sized>(
    storage: &mut S,
    folder: &str,
) -> Result<bool, SyncError> {
    let intent = get_local_intent(storage, LocalIntentLane::ContainerMove, folder)?;
    Ok(intent.is_some_and(|i| !matches!(i.sync_status, LocalIntentSyncStatus::Synced)))
}

/// What the new places wait for.
#[derive(Default)]
struct Reasons {
    needs: Vec<String>,
    creation: bool,
    user: bool,
}

fn find_reasons<S: StoragePort + ?Sized>(
    storage: &mut S,
    targets: &[String],
    moved: Option<&str>,
    folders: &StringSet,
) -> Result<Reasons, SyncError> {
    let mut reasons = Reasons::default();
    for target in targets {
        for id in &folder_and_above(storage, target)? {
            match will_be_created(storage, id)? {
                Some(true) => reasons.creation = true,
                Some(false) => reasons.user = true,
                None => {}
            }
            if moved == Some(id.as_str()) {
                continue;
            }
            if folders.contains(id) {
                reasons.needs.push(id.clone());
            } else if has_unsettled_move(storage, id)? {
                reasons.user = true;
            }
        }
    }
    // Nothing explains it, so that nothing is known to end it.
    reasons.user = reasons.user || !reasons.creation && reasons.needs.is_empty();
    Ok(reasons)
}

/// The notes that are all to be in `targets`.
fn queue_notes<S: StoragePort + ?Sized>(
    engine: &SyncEngine,
    storage: &mut S,
    name: String,
    targets: &[String],
    folders: &StringSet,
) -> Result<QueuedMove, SyncError> {
    let mut waits = false;
    let mut waits_for_user = false;
    for target in targets {
        waits_for_user = waits_for_user || is_org_of_blocked(engine, storage, target)?;
        waits = waits || takes_no_note_yet(storage, target)?;
    }
    let reasons = if waits {
        find_reasons(storage, targets, None, folders)?
    } else {
        Reasons::default()
    };
    Ok(QueuedMove {
        name,
        waits: waits || waits_for_user,
        waits_for_user: waits_for_user || reasons.user,
        needs: reasons.needs,
        leavers: Vec::new(),
    })
}

fn find_kept_back<S: StoragePort + ?Sized>(
    engine: &SyncEngine,
    storage: &mut S,
    moves: &[LocalIntentRecord],
) -> Result<StringSet, SyncError> {
    if moves.is_empty() {
        return Ok(StringSet::new());
    }
    let with_leavers = folders_with_leavers(storage, &engine.config().app_kind)?;
    if with_leavers.is_empty() {
        return Ok(StringSet::new());
    }
    let folders: StringSet = moves.iter().map(|m| m.subject_id.clone()).collect();
    let mut queue: Vec<QueuedMove> = Vec::with_capacity(moves.len());
    for intent in moves {
        let waits = has_to_wait(engine, storage, intent)?;
        let mut reasons = Reasons::default();
        if waits {
            let targets = std::slice::from_ref(&intent.target_container_id);
            reasons = find_reasons(storage, targets, Some(&intent.subject_id), &folders)?;
        }
        queue.push(QueuedMove {
            name: intent.subject_id.clone(),
            waits,
            waits_for_user: reasons.user || waits_for_user(engine, storage, intent)?,
            needs: reasons.needs,
            leavers: Vec::new(),
        });
    }
    for (left, leaver) in with_leavers {
        let name = match leaver {
            Leaver::Folder(id) if folders.contains(&id) => id,
            // It was refused for good.
            Leaver::Folder(_) => continue,
            Leaver::Notes(targets) => {
                let name = ["notes for ", &targets.join(" ")].concat();
                if !queue.iter().any(|queued| queued.name == name) {
                    let notes = queue_notes(engine, storage, name.clone(), &targets, &folders)?;
                    queue.push(notes);
                }
                name
            }
        };
        // What is taken back goes to where it was.
        let is_taken_back = moves
            .iter()
            .any(|m| m.subject_id == left && is_cancelled(m));
        if let Some(queued) = queue.iter_mut().find(|queued| queued.name == left)
            && !is_taken_back
        {
            queued.leavers.push(name);
        }
    }
    Ok(keep_back(&queue))
}

pub(crate) fn select_move_intent<S: StoragePort + ?Sized>(
    runtime: &WasmSyncRuntime,
    storage: &mut S,
    later: &mut RefusedBefore,
) -> Result<Option<LocalIntentRecord>, SyncError> {
    let moves = list_moves(storage)?;
    let kept_back = find_kept_back(&runtime.engine, storage, &moves)?;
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
