//! Local attachment files. They are named after their content, so the rows of
//! several notes can name one file.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, upsert_attachment_blob_projection,
};
use tearleads_client::repos::documents::is_storage_key_referenced_by_any_attachment;

use crate::blobs::BlobStorePort;
use crate::sync::SyncError;

/// Deletes the local file `storage_key` unless an attachment row, settled or
/// waiting for its upload, still names it. Call it after the row that gave the
/// file up is written.
///
/// Best effort: a file that cannot be judged or deleted stays, because it may be
/// the only copy.
pub(crate) fn delete_unnamed_local_file<S, B>(
    storage: &mut S,
    blob_store: &mut B,
    storage_key: &str,
) where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
{
    if matches!(
        is_storage_key_referenced_by_any_attachment(storage, storage_key),
        Ok(false)
    ) {
        let _ = blob_store.delete_blob(storage_key);
    }
}

/// Stores a downloaded file and the `row` that names it, then gives up the file
/// `held_key` that the slot named before. Without the row the new file goes again.
///
/// # Errors
/// Returns [`SyncError`] when the file or its row cannot be written.
pub(crate) fn store_downloaded_file<S, B>(
    storage: &mut S,
    blob_store: &mut B,
    held_key: Option<&str>,
    row: &AttachmentBlobProjectionRecord,
    plaintext: &[u8],
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
{
    blob_store
        .write_blob(&row.storage_key, plaintext)
        .map_err(|e| SyncError::Crypto(format!("failed to persist hydrated blob: {e}")))?;
    let replaced_key = held_key.filter(|key| *key != row.storage_key);
    if let Err(err) = upsert_attachment_blob_projection(storage, row) {
        if held_key.is_none() || replaced_key.is_some() {
            delete_unnamed_local_file(storage, blob_store, &row.storage_key);
        }
        return Err(err.into());
    }
    if let Some(replaced_key) = replaced_key {
        delete_unnamed_local_file(storage, blob_store, replaced_key);
    }
    Ok(())
}
