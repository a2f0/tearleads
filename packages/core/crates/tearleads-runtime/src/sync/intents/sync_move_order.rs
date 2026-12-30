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
use tearleads_client::repos::move_leavers::{
    Leaver, Leaving, folder_and_above, folders_with_leavers, moved_item,
};
use tearleads_client::repos::typed_places::has_held_place;
use tearleads_client::repos::waiting_moves::move_waits_for_target;
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_engine::editing::{CONTAINER_METADATA_APP_KIND, is_cancelled};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::coordinator::SyncEngine;
use tearleads_proto::engine::v1::PendingLeaver;

use super::{has_unsynced_container_create_intent, takes_no_note_yet, will_be_created};
use crate::queries::commands_pending_writes::PendingWritesCoreResult;
use crate::sync::intents::sync_intent_select::MAX_INTENT_SCAN;
use crate::sync::intents::sync_refused_moves::RefusedBefore;
use crate::sync::sync_runtime::WasmSyncRuntime;

fn list_moves<S: StoragePort + ?Sized>(
    storage: &mut S,
    status: LocalIntentSyncStatus,
) -> Result<Vec<LocalIntentRecord>, SyncError> {
    let lane = LocalIntentLane::ContainerMove;
    Ok(list_local_intents_by_lane_status_bounded(
        storage,
        lane,
        status,
        MAX_INTENT_SCAN,
    )?)
}

/// Adds the moves that wait for the creation of their new folder to the `pending` ones.
fn with_blocked_moves<S: StoragePort + ?Sized>(
    storage: &mut S,
    pending: Vec<LocalIntentRecord>,
) -> Result<Vec<LocalIntentRecord>, SyncError> {
    let mut moves = pending;
    let blocked = list_moves(storage, LocalIntentSyncStatus::Blocked)?;
    // One with a reason was refused.
    moves.extend(blocked.into_iter().filter(|i| i.failure_code.is_none()));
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

/// The moves that a folder is kept back for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct WaitsFor {
    /// The ID of one of them.
    pub(crate) intent_id: String,
    pub(crate) count: u64,
}

/// Moves that take something out of a folder.
struct Before {
    /// The name of the [`QueuedMove`].
    name: String,
    moves: WaitsFor,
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
    leavers: Vec<Before>,
}

/// Whether `start` waits for itself, through others that have not `gone`.
fn is_in_circle(queue: &[QueuedMove], start: &QueuedMove, gone: &StringSet) -> bool {
    let mut seen = StringSet::new();
    let mut open = vec![start];
    while let Some(queued) = open.pop() {
        for other in queue.iter().filter(|other| !gone.contains(&other.name)) {
            let mut needs = queued.needs.iter();
            let mut leavers = queued.leavers.iter();
            let is_before =
                needs.any(|id| *id == other.name) || leavers.any(|b| b.name == other.name);
            if is_before && seen.insert(other.name.clone()) {
                open.push(other);
            }
        }
    }
    seen.contains(&start.name)
}

/// The moves that do not go before the user does something.
fn find_never(queue: &[QueuedMove]) -> StringSet {
    let mut never = StringSet::new();
    while let Some(queued) = queue.iter().find(|queued| {
        let mut needs = queued.needs.iter();
        !never.contains(&queued.name)
            && (queued.waits_for_user || needs.any(|other| never.contains(other)))
    }) {
        let _ = never.insert(queued.name.clone());
    }
    never
}

/// The folders whose move is kept back.
fn keep_back(queue: &[QueuedMove]) -> StringSet {
    let with_leavers = queue.iter().filter(|queued| !queued.leavers.is_empty());
    let mut kept_back: StringSet = with_leavers.map(|queued| queued.name.clone()).collect();
    let mut gone = StringSet::new();
    loop {
        while let Some(queued) = queue.iter().find(|queued| {
            let mut needs = queued.needs.iter();
            let mut leavers = queued.leavers.iter();
            !gone.contains(&queued.name)
                && needs.all(|other| gone.contains(other))
                && leavers.all(|before| gone.contains(&before.name))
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
        if !leavers.any(|before| gone.contains(&before.name)) {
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
        waits,
        waits_for_user: waits_for_user || reasons.user,
        needs: reasons.needs,
        leavers: Vec::new(),
    })
}

/// The folders whose move is kept back, each with what it waits for.
fn find_kept_back<S: StoragePort + ?Sized>(
    engine: &SyncEngine,
    storage: &mut S,
    moves: &[LocalIntentRecord],
) -> Result<StringMap<WaitsFor>, SyncError> {
    let with_leavers = folders_with_leavers(storage, &engine.config().app_kind)?;
    if with_leavers.is_empty() {
        return Ok(StringMap::new());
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
    for leaving in with_leavers {
        let Leaving {
            folder: left,
            intent_id,
            count,
            ..
        } = leaving;
        let name = match leaving.leaver {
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
            let moves = WaitsFor { intent_id, count };
            queued.leavers.push(Before { name, moves });
        }
    }
    let never = find_never(&queue);
    for queued in &mut queue {
        queued
            .leavers
            .retain(|before| !never.contains(&before.name));
    }
    let kept_back = keep_back(&queue);
    let mut waiting = StringMap::new();
    for queued in queue.iter().filter(|q| kept_back.contains(&q.name)) {
        let mut leavers = queued.leavers.iter();
        if let Some(first) = leavers.next() {
            let mut all = first.moves.clone();
            all.count += leavers.map(|before| before.moves.count).sum::<u64>();
            let _ = waiting.insert(queued.name.clone(), all);
        }
    }
    Ok(waiting)
}

/// Adds what each folder that is kept back waits for, unless a refusal says more.
pub(crate) fn name_leavers<S: StoragePort + ?Sized>(
    engine: &SyncEngine,
    storage: &mut S,
    writes: &mut PendingWritesCoreResult,
) -> Result<(), SyncError> {
    let is_folder_move = |intent: &&LocalIntentRecord| {
        intent.lane == LocalIntentLane::ContainerMove && intent.failure_code.is_none()
    };
    if !writes.local_intents.iter().any(|i| is_folder_move(&i)) {
        return Ok(());
    }
    let pending = list_moves(storage, LocalIntentSyncStatus::Pending)?;
    let moves = with_blocked_moves(storage, pending)?;
    let kept_back = find_kept_back(engine, storage, &moves)?;
    for intent in writes.local_intents.iter().filter(is_folder_move) {
        let Some(waits_for) = kept_back.get(&intent.subject_id) else {
            continue;
        };
        if let Some(item) = moved_item(storage, &waits_for.intent_id)? {
            let leaver = PendingLeaver {
                name: item.name,
                is_folder: item.is_folder,
                others: waits_for.count.saturating_sub(1),
            };
            let _ = writes.intent_leavers.insert(intent.id.clone(), leaver);
        }
    }
    Ok(())
}

pub(crate) fn select_move_intent<S: StoragePort + ?Sized>(
    runtime: &WasmSyncRuntime,
    storage: &mut S,
    later: &mut RefusedBefore,
) -> Result<Option<LocalIntentRecord>, SyncError> {
    let pending = list_moves(storage, LocalIntentSyncStatus::Pending)?;
    if pending.is_empty() {
        return Ok(None);
    }
    let moves = with_blocked_moves(storage, pending)?;
    let kept_back = find_kept_back(&runtime.engine, storage, &moves)?;
    for intent in moves {
        if kept_back.contains_key(&intent.subject_id)
            || has_to_wait(&runtime.engine, storage, &intent)?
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

#[cfg(test)]
#[path = "tests_move_order.rs"]
mod tests;
