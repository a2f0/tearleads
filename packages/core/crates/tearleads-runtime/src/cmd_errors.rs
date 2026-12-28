//! Out-of-line error mapping helpers for WASM command handlers.
//!
//! Delegating to one non-generic `fmt_err(&dyn Display)` avoids inlining
//! `Display::to_string` allocation and tuple construction across ~170 command
//! call sites in the release WASM binary.

use core::fmt::Display;

use tearleads_client::backup::BackupError;
use tearleads_client::ports::PortError;
use tearleads_client::repos::RepoError;
use tearleads_client::schema::SchemaError;
use tearleads_core::CoreError;
use tearleads_engine::backup::EngineBackupError;
use tearleads_engine::blobs::BlobError;
use tearleads_engine::editing::EditingError;
use tearleads_engine::seed::SeedError;
use tearleads_engine::sync::SyncError;

/// Classifies whether a domain or port error stems from exhausted local disk
/// space or browser storage quota.
pub(crate) trait StorageFullError: Display {
    fn is_storage_full(&self) -> bool;
}

macro_rules! impl_storage_full {
    ($($ty:ty),+ $(,)?) => {
        $(
            impl StorageFullError for $ty {
                fn is_storage_full(&self) -> bool {
                    Self::is_storage_full(self)
                }
            }
        )+
    };
}

impl_storage_full!(
    PortError,
    SchemaError,
    RepoError,
    BlobError,
    SyncError,
    EngineBackupError,
    EditingError,
    SeedError,
);

impl StorageFullError for BackupError {
    fn is_storage_full(&self) -> bool {
        false
    }
}

impl StorageFullError for CoreError {
    fn is_storage_full(&self) -> bool {
        false
    }
}

#[inline(never)]
pub(crate) fn err_msg(tag: &'static str, msg: &str) -> (&'static str, String) {
    (tag, msg.to_owned())
}

#[inline(never)]
fn fmt_err(tag: &'static str, err: &dyn Display) -> (&'static str, String) {
    (tag, err.to_string())
}

#[inline(never)]
fn fmt_storage_err(
    default_tag: &'static str,
    storage_full: bool,
    err: &dyn Display,
) -> (&'static str, String) {
    fmt_err(
        if storage_full {
            "storage_full"
        } else {
            default_tag
        },
        err,
    )
}

#[allow(
    clippy::needless_pass_by_value,
    reason = "passed directly as a Result::map_err callback"
)]
pub(crate) fn tagged_err<E: StorageFullError>(
    default_tag: &'static str,
    err: E,
) -> (&'static str, String) {
    fmt_storage_err(default_tag, err.is_storage_full(), &err)
}

#[allow(
    clippy::needless_pass_by_value,
    reason = "passed directly as a Result::map_err callback"
)]
pub(crate) fn repo_err<E: StorageFullError>(err: E) -> (&'static str, String) {
    fmt_storage_err("repo_error", err.is_storage_full(), &err)
}

#[allow(
    clippy::needless_pass_by_value,
    reason = "passed directly as a Result::map_err callback"
)]
pub(crate) fn sync_err<E: StorageFullError>(err: E) -> (&'static str, String) {
    fmt_storage_err("sync_error", err.is_storage_full(), &err)
}

pub(crate) fn crdt_err<E: Display>(err: E) -> (&'static str, String) {
    fmt_err("crdt_error", &err)
}

#[allow(
    clippy::needless_pass_by_value,
    reason = "passed directly as a Result::map_err callback"
)]
pub(crate) fn blob_err<E: StorageFullError>(err: E) -> (&'static str, String) {
    fmt_storage_err("blob_error", err.is_storage_full(), &err)
}

pub(crate) fn rng_err<E: Display>(err: E) -> (&'static str, String) {
    fmt_err("rng_error", &err)
}

#[allow(
    clippy::needless_pass_by_value,
    reason = "passed directly as a Result::map_err callback"
)]
pub(crate) fn backup_err<E: StorageFullError>(err: E) -> (&'static str, String) {
    fmt_storage_err("backup_error", err.is_storage_full(), &err)
}

/// Returns `true` when a local SQLite error is transient (busy or storage full)
/// and background lookups/retries should defer instead of treating the lookup as
/// absent or permanently refused.
pub(crate) const fn is_deferrable_port_err(err: &PortError) -> bool {
    matches!(err, PortError::Busy(_) | PortError::StorageFull(_))
}

/// Returns `true` when a repository error is a transient busy or storage-full failure.
pub(crate) const fn is_deferrable_repo_err(err: &RepoError) -> bool {
    matches!(err, RepoError::Storage(inner) if is_deferrable_port_err(inner))
}

/// Returns `true` when a sync error is a transient local busy or storage-full failure.
pub(crate) const fn is_deferrable_sync_err(err: &SyncError) -> bool {
    match err {
        SyncError::Port(inner) => is_deferrable_port_err(inner),
        SyncError::Repo(inner) => is_deferrable_repo_err(inner),
        _ => false,
    }
}

/// Types a request the host could not complete. A response the host received but
/// rejected (over its size limit) fails the same way on every retry, so it is
/// not a transport failure.
pub(crate) const fn host_http_error(message: String, response_rejected: bool) -> PortError {
    if response_rejected {
        PortError::Io(message)
    } else {
        PortError::Network(message)
    }
}
