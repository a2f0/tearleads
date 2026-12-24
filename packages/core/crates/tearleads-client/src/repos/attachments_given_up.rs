//! Giving up a file that waits for its upload, or only the upload that was started.

use crate::ports::{SqlValue, StoragePort};
use crate::repos::{RepoError, exec_sql, run_in_savepoint};

use super::PendingAttachmentRecord;

/// Has the next upload of each waiting file start anew, under a new ID and with a new key.
/// `local_id` names the note, or every one if it is empty.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn forget_started_uploads<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
) -> Result<(), RepoError> {
    let _ = exec_sql(
        storage,
        r#"UPDATE "document_pending_attachments"
           SET upload_blob_id = NULL, upload_content_key = NULL, upload_iv = NULL,
               upload_content_key_epoch = NULL, upload_part_size = NULL,
               upload_plaintext_sha256 = NULL, upload_stage_id = NULL
           WHERE ?1 = '' OR local_id = ?1"#,
        vec![SqlValue::Text(local_id.to_owned())],
    )?;
    Ok(())
}

/// Gives up the upload of `waiting`, and the slot's row for the same file, so
/// that the slot can receive the file that its document names. The file itself
/// stays, and so does a newer file that waits in the same slot. Returns whether
/// `waiting` was still there.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn give_up_pending_attachment<S: StoragePort + ?Sized>(
    storage: &mut S,
    waiting: &PendingAttachmentRecord,
) -> Result<bool, RepoError> {
    let file = vec![
        SqlValue::Text(waiting.local_id.clone()),
        SqlValue::Text(waiting.slot_id.clone()),
        SqlValue::Text(waiting.storage_key.clone()),
        SqlValue::Text(waiting.content_sha256.clone()),
    ];
    run_in_savepoint(storage, "give_up_pending_attachment", |tx| {
        let given_up = exec_sql(
            tx,
            r#"DELETE FROM "document_pending_attachments"
               WHERE local_id = ?1 AND slot_id = ?2 AND storage_key = ?3
                 AND content_sha256 = ?4"#,
            file.clone(),
        )?;
        let _ = exec_sql(
            tx,
            r#"DELETE FROM "document_attachment_blob_projection"
               WHERE local_id = ?1 AND slot_id = ?2 AND storage_key = ?3
                 AND content_sha256 = ?4 AND blob_id IS NULL"#,
            file,
        )?;
        Ok(given_up.rows_affected > 0)
    })
}
