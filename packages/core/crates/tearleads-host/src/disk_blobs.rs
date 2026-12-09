//! Crash-safe POSIX disk [`BlobStorePort`] with HMAC-SHA-256 opaque filenames,
//! symlink refusal, `0600` temp-file atomic writes, and direct composition with
//! `tearleads_engine::blobs::EncryptedBlobStore`.

use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};

use tearleads_client::ports::RngPort;
use tearleads_core::hash::hmac_sha256;
use tearleads_engine::blobs::{
    BlobError, BlobStorePort, EncryptedBlobKey, EncryptedBlobStore, PureRustBulkCrypto,
};
use tearleads_engine::sync::hex_lower;
use zeroize::Zeroizing;

use crate::clock_rng::NativeRng;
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
    rng: NativeRng,
}

impl fmt::Debug for DiskBlobStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DiskBlobStore")
            .field("directory", &self.directory)
            .field("name_key", &"[REDACTED]")
            .finish_non_exhaustive()
    }
}

impl DiskBlobStore {
    /// Opens an existing real directory as a [`DiskBlobStore`] and removes any
    /// unfinished `*.blob.tmp.*` files left behind by a crashed process.
    ///
    /// # Errors
    /// Returns [`HostError::InvalidInput`] if `directory` is missing or a
    /// symlink, or [`HostError::Io`] on filesystem failure.
    pub fn open(directory: PathBuf, name_key: Zeroizing<[u8; 32]>) -> Result<Self, HostError> {
        let meta = fs::symlink_metadata(&directory)?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(HostError::InvalidInput(format!(
                "blob directory {} must be a real directory",
                directory.display()
            )));
        }
        cleanup_unfinished_temp_files(&directory)?;
        Ok(Self {
            directory,
            name_key,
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
}

impl BlobStorePort for DiskBlobStore {
    fn read_blob(&mut self, storage_key: &str) -> Result<Option<Vec<u8>>, BlobError> {
        let path = self.path_for(storage_key)?;
        let meta = match fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(BlobError::Io(err.to_string())),
        };
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(BlobError::Io(format!(
                "refusing to read non-regular blob path {}",
                path.display()
            )));
        }
        let mut file = open_regular_readonly(&path).map_err(|e| BlobError::Io(e.to_string()))?;
        let opened_meta = file.metadata().map_err(|e| BlobError::Io(e.to_string()))?;
        if !opened_meta.is_file() {
            return Err(BlobError::Io(
                "blob handle is not a regular file".to_owned(),
            ));
        }
        let mut buf = Vec::new();
        file.read_to_end(&mut buf)
            .map_err(|e| BlobError::Io(e.to_string()))?;
        Ok(Some(buf))
    }

    fn write_blob(&mut self, storage_key: &str, bytes: &[u8]) -> Result<(), BlobError> {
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

        let write_result = (|| -> Result<(), std::io::Error> {
            let mut file = create_private_new_file(&temp_path)?;
            file.write_all(bytes)?;
            file.sync_all()?;
            drop(file);
            fs::rename(&temp_path, &dest)?;
            Ok(())
        })();

        if let Err(err) = write_result {
            let _ = fs::remove_file(&temp_path);
            return Err(BlobError::Io(err.to_string()));
        }
        sync_directory_best_effort(&self.directory);
        Ok(())
    }

    fn delete_blob(&mut self, storage_key: &str) -> Result<(), BlobError> {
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
}

/// Convenience alias for Tearleads' native encrypted disk blob store.
pub type EncryptedDiskBlobStore = EncryptedBlobStore<DiskBlobStore, PureRustBulkCrypto, NativeRng>;

/// Opens a [`DiskBlobStore`] wrapped in Tearleads' v2 chunked AES-256-GCM
/// [`EncryptedBlobStore`] using `blobs_key` (`EncryptedBlobKey::RawKey`).
///
/// # Errors
/// Returns [`HostError`] if the directory is invalid or store setup fails.
pub fn open_encrypted_disk_blob_store(
    directory: PathBuf,
    namespace: impl Into<String>,
    blobs_key: Zeroizing<[u8; 32]>,
    name_key: Zeroizing<[u8; 32]>,
) -> Result<EncryptedDiskBlobStore, HostError> {
    let raw = DiskBlobStore::open(directory, name_key)?;
    let encrypted = EncryptedBlobStore::new(
        raw,
        PureRustBulkCrypto,
        NativeRng,
        namespace,
        EncryptedBlobKey::RawKey(blobs_key),
    )?;
    Ok(encrypted)
}

fn cleanup_unfinished_temp_files(directory: &Path) -> Result<(), HostError> {
    let pattern = format!("{BLOB_FILE_SUFFIX}{BLOB_TEMP_MARK}");
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if !name.contains(&pattern) {
            continue;
        }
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

fn open_regular_readonly(path: &Path) -> Result<File, std::io::Error> {
    let mut opts = OpenOptions::new();
    opts.read(true);
    opts.open(path)
}

fn sync_directory_best_effort(directory: &Path) {
    if let Ok(dir) = File::open(directory) {
        let _ = dir.sync_all();
    }
}
