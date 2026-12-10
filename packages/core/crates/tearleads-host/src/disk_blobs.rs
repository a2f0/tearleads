//! Crash-safe POSIX disk [`BlobStorePort`] with HMAC-SHA-256 opaque filenames,
//! `O_NOFOLLOW` symlink refusal, lock-guarded temp cleanup, `0600` temp-file
//! atomic writes, and direct composition with
//! `tearleads_engine::blobs::EncryptedBlobStore`.

use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

use tearleads_client::ports::RngPort;
use tearleads_core::hash::hmac_sha256;
use tearleads_engine::blobs::envelope::ENCRYPTED_BLOB_CHUNK_SIZE;
use tearleads_engine::blobs::{
    BlobByteSource, BlobError, BlobStorePort, EncryptedBlobKey, EncryptedBlobStore,
    PureRustBulkCrypto, SliceBlobSource, read_all_blob_source,
};
use tearleads_engine::sync::hex_lower;
use tearleads_sqlite::WriteGuard;
use zeroize::Zeroizing;

use crate::clock_rng::NativeRng;
use crate::disk_blobs_source::DiskBlobSource;
pub use crate::disk_blobs_source::FileBlobSource;
use crate::error::HostError;

/// Suffix for finalized blob files on disk (matching `fileBlobStore.ts`).
pub const BLOB_FILE_SUFFIX: &str = ".blob";
/// Marker inserted between `.blob` and random suffix for in-flight writes.
pub const BLOB_TEMP_MARK: &str = ".tmp.";

/// Derives the opaque on-disk filename (`<hmac_sha256_hex>.blob`) for
/// `storage_key` under `name_key`, byte-identical to `fileBlobStore.ts`.
///
/// # Errors
/// Returns [`HostError::Core`] if HMAC-SHA-256 rejects the key.
pub fn derive_blob_file_name(name_key: &[u8; 32], storage_key: &str) -> Result<String, HostError> {
    let tag = hmac_sha256(name_key, storage_key.as_bytes())?;
    Ok(format!("{}{BLOB_FILE_SUFFIX}", hex_lower(tag.as_slice())))
}

/// Directory-backed [`BlobStorePort`] writing atomic `0600` files under
/// HMAC-derived opaque filenames.
pub struct DiskBlobStore {
    directory: PathBuf,
    name_key: Zeroizing<[u8; 32]>,
    write_guard: Option<WriteGuard>,
    rng: NativeRng,
}

impl fmt::Debug for DiskBlobStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DiskBlobStore")
            .field("directory", &self.directory)
            .field("name_key", &"[REDACTED]")
            .field("guarded", &self.write_guard.is_some())
            .finish_non_exhaustive()
    }
}

impl DiskBlobStore {
    /// Opens an existing real directory under an exclusive [`WriteGuard`]
    /// (typically from [`crate::store_lock::StoreLock::write_guard`]), cleaning
    /// up any unfinished `*.blob.tmp.*` files left behind by crashed processes
    /// while verifying the lock before every removal and mutation.
    ///
    /// # Errors
    /// Returns [`HostError::InvalidInput`] if `directory` is missing or a
    /// symlink, [`HostError::StoreBusy`] if the write guard rejects, or
    /// [`HostError::Io`] on filesystem failure.
    pub fn open_locked(
        directory: PathBuf,
        name_key: Zeroizing<[u8; 32]>,
        write_guard: WriteGuard,
    ) -> Result<Self, HostError> {
        verify_real_directory(&directory)?;
        cleanup_unfinished_temp_files(&directory, &write_guard)?;
        Ok(Self {
            directory,
            name_key,
            write_guard: Some(write_guard),
            rng: NativeRng,
        })
    }

