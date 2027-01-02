//! Writes that several steps of seeding share.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::history::{DocumentHistoryCheckpoint, save_history_checkpoint_cas};

use crate::blobs::BlobStorePort;
use crate::sync::attachments::seed_file_key;

use super::SeedError;
use super::documents::PreparedAttachment;

/// Saves `checkpoint` in place of the one with `expected_revision`, or as the first one if that is
/// `None`. If the device has another one by now, the error says `conflict` and the local ID.
pub(super) fn save_checkpoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    checkpoint: &DocumentHistoryCheckpoint,
    expected_revision: Option<&str>,
    conflict: &str,
) -> Result<(), RepoError> {
    if save_history_checkpoint_cas(storage, checkpoint, expected_revision)? {
        return Ok(());
    }
    Err(RepoError::Conflict(format!(
        "{conflict} {}",
        checkpoint.local_id
    )))
}

/// The blobs that a step added to the store, so that it can take them back if it fails.
#[derive(Default)]
pub(super) struct AddedBlobs {
    keys: Vec<String>,
}

impl AddedBlobs {
    /// Stores the bytes of `attachment` and returns their key. If they cannot be written, the
    /// blobs that were added before are taken back.
    pub(super) fn write<B: BlobStorePort + ?Sized>(
        &mut self,
        blob_store: &mut B,
        attachment: &PreparedAttachment,
    ) -> Result<String, SeedError> {
        let storage_key = seed_file_key(&attachment.intent.content_sha256);
        let existed = blob_store.open_byte_source(&storage_key)?.is_some();
        if let Err(err) = blob_store.write_blob(&storage_key, &attachment.bytes) {
            self.take_back(blob_store);
            return Err(SeedError::Blob(err));
        }
        if !existed {
            self.keys.push(storage_key.clone());
        }
        Ok(storage_key)
    }

    /// Deletes the added blobs, the last one first.
    pub(super) fn take_back<B: BlobStorePort + ?Sized>(&self, blob_store: &mut B) {
        for key in self.keys.iter().rev() {
            let _ = blob_store.delete_blob(key);
        }
    }
}
