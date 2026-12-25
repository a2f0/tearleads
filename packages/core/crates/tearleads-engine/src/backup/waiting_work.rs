//! What waits in a backup to be sent, and stays after a restore: new folders and notes,
//! edits and files. This device signs it. So nothing in the file may turn it into a move,
//! send it to a place that the user does not see, add a file that only this device has, or
//! choose the key that a file is encrypted with.

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::attachments::forget_started_uploads;
use tearleads_client::repos::intents::RESTORED_CREATE_TYPE;
use tearleads_client::repos::restored_places::{hold_work_shown_elsewhere, read_notes_with_files};
use tearleads_core::canonical::StringMap;

use super::EngineBackupError;
use super::database::{UserTableDef, exec_plain, sql_text};

/// The tables that name a file.
const FILE_TABLES: [&str; 2] = [
    "document_pending_attachments",
    "document_attachment_blob_projection",
];

/// What becomes of rows with a file that this device may not add, by the place of their table
/// in [`FILE_TABLES`], in this order. A removed attachment has to be removed on the server too,
/// so its row stays, but names no file.
const WITHOUT_FILE: [(usize, &str); 4] = [
    (
        1,
        "DELETE FROM document_attachment_blob_projection WHERE detached_at IS NULL AND ",
    ),
    (
        1,
        "UPDATE document_attachment_blob_projection SET storage_key='' WHERE ",
    ),
    // The uploads that the user misses. A slot that is still in the other table has been
    // uploaded from here meanwhile, or the user has removed it.
    (
        0,
        "DELETE FROM document_pending_attachments WHERE NOT EXISTS (SELECT 1 FROM document_attachment_blob_projection AS held WHERE held.local_id=document_pending_attachments.local_id AND held.slot_id=document_pending_attachments.slot_id) AND ",
    ),
    (0, "DELETE FROM document_pending_attachments WHERE "),
];
/// The place in [`WITHOUT_FILE`] of the uploads that the user misses.
const MISSED: usize = 2;

/// The files that this device had in its notes before a restore.
pub(super) struct OwnFiles {
    /// Which note a local ID stood for.
    notes: StringMap<String>,
    /// The rows of each of [`FILE_TABLES`], as a JSON array.
    rows: [String; 2],
}

pub(super) fn read_own_files<S: StoragePort + ?Sized>(
    storage: &mut S,
    tables: &[UserTableDef],
) -> Result<OwnFiles, EngineBackupError> {
    let mut own = OwnFiles {
        notes: StringMap::new(),
        rows: ["[]".to_owned(), "[]".to_owned()],
    };
    // A database that is still empty has no tables.
    if !FILE_TABLES
        .iter()
        .all(|name| tables.iter().any(|it| it.name == *name))
    {
        return Ok(own);
    }
    own.notes = read_notes_with_files(storage)?;
    for (table, own) in FILE_TABLES.iter().zip(&mut own.rows) {
        let rows = exec_plain(
            storage,
            &format!(
                "SELECT json_group_array(json_array(local_id,slot_id,storage_key)) AS files FROM {table}"
            ),
        )?;
        if let Some(row) = rows.rows.first() {
            *own = sql_text(row, "files");
        }
    }
    Ok(own)
}

/// Checks what waits in the restored tables. `restored_files` are the storage keys of the
/// files in the backup. Returns how many files that waited to be uploaded are left out.
pub(super) fn check_waiting_work<S: StoragePort + ?Sized>(
    storage: &mut S,
    restored_files: &[&str],
    own_files: &OwnFiles,
) -> Result<usize, EngineBackupError> {
    // A new folder is created where the user sees it, whatever its row names.
    let _ = exec_plain(
        storage,
        &format!(
            "UPDATE local_intents SET intent_type='{RESTORED_CREATE_TYPE}',target_container_id=COALESCE((SELECT parent_id FROM containers WHERE id=subject_id),target_container_id) WHERE lane='container.create'"
        ),
    )?;
    hold_work_shown_elsewhere(storage)?;
    forget_started_uploads(storage, "")?;
    // A row without its file would have this device upload one of its own. It may do so only
    // where the user had put that file: in the same row, of what is still the same note.
    let notes = read_notes_with_files(storage)?;
    let same_notes: Vec<&str> = notes
        .iter()
        .filter(|(local_id, note)| own_files.notes.get(local_id) == Some(*note))
        .map(|(local_id, _)| local_id.as_str())
        .collect();
    let same_notes = serde_json::Value::from(same_notes).to_string();
    let restored_files = serde_json::Value::from(restored_files).to_string();
    let mut missed = 0;
    for (place, (table, change)) in WITHOUT_FILE.into_iter().enumerate() {
        let own = own_files.rows.get(table).cloned().unwrap_or_default();
        let changed = storage.exec(&SqlQuery {
            sql: format!(
                "{change}storage_key NOT IN (SELECT value FROM json_each(?1)) AND (local_id NOT IN (SELECT value FROM json_each(?2)) OR json_array(local_id,slot_id,storage_key) NOT IN (SELECT value FROM json_each(?3)))"
            ),
            bindings: vec![
                SqlValue::Text(restored_files.clone()),
                SqlValue::Text(same_notes.clone()),
                SqlValue::Text(own),
            ],
        })?;
        if place == MISSED {
            missed = usize::try_from(changed.rows_affected).unwrap_or(usize::MAX);
        }
    }
    Ok(missed)
}

#[cfg(test)]
#[path = "waiting_work_tests.rs"]
mod tests;
