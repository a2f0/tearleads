//! Safe pure-Rust blob storage backends (in-memory and crash-safe HMAC-named
//! POSIX disk files with symlink refusal) for `tearleads-native` engine handles.

use std::collections::BTreeMap;
use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};

use tearleads_core::hash::{hkdf_sha256, hmac_sha256};
use tearleads_engine::blobs::BlobError;
use tearleads_engine::sync::hex_lower;
use tearleads_sqlite::WriteGuard;
use zeroize::Zeroizing;

const BLOB_NAME_KEY_INFO: &[u8] = b"tearleads-native-engine-blob-name-v1";
const BLOB_SUFFIX: &str = ".blob";
const TEMP_MARKER: &str = ".tmp.";

/// Backing blob storage for a [`super::engine_abi::NativeEngineHost`].
pub(crate) enum NativeBlobBackend {
    /// Ephemeral in-memory blob map (for memory engine handles).
    Memory(BTreeMap<String, Vec<u8>>),
    /// Persistent real directory with HMAC-SHA-256 opaque `<hex>.blob` files.
    Disk {
        directory: PathBuf,
        name_key: Zeroizing<[u8; 32]>,
        write_guard: Option<WriteGuard>,
    },
}

impl fmt::Debug for NativeBlobBackend {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Memory(map) => f
                .debug_struct("NativeBlobBackend::Memory")
                .field("count", &map.len())
                .finish(),
            Self::Disk {
                directory,
                write_guard,
                ..
            } => f
                .debug_struct("NativeBlobBackend::Disk")
                .field("directory", directory)
                .field("guarded", &write_guard.is_some())
                .finish_non_exhaustive(),
        }
    }
}

fn verify_real_directory(dir: &Path) -> Result<(), String> {
    let meta = fs::symlink_metadata(dir)
        .map_err(|err| format!("Blob directory '{}' unavailable: {err}", dir.display()))?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(format!(
            "Blob directory '{}' must be a real non-symlink directory.",
            dir.display()
        ));
    }
    Ok(())
}

fn derive_name_key(store_key: &[u8; 32]) -> Result<Zeroizing<[u8; 32]>, String> {
    let derived = hkdf_sha256(store_key, b"", BLOB_NAME_KEY_INFO, 32)
        .map_err(|err| format!("Failed to derive blob filename key: {err}"))?;
    let arr = <[u8; 32]>::try_from(derived.as_slice())
        .map_err(|_| "Derived blob filename key length mismatch.".to_owned())?;
    Ok(Zeroizing::new(arr))
}

fn derive_blob_path(
    directory: &Path,
    name_key: &[u8; 32],
    storage_key: &str,
) -> Result<PathBuf, BlobError> {
    if storage_key.is_empty() {
        return Err(BlobError::InvalidInput(
            "Blob storage key must be non-empty.".to_owned(),
        ));
    }
    let tag = hmac_sha256(name_key, storage_key.as_bytes())
        .map_err(|err| BlobError::Crypto(err.to_string()))?;
    Ok(directory.join(format!("{}{BLOB_SUFFIX}", hex_lower(tag.as_slice()))))
}

#[cfg(unix)]
fn open_read_nofollow(path: &Path) -> std::io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt as _;
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
}

#[cfg(not(unix))]
fn open_read_nofollow(path: &Path) -> std::io::Result<File> {
    // Non-Unix targets lack POSIX O_NOFOLLOW; verify symlink metadata immediately before open.
    let meta = fs::symlink_metadata(path)?;
    if meta.file_type().is_symlink() {
        return Err(std::io::Error::other("refusing symlink blob file"));
    }
    File::open(path)
}

#[cfg(unix)]
fn sync_parent_dir(dir: &Path) -> std::io::Result<()> {
    File::open(dir)?.sync_all()
}

#[cfg(not(unix))]
fn sync_parent_dir(_dir: &Path) -> std::io::Result<()> {
    Ok(())
}

fn cleanup_unfinished_temp_files(
    dir: &Path,
    write_guard: Option<&WriteGuard>,
) -> Result<(), String> {
    let entries = fs::read_dir(dir)
        .map_err(|err| format!("Failed reading blob directory '{}': {err}", dir.display()))?;
    for entry in entries {
        let entry = entry.map_err(|err| format!("Failed iterating blob directory: {err}"))?;
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if !name_str.contains(&format!("{BLOB_SUFFIX}{TEMP_MARKER}")) {
            continue;
        }
        if let Some(guard) = write_guard {
            guard()?;
        }
        let path = entry.path();
        if let Ok(meta) = fs::symlink_metadata(&path)
            && !meta.file_type().is_symlink()
            && meta.is_file()
        {
            let _ = fs::remove_file(&path);
        }
    }
    Ok(())
}

