//! The moves and links that wait in a backup to be sent.
//!
//! This device signs what it sends, and anyone can have changed a file. A move or a link
//! gives a folder or note that the server already has to the people of another folder. So
//! a restore leaves out all that wait. A folder that waits to be created stays: all that is
//! in it comes from the file as well.

use tearleads_client::ports::{SqlRow, SqlValue, StoragePort};
use tearleads_client::repos::container_hierarchy::{is_ancestor_or_self, set_container_parent};
use tearleads_client::repos::containers::{ContainerRecord, get_container, list_all_containers};
use tearleads_client::repos::documents::{
    replace_document_container_links, update_document_projection_container,
};
use tearleads_client::repos::intents::{
    LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus, PLACEMENT_RECONCILED_HOLD_KIND,
    list_readable_local_intents,
};
use tearleads_core::canonical::StringMap;

use super::EngineBackupError;
use super::database::{UserTableDef, exec_plain};
use crate::editing::cancelled_moves::is_cancelled;
use crate::editing::document_relink_intent::{
    ParkedPlacementState, classify_parked_placement_state, fallback_primary_container,
    invert_placement_intent_links, load_placed_document,
};

const SIGNED_PLACES: &str = "container_signed_places";

/// The parents of the folders whose signed place this device knows.
type SignedParents = StringMap<String>;

/// Takes the signed places out of the database, as a restore keeps none. What is read of the
/// old database after this can be compared with the restored one. A database that is still
/// empty has no table for them.
pub(super) fn take_signed_parents<S: StoragePort + ?Sized>(
    storage: &mut S,
    tables: &[UserTableDef],
) -> Result<SignedParents, EngineBackupError> {
    if !tables.iter().any(|it| it.name == SIGNED_PLACES) {
        return Ok(SignedParents::new());
    }
    let rows = exec_plain(
        storage,
        &format!("SELECT id, parent_id FROM {SIGNED_PLACES} WHERE parent_id IS NOT NULL"),
    )?
    .rows;
    let _ = exec_plain(storage, &format!("DELETE FROM {SIGNED_PLACES}"))?;
    let text = |row: &SqlRow, column: &str| match row.columns.get(column) {
        Some(SqlValue::Text(text)) => Some(text.clone()),
        _ => None,
    };
    let places = rows
        .iter()
        .filter_map(|row| Some((text(row, "id")?, text(row, "parent_id")?)));
    Ok(StringMap::from_pairs(places))
}

/// Drops the moves and links that wait, and returns how many of them the server does not
/// have. Until the first sync has read where the server has them, the folders and notes are
/// shown in their old places: the signed one if this device knew it and the file has that
/// folder, or else the one that the file names.
pub(super) fn drop_waiting_moves<S: StoragePort + ?Sized>(
    storage: &mut S,
    signed: &SignedParents,
    now_iso: &str,
) -> Result<usize, EngineBackupError> {
    // A row that cannot be read is dropped as well, without its old place. The last move is
    // the first to be taken back: it can have made room for a folder that was below it.
    let waiting = list_readable_local_intents(storage)?;
    // Folders that cannot be read stay where the file has them.
    let folders = list_all_containers(storage).unwrap_or_default();
    let mut folders = StringMap::from_pairs(folders.into_iter().map(|it| (it.id.clone(), it)));
    for intent in waiting.into_iter().rev() {
        if intent.sync_status == LocalIntentSyncStatus::Synced || is_cancelled(&intent) {
            continue;
        }
        match intent.lane {
            LocalIntentLane::ContainerCreate => {}
            LocalIntentLane::ContainerMove => {
                show_folder_in_old_place(storage, &mut folders, signed, &intent, now_iso)?;
            }
            LocalIntentLane::DocumentPlacement => {
                show_note_in_old_folders(storage, &intent, now_iso)?;
            }
        }
    }
    let dropped = exec_plain(
        storage,
        &format!(
            "DELETE FROM local_intents WHERE lane <> 'container.create' AND sync_status <> 'synced' AND COALESCE(hold_kind, '') NOT IN ('cancelled', '{PLACEMENT_RECONCILED_HOLD_KIND}')"
        ),
    )?;
    let _ = exec_plain(
        storage,
        "DELETE FROM local_intents WHERE lane <> 'container.create'",
    )?;
    let _ = exec_plain(storage, "DELETE FROM document_intent_link_targets")?;
    Ok(usize::try_from(dropped.rows_affected).unwrap_or(usize::MAX))
}

fn show_folder_in_old_place<S: StoragePort + ?Sized>(
    storage: &mut S,
    folders: &mut StringMap<ContainerRecord>,
    signed: &SignedParents,
    intent: &LocalIntentRecord,
    now_iso: &str,
) -> Result<(), EngineBackupError> {
    let folder = &intent.subject_id;
    // The file can have an old parent below the folder by now.
    let can_hold =
        |it: &&String| folders.get(it).is_some() && !is_ancestor_or_self(folders, folder, it);
    let named = [signed.get(folder), intent.source_container_id.as_ref()];
    if let Some(old_parent) = named.into_iter().flatten().find(can_hold) {
        set_container_parent(storage, folder, old_parent, now_iso)?;
        if let Some(moved) = folders.get_mut(folder) {
            moved.parent_id = Some(old_parent.clone());
        }
    }
    Ok(())
}

fn show_note_in_old_folders<S: StoragePort + ?Sized>(
    storage: &mut S,
    intent: &LocalIntentRecord,
    now_iso: &str,
) -> Result<(), EngineBackupError> {
    // The server had the same places already, and the note is shown there.
    if classify_parked_placement_state(intent) == ParkedPlacementState::Reconciled {
        return Ok(());
    }
    let document = &intent.subject_id;
    let Ok(placed) = load_placed_document(storage, None, Some(document)) else {
        return Ok(());
    };
    let Some(shown) = &placed.projection else {
        return Ok(());
    };
    let links = placed.links();
    let mut old = invert_placement_intent_links(storage, intent, &links).unwrap_or_default();
    // The file need not have every folder that a move names. One that cannot be read is there.
    old.retain(|folder| !matches!(get_container(storage, folder), Ok(None)));
    if old.is_empty() {
        return Ok(());
    }
    let source = intent.source_container_id.as_deref();
    let primary = fallback_primary_container(source, placed.primary(), &old);
    let folders: Vec<&str> = old.iter().map(String::as_str).collect();
    replace_document_container_links(storage, document, &folders, now_iso)?;
    let at = &shown.updated_at;
    update_document_projection_container(storage, &placed.row.local_id, Some(&primary), at)?;
    Ok(())
}

#[cfg(test)]
#[path = "waiting_moves_tests.rs"]
pub(super) mod tests;
