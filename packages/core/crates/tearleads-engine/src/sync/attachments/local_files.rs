//! Local attachment files. They are named after their content, so the rows of
//! several notes can name one file.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, list_attachment_blob_projections,
    upsert_attachment_blob_projection,
};
use tearleads_client::repos::blob_thumbnails::{
    blob_thumbnail_storage_keys, delete_blob_thumbnail,
};
use tearleads_client::repos::documents::is_storage_key_referenced_by_any_attachment;
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::hash::sha256_bytes;
use zeroize::Zeroizing;

use crate::blobs::BlobStorePort;
use crate::crdt::document_shape::DocumentAttachment;
use crate::sync::{SyncError, hex_lower};

/// What became of a local file that a row may have given up.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum GivenUpFile {
    /// No row names it, and it is gone.
    Deleted,
    /// A row names it, so it stays.
    Named,
    /// It could not be judged or deleted, so it stays. It may be the only copy.
    Undecided,
}

/// Deletes the local file `storage_key` unless an attachment row, settled or
/// waiting for its upload, still names it. Call it after the row that gave the
/// file up is written.
pub(crate) fn delete_unnamed_local_file<S, B>(
    storage: &mut S,
    blob_store: &mut B,
    storage_key: &str,
) -> GivenUpFile
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
{
    match is_storage_key_referenced_by_any_attachment(storage, storage_key) {
        Ok(true) => GivenUpFile::Named,
        Ok(false) if blob_store.delete_blob(storage_key).is_ok() => {
            for thumb_key in blob_thumbnail_storage_keys(storage_key) {
                let _ = blob_store.delete_blob(&thumb_key);
            }
            let _ = delete_blob_thumbnail(storage, storage_key);
            GivenUpFile::Deleted
        }
        Ok(false) | Err(_) => GivenUpFile::Undecided,
    }
}

/// Whether this device holds the recorded version of every attachment in
/// `attachments`, with a file that opens.
///
/// # Errors
/// Returns [`SyncError`] when the rows cannot be read.
pub(crate) fn holds_every_attachment<S, B>(
    storage: &mut S,
    blob_store: Option<&mut B>,
    local_id: &str,
    attachments: &[DocumentAttachment],
) -> Result<bool, SyncError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
{
    let rows = list_attachment_blob_projections(storage, local_id)?;
    let Some(blob_store) = blob_store else {
        return Ok(false);
    };
    Ok(attachments.iter().all(|attachment| {
        rows.iter()
            .find(|row| {
                row.slot_id == attachment.slot_id
                    && row.detached_at.is_none()
                    && !row.storage_key.is_empty()
                    && row.blob_id.as_deref().is_some_and(|b| !b.is_empty())
                    && row.content_sha256 == attachment.content_sha256
            })
            .is_some_and(|row| matches!(blob_store.open_byte_source(&row.storage_key), Ok(Some(_))))
    }))
}

/// The key of a file that was attached or downloaded on this device.
#[must_use]
pub fn local_file_key(content_sha256: &str) -> String {
    format!("blob-local-{content_sha256}")
}

/// The key of a file that came with the demo data.
#[must_use]
pub fn seed_file_key(content_sha256: &str) -> String {
    format!("blob-seed-{content_sha256}")
}

/// The length of the local file `storage_key` if it is there and undamaged.
#[must_use]
pub fn intact_file_length<B: BlobStorePort + ?Sized>(
    blob_store: &mut B,
    storage_key: &str,
    content_sha256: &str,
) -> Option<u64> {
    let bytes = Zeroizing::new(blob_store.read_blob(storage_key).ok()??);
    (hex_lower(&sha256_bytes(&bytes)) == content_sha256)
        .then(|| u64::try_from(bytes.len()).unwrap_or(u64::MAX))
}

/// The attachments of one document that this device holds.
#[derive(Debug, Default)]
pub(crate) struct HeldSlots {
    /// Storage key and server blob of each slot, by slot ID.
    pub(crate) by_slot_id: StringMap<(String, Option<String>)>,
    /// Slots whose uploaded file is gone from this device, with the key under
    /// which a pass remembers that it fetched the file again. They are missing
    /// in `by_slot_id`, so they are downloaded like an empty slot.
    pub(crate) lost: StringMap<String>,
    /// Storage key of each slot whose row is marked as removed. If the document
    /// names the slot again, it is downloaded, but unlike an empty slot it takes
    /// only the file that the document names.
    pub(crate) removed: StringMap<String>,
}

impl HeldSlots {
    /// Whether the device recorded a file for the slot: held, lost, or removed.
    pub(crate) fn has_row(&self, slot_id: &str) -> bool {
        self.by_slot_id.contains_key(slot_id)
            || self.lost.contains_key(slot_id)
            || self.removed.contains_key(slot_id)
    }

    /// The local file that a download into the slot replaces.
    pub(crate) fn file_key(&self, slot_id: &str) -> Option<&str> {
        self.by_slot_id
            .get(slot_id)
            .map(|(key, _)| key)
            .or_else(|| self.removed.get(slot_id))
            .map(String::as_str)
            .filter(|key| !key.is_empty())
    }
}

/// What the keys of one note's lost files start with.
fn lost_file_prefix(local_id: &str) -> String {
    format!("lost\0{local_id}\0")
}

/// Lets the next pass fetch the lost files of one note once more.
pub(crate) fn forget_fetched_again(fetched_again: &mut StringSet, local_id: &str) {
    let prefix = lost_file_prefix(local_id);
    fetched_again.retain(|key| !key.starts_with(&prefix));
}

/// Lists the attachments that this device holds. A row counts only if its file is
/// there. A row in `fetched_again` counts anyway: a file that the server does
/// not have or this device cannot keep is fetched once per session. A row that is
/// marked as removed never counts.
///
/// # Errors
/// Returns [`SyncError`] when the rows cannot be read.
pub(crate) fn list_held_slots<S, B>(
    storage: &mut S,
    mut blob_store: Option<&mut B>,
    local_id: &str,
    fetched_again: &StringSet,
) -> Result<HeldSlots, SyncError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
{
    let mut held = HeldSlots::default();
    let prefix = lost_file_prefix(local_id);
    for row in list_attachment_blob_projections(storage, local_id)? {
        if row.detached_at.is_some() {
            let _ = held.removed.insert(row.slot_id, row.storage_key);
            continue;
        }
        let key = format!("{prefix}{}\0{}", row.slot_id, row.storage_key);
        let lost = row.blob_id.is_some()
            && !fetched_again.contains(&key)
            && blob_store
                .as_deref_mut()
                .is_some_and(|store| matches!(store.open_byte_source(&row.storage_key), Ok(None)));
        if lost {
            let _ = held.lost.insert(row.slot_id, key);
        } else {
            let _ = held
                .by_slot_id
                .insert(row.slot_id, (row.storage_key, row.blob_id));
        }
    }
    Ok(held)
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
