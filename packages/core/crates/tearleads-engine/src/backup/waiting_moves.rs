//! The moves and links that wait in a backup to be sent.
//!
//! This device signs what it sends, and anyone can have changed a file. A move or a link
//! gives a folder or note that the server already has to the people of another folder. So
//! a restore leaves out all that wait. A folder that waits to be created stays: all that is
//! in it comes from the file as well.

use tearleads_client::ports::{SqlRow, SqlValue, StoragePort};
use tearleads_client::repos::container_hierarchy::{is_ancestor_or_self, set_container_parent};
use tearleads_client::repos::containers::list_all_containers;
use tearleads_client::repos::documents::{
    replace_document_container_links, update_document_projection_container,
};
use tearleads_client::repos::intents::{
    LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus, list_readable_local_intents,
};
use tearleads_core::canonical::StringMap;

use super::EngineBackupError;
use super::database::{UserTableDef, exec_plain};
use crate::editing::cancelled_moves::is_cancelled;
use crate::editing::document_relink_intent::{
    fallback_primary_container, invert_placement_intent_links, load_placed_document,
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

/// Drops the moves and links that wait, and returns how many there were. Until the first
/// sync has read where the server has them, the folders and notes are shown in their old
/// places: the signed one if this device knew it and the file has that folder, or else the
/// one that the file names.
pub(super) fn drop_waiting_moves<S: StoragePort + ?Sized>(
    storage: &mut S,
    signed: &SignedParents,
    now_iso: &str,
) -> Result<usize, EngineBackupError> {
    // A row that cannot be read is dropped as well, without its old place. The last move is
    // the first to be taken back: it can have made room for a folder that was below it.
    let waiting = list_readable_local_intents(storage)?;
    for intent in waiting.into_iter().rev() {
        if intent.sync_status == LocalIntentSyncStatus::Synced || is_cancelled(&intent) {
            continue;
        }
        match intent.lane {
            LocalIntentLane::ContainerCreate => {}
            LocalIntentLane::ContainerMove => {
                show_folder_in_old_place(storage, signed, &intent, now_iso)?;
            }
            LocalIntentLane::DocumentPlacement => {
                show_note_in_old_folders(storage, &intent, now_iso)?;
            }
        }
    }
    let dropped = exec_plain(
        storage,
        "DELETE FROM local_intents WHERE lane <> 'container.create' AND sync_status <> 'synced' AND COALESCE(hold_kind, '') <> 'cancelled'",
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
    signed: &SignedParents,
    intent: &LocalIntentRecord,
    now_iso: &str,
) -> Result<(), EngineBackupError> {
    let folder = &intent.subject_id;
    let folders = list_all_containers(storage)?;
    let by_id = StringMap::from_pairs(folders.into_iter().map(|it| (it.id.clone(), it)));
    // The file can have an old parent below the folder by now.
    let can_hold =
        |it: &&String| by_id.get(it).is_some() && !is_ancestor_or_self(&by_id, folder, it);
    let named = [signed.get(folder), intent.source_container_id.as_ref()];
    if let Some(old_parent) = named.into_iter().flatten().find(can_hold) {
        set_container_parent(storage, folder, old_parent, now_iso)?;
    }
    Ok(())
}

fn show_note_in_old_folders<S: StoragePort + ?Sized>(
    storage: &mut S,
    intent: &LocalIntentRecord,
    now_iso: &str,
) -> Result<(), EngineBackupError> {
    let document = &intent.subject_id;
    let Ok(placed) = load_placed_document(storage, None, Some(document)) else {
        return Ok(());
    };
    let Some(shown) = &placed.projection else {
        return Ok(());
    };
    let old = invert_placement_intent_links(storage, intent, &placed.links()).unwrap_or_default();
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
