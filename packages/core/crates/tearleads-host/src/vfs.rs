//! Mountable read-only Virtual Filesystem (VFS) projection over `StoragePort`
//! + `BlobStorePort` + `tearleads-engine`.
//!
//! Target-neutral projection logic lives in [`tearleads_engine::vfs`]; this
//! module re-exports its types and wraps fallible entry points with
//! [`HostError`] for `tearleads-host` and `tearleads-cli` callers.

use tearleads_client::ports::StoragePort;
use tearleads_engine::blobs::BlobStorePort;
pub use tearleads_engine::vfs::{
    VFS_ROOT_INODE, VfsAttr, VfsDirEntry, VfsEntryKind, derive_vfs_inode, sanitize_vfs_name,
};

use crate::error::HostError;

/// Parses and validates an absolute VFS path (e.g. `"/"` or `"/Work/notes.md"`).
///
/// # Errors
/// Returns [`HostError::Vfs`] on invalid or traversal paths.
pub fn parse_vfs_path(path: &str) -> Result<Vec<&str>, HostError> {
    tearleads_engine::vfs::parse_vfs_path(path).map_err(HostError::from)
}

/// Returns POSIX-style metadata attributes for `path`.
///
/// # Errors
/// Returns [`HostError::Vfs`] if `path` is invalid or does not exist.
pub fn vfs_stat<S: StoragePort + ?Sized>(
    storage: &mut S,
    path: &str,
) -> Result<VfsAttr, HostError> {
    tearleads_engine::vfs::vfs_stat(storage, path).map_err(HostError::from)
}

/// Lists sorted entries inside directory `path`.
///
/// # Errors
/// Returns [`HostError::Vfs`] if `path` is invalid, absent, or not a directory.
pub fn vfs_readdir<S: StoragePort + ?Sized>(
    storage: &mut S,
    path: &str,
) -> Result<Vec<VfsDirEntry>, HostError> {
    tearleads_engine::vfs::vfs_readdir(storage, path).map_err(HostError::from)
}

/// Reads the full projected or decrypted attachment bytes of file `path`.
///
/// # Errors
/// Returns [`HostError::Vfs`] if `path` is not a file or an attachment blob is
/// not hydrated locally, or [`HostError::Blob`] on decryption/integrity failure.
pub fn vfs_read_file<S: StoragePort + ?Sized, B: BlobStorePort + ?Sized>(
    storage: &mut S,
    blobs: &mut B,
    path: &str,
) -> Result<Vec<u8>, HostError> {
    tearleads_engine::vfs::vfs_read_file(storage, blobs, path).map_err(HostError::from)
}
