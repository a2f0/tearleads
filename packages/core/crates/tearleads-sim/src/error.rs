//! Structured error types for the deterministic Tearleads sync simulator.

use tearleads_client::ports::PortError;
use tearleads_client::repos::RepoError;
use tearleads_client::schema::SchemaError;
use tearleads_engine::sync::SyncError;
use tearleads_sqlite::NativeSqliteError;

/// Error returned by simulation setup, stepping, or invariant verification.
#[derive(Debug, thiserror::Error)]
pub enum SimError {
    /// Engine sync error surfaced during a simulated operation.
    #[error("sync error: {0}")]
    Sync(#[from] SyncError),
    /// Repository error during SQLite inspection or setup.
    #[error("repo error: {0}")]
    Repo(#[from] RepoError),
    /// Port error on storage, HTTP, WebSocket, or RNG.
    #[error("port error: {0}")]
    Port(#[from] PortError),
    /// Native SQLite open/exec failure.
    #[error("sqlite error: {0}")]
    Sqlite(#[from] NativeSqliteError),
    /// Schema migration failure.
    #[error("schema error: {0}")]
    Schema(#[from] SchemaError),
    /// Simulated filesystem or temporary directory I/O error.
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    /// Simulator configuration or internal consistency failure.
    #[error("sim error: {0}")]
    Internal(String),
    /// A scenario sent requests outside its [`crate::RequestBudget`].
    #[error("request budget exceeded: {0}")]
    RequestBudget(String),
    /// TLA+ safety invariant violation detected on production Rust state.
    #[error("invariant violation [{invariant}]: {detail}")]
    InvariantViolation {
        /// Name of the TLA+ model / invariant that failed.
        invariant: &'static str,
        /// Concrete diagnostic detailing the counterexample state.
        detail: String,
    },
}
