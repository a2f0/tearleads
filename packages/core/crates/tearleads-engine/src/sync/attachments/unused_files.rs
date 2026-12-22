//! Deletes attachment files on this device that nothing uses. Only queued files are
//! candidates: the store also holds files that no row names although they are needed.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::documents::is_storage_key_referenced_by_any_attachment;
use tearleads_client::repos::unused_files::{
    acknowledge_orphan_blob_reclaim, list_orphan_blob_reclaims, queue_orphan_blob_reclaims,
};

use crate::blobs::BlobStorePort;
use crate::sync::is_sha256_hex;

use super::local_files::{GivenUpFile, delete_unnamed_local_file};

/// Queues the file `storage_key`, which the app is about to store, until the edit that
/// attaches it writes its row. Without that edit, nothing would ever name the file.
///
/// Only a new attachment file is queued. The app stores other things the same way, and
/// a file that is already here, or that a row names, may be the only copy of something
/// that a note's history can restore. If any of that cannot be read, the file is not
/// queued either, and stays.
pub fn queue_file_before_storing<S, B>(storage: &mut S, blob_store: &mut B, storage_key: &str)
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
{
    let is_attachment_file = storage_key
        .strip_prefix("blob-local-")
        .is_some_and(is_sha256_hex);
    if is_attachment_file
        && matches!(
            is_storage_key_referenced_by_any_attachment(storage, storage_key),
            Ok(false)
        )
        && matches!(blob_store.open_byte_source(storage_key), Ok(None))
    {
        let _ = queue_orphan_blob_reclaims(storage, &[storage_key.to_owned()]);
    }
}

/// Looks at up to `limit` queued files, in the order of their names from `after` on,
/// and deletes those that no attachment row names and that `is_held` does not hold
/// back. Returns the name to go on after, or `None` at the end of the queue.
///
/// A file leaves the queue once it is gone, or without being deleted if a row names
/// it. Otherwise it is tried again when the queue is gone through the next time.
pub fn delete_unused_files<S, B>(
    storage: &mut S,
    blob_store: &mut B,
    is_held: &dyn Fn(&str) -> bool,
    after: Option<&str>,
    limit: usize,
) -> Option<String>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
{
    let mut queued = list_orphan_blob_reclaims(storage, after, limit).ok()?;
    for storage_key in queued.iter().filter(|key| !is_held(key)) {
        match delete_unnamed_local_file(storage, blob_store, storage_key) {
            GivenUpFile::Deleted | GivenUpFile::Named => {
                let _ = acknowledge_orphan_blob_reclaim(storage, storage_key);
            }
            GivenUpFile::Undecided => {}
        }
    }
    if queued.len() < limit {
        return None;
    }
    queued.pop()
}
