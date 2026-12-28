//! Structured errors for the target-neutral Tearleads Virtual Filesystem seam.

use tearleads_client::ports::PortError;
use tearleads_client::repos::RepoError;
use thiserror::Error;

use crate::blobs::BlobError;
use crate::crdt::EngineCrdtError;
use crate::sync::SyncError;

/// Error returned by [`crate::vfs`] projection, read, and note-update operations.
#[derive(Debug, Error)]
pub enum VfsError {
    /// Invalid VFS path, filename, or caller argument.
    #[error("invalid VFS input: {0}")]
    Invalid(String),
    /// Path, container, document, or attachment does not exist (or blob is not hydrated).
    #[error("VFS path not found: {0}")]
    NotFound(String),
    /// Target container or document is read-only, non-note, terminally purged, or not server-bound.
    #[error("VFS target is read-only: {0}")]
    ReadOnly(String),
    /// Expected a directory, encountered a file.
    #[error("not a directory: {0}")]
    NotDirectory(String),
    /// Expected a file, encountered a directory.
    #[error("is a directory: {0}")]
    IsDirectory(String),
    /// Target file exceeds the caller's configured byte-size limit.
    #[error("VFS file too large: {0}")]
    TooLarge(String),
    /// Document projection serialization failed.
    #[error("VFS render error: {0}")]
    Render(String),
    /// Repository persistence error.
    #[error("repo error: {0}")]
    Repo(#[from] RepoError),
    /// Encrypted blob store error.
    #[error("blob error: {0}")]
    Blob(#[from] BlobError),
    /// Loro CRDT document operation error.
    #[error("crdt error: {0}")]
    Crdt(#[from] EngineCrdtError),
    /// Sync engine reconstruction error.
    #[error("sync error: {0}")]
    Sync(#[from] SyncError),
    /// Port abstraction error.
    #[error("port error: {0}")]
    Port(#[from] PortError),
}

impl VfsError {
    /// Returns `true` when this error stems from exhausted local disk space or
    /// browser storage quota.
    #[must_use]
    pub fn is_storage_full(&self) -> bool {
        match self {
            Self::Repo(err) => err.is_storage_full(),
            Self::Blob(err) => err.is_storage_full(),
            Self::Sync(err) => err.is_storage_full(),
            Self::Port(err) => err.is_storage_full(),
            _ => false,
        }
    }
}
