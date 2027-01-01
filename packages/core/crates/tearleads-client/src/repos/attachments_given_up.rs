//! Giving up a file that waits for its upload, or only the upload that was started.

use crate::ports::StoragePort;
use crate::repos::{RepoError, exec_sql, run_in_savepoint, run_sql, text_binds};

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
    run_sql(
        storage,
        r#"UPDATE "document_pending_attachments"
           SET upload_blob_id = NULL, upload_content_key = NULL, upload_iv = NULL,
               upload_content_key_epoch = NULL, upload_part_size = NULL,
               upload_plaintext_sha256 = NULL, upload_stage_id = NULL
           WHERE ?1 = '' OR local_id = ?1"#,
        text_binds(&[local_id]),
    )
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
    let file = text_binds(&[
        &waiting.local_id,
        &waiting.slot_id,
        &waiting.storage_key,
        &waiting.content_sha256,
    ]);
    run_in_savepoint(storage, "give_up_pending_attachment", |tx| {
        let given_up = exec_sql(
            tx,
            r#"DELETE FROM "document_pending_attachments"
               WHERE local_id = ?1 AND slot_id = ?2 AND storage_key = ?3
                 AND content_sha256 = ?4"#,
            file.clone(),
        )?;
        run_sql(
            tx,
            r#"DELETE FROM "document_attachment_blob_projection"
               WHERE local_id = ?1 AND slot_id = ?2 AND storage_key = ?3
                 AND content_sha256 = ?4 AND blob_id IS NULL"#,
            file,
        )?;
        Ok(given_up.rows_affected > 0)
    })
}
