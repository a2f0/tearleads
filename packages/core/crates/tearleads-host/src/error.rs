//! Structured errors for the native Tearleads Rust host runtime.

use tearleads_client::ports::PortError;
use tearleads_client::repos::RepoError;
use tearleads_client::schema::SchemaError;
use tearleads_core::CoreError;
use tearleads_engine::blobs::BlobError;
use tearleads_engine::crdt::EngineCrdtError;
use tearleads_engine::sync::SyncError;
use tearleads_engine::vfs::VfsError;
use tearleads_sqlite::NativeSqliteError;
use thiserror::Error;

/// Error returned by native host ports, credential storage, account stores, or VFS.
#[derive(Debug, Error)]
pub enum HostError {
    /// OS Keychain or Linux desktop keyring operation failed.
    #[error("keychain error ({kind}): {message}")]
    Keychain {
        /// Machine-readable classification (`invalid`, `locked`, `unavailable`, `keychain`).
        kind: &'static str,
        /// Human-readable error description (never containing raw secrets).
        message: String,
    },
    /// Invalid configuration, path, target, or caller argument.
    #[error("invalid host input: {0}")]
    InvalidInput(String),
    /// Native filesystem or local storage I/O error.
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    /// Another process holds the exclusive store lock for this account.
    #[error("store busy: {0}")]
    StoreBusy(String),
    /// Native `SQLite3MultipleCiphers` database error.
    #[error("sqlite error: {0}")]
    Sqlite(#[from] NativeSqliteError),
    /// SQLite schema migration error.
    #[error("schema error: {0}")]
    Schema(#[from] SchemaError),
    /// Repository persistence error.
    #[error("repo error: {0}")]
    Repo(#[from] RepoError),
    /// Core cryptographic or canonicalization error.
    #[error("core error: {0}")]
    Core(#[from] CoreError),
    /// Encrypted blob store error.
    #[error("blob error: {0}")]
    Blob(#[from] BlobError),
    /// Loro CRDT document operation error.
    #[error("crdt error: {0}")]
    Crdt(#[from] EngineCrdtError),
    /// Sync engine or wire protocol error.
    #[error("sync error: {0}")]
    Sync(#[from] SyncError),
    /// Port abstraction error.
    #[error("port error: {0}")]
    Port(#[from] PortError),
    /// Virtual filesystem lookup, permission, or mutation error.
    #[error("vfs error: {0}")]
    Vfs(String),
}

impl From<VfsError> for HostError {
    fn from(err: VfsError) -> Self {
        match err {
            VfsError::Repo(e) => Self::Repo(e),
            VfsError::Blob(e) => Self::Blob(e),
            VfsError::Crdt(e) => Self::Crdt(e),
            VfsError::Sync(e) => Self::Sync(e),
            VfsError::Port(e) => Self::Port(e),
            VfsError::Invalid(msg)
            | VfsError::NotFound(msg)
            | VfsError::ReadOnly(msg)
            | VfsError::NotDirectory(msg)
            | VfsError::IsDirectory(msg)
            | VfsError::TooLarge(msg)
            | VfsError::Render(msg) => Self::Vfs(msg),
        }
    }
}