    /// Opens an existing real directory in strictly read-only mode without
    /// acquiring a store lock.
    ///
    /// Does NOT delete `*.blob.tmp.*` files on open and refuses `write_blob` /
    /// `delete_blob` calls so concurrent locked writers are never disrupted.
    /// Use [`Self::open_locked`] or
    /// [`crate::account_store::NativeAccountStore::open_persistent`] for
    /// writable persistent stores.
    ///
    /// # Errors
    /// Returns [`HostError::InvalidInput`] if `directory` is missing or a
    /// symlink, or [`HostError::Io`] on filesystem failure.
    pub fn open_readonly(
        directory: PathBuf,
        name_key: Zeroizing<[u8; 32]>,
    ) -> Result<Self, HostError> {
        verify_real_directory(&directory)?;
        Ok(Self {
            directory,
            name_key,
            write_guard: None,
            rng: NativeRng,
        })
    }

    /// Backing directory path.
    #[must_use]
    pub fn directory(&self) -> &Path {
        &self.directory
    }

    /// Computes the full on-disk path for `storage_key`.
    ///
    /// # Errors
    /// Returns [`BlobError::Crypto`] if HMAC fails.
    pub fn path_for(&self, storage_key: &str) -> Result<PathBuf, BlobError> {
        let name = derive_blob_file_name(&self.name_key, storage_key)
            .map_err(|e| BlobError::Crypto(e.to_string()))?;
        Ok(self.directory.join(name))
    }

    fn assert_writable(&self) -> Result<(), BlobError> {
        let Some(ref guard) = self.write_guard else {
            return Err(BlobError::Io(
                "cannot mutate read-only DiskBlobStore without StoreLock write guard".to_owned(),
            ));
        };
        guard().map_err(BlobError::Io)
    }
}

impl BlobStorePort for DiskBlobStore {
    fn read_blob(&mut self, storage_key: &str) -> Result<Option<Vec<u8>>, BlobError> {
        let Some(source) = self.open_byte_source(storage_key)? else {
            return Ok(None);
        };
        read_all_blob_source(&*source).map(Some)
    }

    fn write_blob(&mut self, storage_key: &str, bytes: &[u8]) -> Result<(), BlobError> {
        self.write_byte_source(storage_key, &SliceBlobSource(bytes))
    }

    fn delete_blob(&mut self, storage_key: &str) -> Result<(), BlobError> {
        self.assert_writable()?;
        let path = self.path_for(storage_key)?;
        let meta = match fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(err) if err.kind() == ErrorKind::NotFound => return Ok(()),
            Err(err) => return Err(BlobError::Io(err.to_string())),
        };
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(BlobError::Io(format!(
                "refusing to remove non-regular blob path {}",
                path.display()
            )));
        }
        fs::remove_file(&path).map_err(|e| BlobError::Io(e.to_string()))?;
        sync_directory_best_effort(&self.directory);
        Ok(())
    }

    fn open_byte_source(
        &mut self,
        storage_key: &str,
    ) -> Result<Option<Box<dyn BlobByteSource>>, BlobError> {
        let path = self.path_for(storage_key)?;
        Ok(DiskBlobSource::open(path)?.map(|src| Box::new(src) as Box<dyn BlobByteSource>))
    }

    fn write_byte_source(
        &mut self,
        storage_key: &str,
        source: &dyn BlobByteSource,
    ) -> Result<(), BlobError> {
        self.assert_writable()?;
        let dest = self.path_for(storage_key)?;
        if let Ok(existing) = fs::symlink_metadata(&dest)
            && (existing.file_type().is_symlink() || !existing.is_file())
        {
            return Err(BlobError::Io(format!(
                "refusing to overwrite non-regular blob path {}",
                dest.display()
            )));
        }
        let mut rand_suffix = [0_u8; 16];
        self.rng
            .fill_bytes(&mut rand_suffix)
            .map_err(|e| BlobError::Crypto(e.to_string()))?;
        let file_name = dest
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| BlobError::Io("invalid blob filename".to_owned()))?;
        let temp_path = self.directory.join(format!(
            "{file_name}{BLOB_TEMP_MARK}{}",
            hex_lower(&rand_suffix)
        ));

        let write_result = (|| -> Result<(), BlobError> {
            let mut file =
                create_private_new_file(&temp_path).map_err(|e| BlobError::Io(e.to_string()))?;
            let total = source.byte_length();
            if total == 0 {
                let _ = source.read_range(0, 0)?;
            } else {
                let chunk_cap = u64::try_from(ENCRYPTED_BLOB_CHUNK_SIZE).unwrap_or(1);
                let mut offset = 0_u64;
                while offset < total {
                    let remaining = total - offset;
                    let chunk_len = usize::try_from(remaining.min(chunk_cap)).unwrap_or(0);
                    let chunk = source.read_range(offset, chunk_len)?;
                    if chunk.len() != chunk_len {
                        return Err(BlobError::Io(
                            "blob byte source returned fewer bytes than requested".to_owned(),
                        ));
                    }
                    file.write_all(&chunk)
                        .map_err(|e| BlobError::Io(e.to_string()))?;
                    offset = offset.saturating_add(u64::try_from(chunk_len).unwrap_or(0));
                }
            }
            file.sync_all().map_err(|e| BlobError::Io(e.to_string()))?;
            drop(file);
            self.assert_writable()?;
            fs::rename(&temp_path, &dest).map_err(|e| BlobError::Io(e.to_string()))?;
            Ok(())
        })();

        if let Err(err) = write_result {
            let _ = fs::remove_file(&temp_path);
            return Err(err);
        }
        sync_directory_best_effort(&self.directory);
        Ok(())
    }
}

