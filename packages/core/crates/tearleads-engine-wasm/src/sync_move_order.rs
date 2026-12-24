//! Which folder move goes out next.
//!
//! Somebody can take a folder out of another one and then have that one moved to where more
//! people read. Sent the other way round, these people would get both. The order in which
//! the moves were made prevents it, but a change that failed lets others go first. So a
//! folder is kept back while something that has to leave it is stuck: its own move failed,
//! or it waits for another change that did, directly or through others.
//!
//! That is worked out from all moves before one is chosen. Where they are in the queue says
//! nothing about it: an older move can wait for a later one, and go once that went.
//!
//! What waits for another reason keeps nothing back. Two folders that exchange what is in
//! them, and are then both moved, would wait for each other for good. A move that failed is
//! never kept back itself, so that there is always one to try.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::intents::{
    LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
    list_local_intents_by_lane_status_bounded,
};
use tearleads_client::repos::typed_places::has_held_place;
use tearleads_client::repos::waiting_moves::{
    folder_and_above, folder_and_above_on_server, move_waits_for_target,
};
use tearleads_core::canonical::StringSet;
use tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::coordinator::SyncEngine;

use super::has_unsynced_container_create_intent;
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
    Ok(!tearleads_engine::editing::is_cancelled(intent)
        && (has_held_place(storage, CONTAINER_METADATA_APP_KIND, &intent.subject_id, "")?
            || move_waits_for_target(storage, &intent.subject_id, &intent.target_container_id)?
            || get_container(storage, &intent.target_container_id)?
                .is_some_and(|dst| dst.server_created_at.is_none())))
}

/// Folders whose creation or move is stuck.
struct StuckFolders {
    ids: StringSet,
    /// What the server may still have the moved ones among them in.
    left: StringSet,
}

impl StuckFolders {
    fn add_moved<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        folder: &str,
    ) -> Result<(), SyncError> {
        self.left
            .extend(folder_and_above_on_server(storage, folder)?);
        let _ = self.ids.insert(folder.to_owned());
        Ok(())
    }

    /// Whether a move of `folder` that needs `above` to be settled is stuck as well.
    fn hold(&self, folder: &str, above: &StringSet) -> bool {
        self.left.contains(folder) || above.iter().any(|id| self.ids.contains(id))
    }
}

/// The folders among `moves` that are kept back.
fn find_kept_back<S: StoragePort + ?Sized>(
    runtime: &WasmSyncRuntime,
    storage: &mut S,
    moves: &[LocalIntentRecord],
    later: &RefusedBefore,
) -> Result<StringSet, SyncError> {
    let mut kept_back = StringSet::new();
    let failed = |intent: &LocalIntentRecord| runtime.is_tried_again(intent, later.now_ms);
    if later.failed_subjects.is_empty() && !moves.iter().any(failed) {
        return Ok(kept_back);
    }
    let mut stuck = StuckFolders {
        ids: later.failed_subjects.clone(),
        left: StringSet::new(),
    };
    let mut others = Vec::new();
    for intent in moves {
        let folder = intent.subject_id.as_str();
        if has_to_wait(&runtime.engine, storage, intent)? {
            let above = folder_and_above(storage, &intent.target_container_id)?;
            others.push((folder, above));
        } else if failed(intent) {
            stuck.add_moved(storage, folder)?;
        } else {
            others.push((folder, StringSet::new()));
        }
    }
    while let Some(at) = {
        let mut rest = others.iter();
        rest.position(|(folder, above)| stuck.hold(folder, above))
    } {
        let (folder, _) = others.swap_remove(at);
        stuck.add_moved(storage, folder)?;
        let _ = kept_back.insert(folder.to_owned());
    }
    Ok(kept_back)
}

pub(crate) fn select_move_intent<S: StoragePort + ?Sized>(
    runtime: &WasmSyncRuntime,
    storage: &mut S,
    later: &mut RefusedBefore,
) -> Result<Option<LocalIntentRecord>, SyncError> {
    let moves = list_moves(storage)?;
    let kept_back = find_kept_back(runtime, storage, &moves, later)?;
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
