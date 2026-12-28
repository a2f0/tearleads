//! Local attachment files. They are named after their content, so the rows of
//! several notes can name one file.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, list_attachment_blob_projections,
    upsert_attachment_blob_projection,
};
use tearleads_client::repos::blob_thumbnails::{
    BlobThumbnailRecord, BlobThumbnailStatus, blob_thumbnail_storage_keys, delete_blob_thumbnail,
    mark_blob_thumbnail_non_ready, record_blob_thumbnail,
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

/// Marks `storage_key`'s thumbnail row non-ready, deletes its derived `@small`
/// and `@large` blobs, and drops the row only when every thumbnail delete
/// succeeded. Returns `true` when all thumbnail blobs were deleted.
pub fn purge_blob_thumbnails<S, B>(storage: &mut S, blob_store: &mut B, storage_key: &str) -> bool
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
{
    let _ = mark_blob_thumbnail_non_ready(storage, storage_key);
    let mut all_deleted = true;
    for thumb_key in blob_thumbnail_storage_keys(storage_key) {
        if blob_store.delete_blob(&thumb_key).is_err() {
            all_deleted = false;
        }
    }
    if all_deleted {
        let _ = delete_blob_thumbnail(storage, storage_key);
    }
    all_deleted
}

/// Removes thumbnail blobs left behind from before a backup restore. Any key
/// whose thumbnail delete fails is re-tracked as non-ready so a later cache
/// clear still deletes the remaining file.
pub(crate) fn cleanup_prior_thumbnails<S, B>(
    storage: &mut S,
    blob_store: &mut B,
    prior_keys: &[String],
) where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
{
    for key in prior_keys {
        let mut all_deleted = true;
        for thumb_key in blob_thumbnail_storage_keys(key) {
            if blob_store.delete_blob(&thumb_key).is_err() {
                all_deleted = false;
            }
        }
        if !all_deleted {
            let _ = record_blob_thumbnail(
                storage,
                &BlobThumbnailRecord {
                    storage_key: key.clone(),
                    status: BlobThumbnailStatus::Retryable,
                    mime_type: None,
                    renderer_version: 0,
                    attempt_count: 0,
                    next_retry_at_ms: None,
                },
            );
        }
    }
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
            if purge_blob_thumbnails(storage, blob_store, storage_key) {
                GivenUpFile::Deleted
            } else {
                GivenUpFile::Undecided
            }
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

/// Key recording that a specific binding returned `409 blob_bytes_missing` so
/// automatic and page-triggered passes skip it until a replacement binding
/// arrives (new `binding_id` or `content_sha256`) or a new sync session starts.
pub(crate) fn missing_blob_binding_key(
    slot_id: &str,
    binding_id: &str,
    content_sha256: &str,
) -> String {
    format!("missing\0{slot_id}\0{binding_id}\0{content_sha256}")
}

/// Key recording that this session already attempted holder-side repair for a
/// specific broken binding so a buggy or dishonest API cannot trigger a loop.
pub(crate) fn repair_attempted_binding_key(
    slot_id: &str,
    binding_id: &str,
    content_sha256: &str,
) -> String {
    format!("repaired\0{slot_id}\0{binding_id}\0{content_sha256}")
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

/// Maps a local attachment blob write error to [`SyncError`], preserving
/// [`crate::blobs::BlobError::StorageFull`] instead of erasing it into
/// [`SyncError::Crypto`].
pub(crate) fn map_blob_persist_err(context: &str, err: crate::blobs::BlobError) -> SyncError {
    if err.is_storage_full() {
        SyncError::Blob(err)
    } else {
        SyncError::Crypto(format!("failed to persist {context} blob: {err}"))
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
        .map_err(|e| map_blob_persist_err("hydrated", e))?;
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
