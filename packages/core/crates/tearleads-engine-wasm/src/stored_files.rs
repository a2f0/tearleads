//! Files that the app stores itself, such as an attachment before the edit that adds it.

use tearleads_core::canonical::StringSet;
use tearleads_engine::blobs::BlobStorePort as _;
use tearleads_engine::sync::attachments::queue_file_before_storing;

use crate::commands_backup::MAX_BACKUP_ARCHIVE_BYTES;
use crate::host_bridge::{EngineHostCallbacks, HostBlobStore, HostStoragePort};
use crate::session_state::InstalledBlobEncryption;

/// Names of the files that the app stored in this session. The edit that attaches one
/// can still be on its way, so none of them is deleted as unused.
#[derive(Debug, Default)]
pub(crate) struct StoredFiles {
    names: StringSet,
}

impl StoredFiles {
    pub(crate) fn contains(&self, storage_key: &str) -> bool {
        self.names.contains(storage_key)
    }

    /// Stores `bytes` for the app. An attachment file that is new here is queued for
    /// deletion first, in case that no edit ever attaches it.
    pub(crate) fn store<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        enc: &InstalledBlobEncryption,
        storage_key: &str,
        bytes: &[u8],
    ) -> Result<(), (&'static str, String)> {
        if bytes.len() > MAX_BACKUP_ARCHIVE_BYTES {
            return Err((
                "resource_exhausted",
                format!(
                    "blob payload ({} bytes) exceeds {MAX_BACKUP_ARCHIVE_BYTES}-byte limit",
                    bytes.len()
                ),
            ));
        }
        let mut blobs = enc.open_store(host)?;
        let _ = self.names.insert_str(storage_key);
        queue_file_before_storing(
            &mut HostStoragePort::new(host),
            &mut HostBlobStore::new(host),
            storage_key,
        );
        blobs
            .write_blob(storage_key, bytes)
            .map_err(crate::cmd_errors::blob_err)
    }
}