#[cfg(unix)]
fn create_temp_file_0600(path: &Path) -> std::io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt as _;
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
}

#[cfg(not(unix))]
fn create_temp_file_0600(path: &Path) -> std::io::Result<File> {
    OpenOptions::new().write(true).create_new(true).open(path)
}

impl NativeBlobBackend {
    pub(crate) const fn memory() -> Self {
        Self::Memory(BTreeMap::new())
    }

    pub(crate) fn open_disk(
        directory: PathBuf,
        store_key: &[u8; 32],
        write_guard: Option<WriteGuard>,
    ) -> Result<Self, String> {
        verify_real_directory(&directory)?;
        cleanup_unfinished_temp_files(&directory, write_guard.as_ref())?;
        let name_key = derive_name_key(store_key)?;
        Ok(Self::Disk {
            directory,
            name_key,
            write_guard,
        })
    }

    pub(crate) fn read(&self, storage_key: &str) -> Result<Option<Vec<u8>>, BlobError> {
        match self {
            Self::Memory(map) => Ok(map.get(storage_key).cloned()),
            Self::Disk {
                directory,
                name_key,
                ..
            } => {
                let path = derive_blob_path(directory, name_key, storage_key)?;
                let mut file = match open_read_nofollow(&path) {
                    Ok(file) => file,
                    Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
                    Err(err) => return Err(BlobError::Io(err.to_string())),
                };
                let mut buf = Vec::new();
                file.read_to_end(&mut buf)
                    .map_err(|err| BlobError::Io(err.to_string()))?;
                Ok(Some(buf))
            }
        }
    }

    pub(crate) fn write(&mut self, storage_key: &str, bytes: &[u8]) -> Result<(), BlobError> {
        match self {
            Self::Memory(map) => {
                map.insert(storage_key.to_owned(), bytes.to_vec());
                Ok(())
            }
            Self::Disk {
                directory,
                name_key,
                write_guard,
            } => {
                if let Some(guard) = write_guard {
                    guard().map_err(BlobError::Io)?;
                }
                let final_path = derive_blob_path(directory, name_key, storage_key)?;
                let mut rand_bytes = [0_u8; 12];
                getrandom::fill(&mut rand_bytes)
                    .map_err(|err| BlobError::Crypto(err.to_string()))?;
                let file_name = final_path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .ok_or_else(|| BlobError::Io("invalid blob filename".to_owned()))?;
                let temp_path = directory.join(format!(
                    "{file_name}{TEMP_MARKER}{}",
                    hex_lower(&rand_bytes)
                ));
                let write_res = (|| -> Result<(), BlobError> {
                    let mut file = create_temp_file_0600(&temp_path)
                        .map_err(|err| BlobError::Io(err.to_string()))?;
                    file.write_all(bytes)
                        .map_err(|err| BlobError::Io(err.to_string()))?;
                    file.sync_all()
                        .map_err(|err| BlobError::Io(err.to_string()))?;
                    drop(file);
                    if let Some(guard) = write_guard {
                        guard().map_err(BlobError::Io)?;
                    }
                    fs::rename(&temp_path, &final_path)
                        .map_err(|err| BlobError::Io(err.to_string()))?;
                    sync_parent_dir(directory).map_err(|err| BlobError::Io(err.to_string()))?;
                    Ok(())
                })();
                if write_res.is_err() {
                    let _ = fs::remove_file(&temp_path);
                }
                write_res
            }
        }
    }

    pub(crate) fn delete(&mut self, storage_key: &str) -> Result<(), BlobError> {
        match self {
            Self::Memory(map) => {
                let _ = map.remove(storage_key);
                Ok(())
            }
            Self::Disk {
                directory,
                name_key,
                write_guard,
            } => {
                if let Some(guard) = write_guard {
                    guard().map_err(BlobError::Io)?;
                }
                let path = derive_blob_path(directory, name_key, storage_key)?;
                match fs::remove_file(&path) {
                    Ok(()) => Ok(()),
                    Err(err) if err.kind() == ErrorKind::NotFound => Ok(()),
                    Err(err) => Err(BlobError::Io(err.to_string())),
                }
            }
        }
    }
}
