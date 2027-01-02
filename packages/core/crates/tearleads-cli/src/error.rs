//! Structured CLI errors and POSIX exit-code mapping (`2` for usage/flag
//! errors, `1` for runtime/auth/storage errors).

use tearleads_client::repos::RepoError;
use tearleads_core::CoreError;
use tearleads_engine::backup::EngineBackupError;
use tearleads_engine::seed::SeedError;
use tearleads_engine::sync::SyncError;
use tearleads_host::error::HostError;
use thiserror::Error;

/// Error returned by native Tearleads CLI parsing or command execution.
#[derive(Debug, Error)]
pub(crate) enum CliError {
    /// Invalid CLI flag, argument combination, or missing required operand (exit code 2).
    #[error("{0}")]
    Usage(String),
    /// Native host runtime error (Keychain, store lock, disk I/O, or VFS).
    #[error(transparent)]
    Host(#[from] HostError),
    /// Core identity or cryptographic error.
    #[error(transparent)]
    Core(#[from] CoreError),
    /// Sync protocol or authentication error.
    #[error(transparent)]
    Sync(#[from] SyncError),
    /// Local `.tbu` v19 backup export/restore error.
    #[error(transparent)]
    Backup(#[from] EngineBackupError),
    /// Continuity seeding, verification, or refusal-fixture error.
    #[error(transparent)]
    Seed(#[from] SeedError),
    /// SQLite repository error.
    #[error(transparent)]
    Repo(#[from] RepoError),
    /// Standard I/O error.
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    /// General command execution refusal or validation failure.
    #[error("{0}")]
    Runtime(String),
}

impl CliError {
    /// A [`Usage`](Self::Usage) error.
    pub(crate) fn usage(message: impl Into<String>) -> Self {
        Self::Usage(message.into())
    }

    /// A [`Runtime`](Self::Runtime) error with the text of `err`.
    pub(crate) fn runtime(err: impl std::fmt::Display) -> Self {
        Self::Runtime(err.to_string())
    }

    /// Standard POSIX exit code (`2` for CLI usage mistakes, `1` otherwise).
    #[must_use]
    pub(crate) const fn exit_code(&self) -> u8 {
        match self {
            Self::Usage(_) => 2,
            _ => 1,
        }
    }
}