/// Convenience alias for Tearleads' native encrypted disk blob store.
pub type EncryptedDiskBlobStore = EncryptedBlobStore<DiskBlobStore, PureRustBulkCrypto, NativeRng>;

/// Opens a lock-guarded [`DiskBlobStore`] wrapped in Tearleads' v2 chunked
/// AES-256-GCM [`EncryptedBlobStore`] using `blobs_key` (`EncryptedBlobKey::RawKey`).
///
/// # Errors
/// Returns [`HostError`] if the directory is invalid, the lock guard rejects,
/// or store setup fails.
pub fn open_encrypted_disk_blob_store(
    directory: PathBuf,
    namespace: impl Into<String>,
    blobs_key: Zeroizing<[u8; 32]>,
    name_key: Zeroizing<[u8; 32]>,
    write_guard: WriteGuard,
) -> Result<EncryptedDiskBlobStore, HostError> {
    let raw = DiskBlobStore::open_locked(directory, name_key, write_guard)?;
    let encrypted = EncryptedBlobStore::new(
        raw,
        PureRustBulkCrypto,
        NativeRng,
        namespace,
        EncryptedBlobKey::RawKey(blobs_key),
    )?;
    Ok(encrypted)
}

fn verify_real_directory(directory: &Path) -> Result<(), HostError> {
    let meta = fs::symlink_metadata(directory)?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(HostError::InvalidInput(format!(
            "blob directory {} must be a real directory",
            directory.display()
        )));
    }
    Ok(())
}

fn cleanup_unfinished_temp_files(directory: &Path, guard: &WriteGuard) -> Result<(), HostError> {
    let pattern = format!("{BLOB_FILE_SUFFIX}{BLOB_TEMP_MARK}");
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if !name.contains(&pattern) {
            continue;
        }
        guard().map_err(HostError::StoreBusy)?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path)?;
        if !meta.file_type().is_symlink() && meta.is_file() {
            let _ = fs::remove_file(&path);
        }
    }
    Ok(())
}

fn create_private_new_file(path: &Path) -> Result<File, std::io::Error> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)
}

fn sync_directory_best_effort(directory: &Path) {
    if let Ok(dir) = File::open(directory) {
        let _ = dir.sync_all();
    }
}
