//! What waits in a backup to be sent, and stays after a restore: new folders and notes,
//! edits and files. This device signs it. So nothing in the file may turn it into a move,
//! send it to a place that the user does not see, or add a file that only this device has.

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::intents::RESTORED_CREATE_TYPE;
use tearleads_client::repos::restored_places::hold_work_shown_elsewhere;

use super::EngineBackupError;
use super::database::{UserTableDef, exec_plain, sql_text};

const PENDING_FILES: &str = "document_pending_attachments";
const HELD_FILES: &str = "document_attachment_blob_projection";

/// The files in the notes of this device, as a JSON array for [`check_waiting_work`].
pub(super) fn read_own_files<S: StoragePort + ?Sized>(
    storage: &mut S,
    tables: &[UserTableDef],
) -> Result<String, EngineBackupError> {
    if ![PENDING_FILES, HELD_FILES]
        .iter()
        .all(|name| tables.iter().any(|it| it.name == *name))
    {
        return Ok("[]".to_owned());
    }
    let own = exec_plain(
        storage,
        &format!(
            "SELECT json_group_array(json_array(local_id,slot_id,storage_key)) AS files FROM (SELECT local_id,slot_id,storage_key FROM {PENDING_FILES} UNION SELECT local_id,slot_id,storage_key FROM {HELD_FILES})"
        ),
    )?;
    Ok(own
        .rows
        .first()
        .map_or_else(|| "[]".to_owned(), |row| sql_text(row, "files")))
}

/// Checks what waits in the restored tables. `restored_files` are the storage keys of the
/// files in the backup, and `own_files` those that this device had in its notes.
pub(super) fn check_waiting_work<S: StoragePort + ?Sized>(
    storage: &mut S,
    restored_files: &[&str],
    own_files: &str,
) -> Result<(), EngineBackupError> {
    // A new folder is created where the user sees it, whatever its row names.
    let _ = exec_plain(
        storage,
        &format!(
            "UPDATE local_intents SET intent_type='{RESTORED_CREATE_TYPE}',target_container_id=COALESCE((SELECT parent_id FROM containers WHERE id=subject_id),target_container_id) WHERE lane='container.create'"
        ),
    )?;
    hold_work_shown_elsewhere(storage)?;
    // A row without its file would have this device upload one of its own.
    let restored_files = serde_json::Value::from(restored_files).to_string();
    for (table, only) in [
        (PENDING_FILES, ""),
        (HELD_FILES, " AND detached_at IS NULL"),
    ] {
        let _ = storage.exec(&SqlQuery {
            sql: format!(
                "DELETE FROM {table} WHERE storage_key NOT IN (SELECT value FROM json_each(?1)) AND json_array(local_id,slot_id,storage_key) NOT IN (SELECT value FROM json_each(?2)){only}"
            ),
            bindings: vec![
                SqlValue::Text(restored_files.clone()),
                SqlValue::Text(own_files.to_owned()),
            ],
        })?;
    }
    Ok(())
}

#[cfg(test)]
#[path = "waiting_work_tests.rs"]
mod tests;
