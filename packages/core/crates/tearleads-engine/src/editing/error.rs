//! Typed error model for interactive CRDT document editing sessions,
//! history timeline replay/verification/blame, lazy index backfill, and local
//! changes of folders.

use tearleads_client::ports::PortError;
use tearleads_client::repos::RepoError;
use thiserror::Error;

use crate::crdt::EngineCrdtError;
use crate::sync::SyncError;

/// Unified error returned by `tearleads_engine::editing` workflows.
#[derive(Debug, Error)]
pub enum EditingError {
    /// Underlying Loro CRDT runtime error.
    #[error("CRDT error: {0}")]
    Crdt(#[from] EngineCrdtError),
    /// SQLite repository error.
    #[error("repository error: {0}")]
    Repo(#[from] RepoError),
    /// Sync/reconstruction helper error.
    #[error("sync error: {0}")]
    Sync(#[from] SyncError),
    /// Random number generator or port failure.
    #[error("port error: {0}")]
    Port(#[from] PortError),
    /// Target document record does not exist in storage.
    #[error("document '{0}' not found")]
    DocumentNotFound(String),
    /// Target interactive document session is not currently open.
    #[error("document session '{0}' is not open")]
    SessionNotOpen(String),
    /// Target container does not exist in storage.
    #[error("container '{0}' not found")]
    ContainerNotFound(String),
    /// Caller does not hold write/admin access on the target record.
    #[error("read-only access on '{0}'")]
    ReadOnlyAccess(String),
    /// Open session was relinked to another local record and transitioned read-only.
    #[error("document session '{0}' was relinked elsewhere and is read-only")]
    RelinkedElsewhere(String),
    /// Document is terminally marked `remotely_purged` and refuses writes.
    #[error("document '{0}' was remotely purged and is read-only")]
    RemotelyPurged(String),
    /// Invalid caller parameter or out-of-bounds edit coordinate.
    #[error("invalid editing input: {0}")]
    InvalidInput(String),
    /// Requested history stop index is out of range.
    #[error("history stop {index} is out of range (stops={total})")]
    HistoryStopOutOfRange {
        /// Requested stop index.
        index: isize,
        /// Total available stops.
        total: usize,
    },
    /// Document history dependency graph unexpectedly contained a cycle.
    #[error("document history has a dependency cycle")]
    HistoryDependencyCycle,
    /// Candidate primary document is missing, unhydrated, or not linked to the container.
    #[error("primary document '{document_id}' is not hydrated in container '{container_id}'")]
    PrimaryDocumentUnavailable {
        /// Target container identifier.
        container_id: String,
        /// Requested server document identifier.
        document_id: String,
    },
}

impl tearleads_client::repos::SavepointError for EditingError {
    fn is_storage_full(&self) -> bool {
        Self::is_storage_full(self)
    }
}

impl EditingError {
    /// Returns `true` when this error stems from exhausted local disk space or
    /// browser storage quota.
    #[must_use]
    pub fn is_storage_full(&self) -> bool {
        match self {
            Self::Repo(err) => err.is_storage_full(),
            Self::Sync(err) => err.is_storage_full(),
            Self::Port(err) => err.is_storage_full(),
            _ => false,
        }
    }
}
