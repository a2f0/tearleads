//! Typed synchronous client SQLite repositories over [`StoragePort`].
//!
//! Every repository executes synchronously over [`StoragePort`] (using
//! `SAVEPOINT` boundaries and `StoragePort::exec_many` for batched writes) so
//! native hosts (`tearleads-sqlite`), deterministic multi-device simulators,
//! and co-located browser Dedicated Workers share one strictly-typed storage
//! contract with zero SQL duplication.

/// Pending attachment upload and local blob projection repositories.
pub mod attachments;
/// Calendar index ledger and external-content FTS5 item repositories.
pub mod calendar;
/// Monotonic anti-rollback checkpoints (`access_manifest_checkpoints`,
/// `document_purge_checkpoints`, and `principal_policy_checkpoints`).
pub mod checkpoints;
/// Containers, hydration tombstones, verified session roots, superseded
/// bindings, and container delete cascade.
pub mod containers;
/// Documents, projections, and document-container link repositories.
pub mod documents;
/// Durable document checkpoint + tail/queue history and compaction repositories.
pub mod history;
/// Immutable trusted user identity pins and verified device-chain checkpoints.
pub mod identity_pins;
/// Security incidents repository with canonical `incident_v1_<sha256>` IDs.
pub mod incidents;
/// Local outbox intents and local sync notices repositories.
pub mod intents;
/// Immutable organization founders and terminal principal grant retirements.
pub mod org_anchors;
/// External-content FTS5 hybrid search repositories (documents & containers).
pub mod search;
/// Container sync watermarks and document lane revalidation repositories.
pub mod watermarks;

use thiserror::Error;

use crate::ports::{PortError, SqlQuery, SqlQueryResult, SqlRow, SqlValue, StoragePort};
use crate::schema::SchemaError;

/// Domain and persistence errors returned by client SQLite repositories.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum RepoError {
    /// Underlying [`StoragePort`] failure.
    #[error(transparent)]
    Storage(#[from] PortError),
    /// Schema migration or savepoint failure.
    #[error(transparent)]
    Schema(#[from] SchemaError),
    /// Caller provided invalid arguments or violated a repository precondition.
    #[error("invalid repository input: {0}")]
    InvalidInput(String),
    /// Server or caller attempted to move a monotonic checkpoint backward.
    #[error(
        "rollback detected for {scope}: stored {stored_version}, candidate {candidate_version}"
    )]
    RollbackDetected {
        /// Human-readable scope identifier.
        scope: String,
        /// Highest previously verified version/epoch.
        stored_version: i64,
        /// Lower candidate version/epoch that was refused.
        candidate_version: i64,
    },
    /// Conflicting state or identity observed at the same epoch/version or on an
    /// immutable terminal pin.
    #[error("equivocation detected for {scope}: {detail}")]
    EquivocationDetected {
        /// Human-readable scope identifier.
        scope: String,
        /// Description of the conflicting fields.
        detail: String,
    },
    /// Attempted cross-organization write against a principal owned by another org.
    #[error(
        "organization ownership mismatch for {scope}: expected {expected_org}, got {actual_org}"
    )]
    OwnershipMismatch {
        /// Human-readable scope identifier.
        scope: String,
        /// Pinned owning organization id.
        expected_org: String,
        /// Conflicting caller organization id.
        actual_org: String,
    },
    /// Stored SQLite row had an unexpected column type or missing column.
    #[error("corrupt row in {table}.{column}: {detail}")]
    CorruptRow {
        /// Table name.
        table: &'static str,
        /// Column name.
        column: &'static str,
        /// Description of the malformed value.
        detail: String,
    },
}

pub(crate) fn exec_sql<S: StoragePort + ?Sized>(
    storage: &mut S,
    sql: &str,
    bindings: Vec<SqlValue>,
) -> Result<SqlQueryResult, RepoError> {
    Ok(storage.exec(&SqlQuery {
        sql: sql.to_owned(),
        bindings,
    })?)
}

pub(crate) fn run_in_savepoint<S, T, F>(
    storage: &mut S,
    savepoint_name: &str,
    operation: F,
) -> Result<T, RepoError>
where
    S: StoragePort + ?Sized,
    F: FnOnce(&mut S) -> Result<T, RepoError>,
{
    let mut inner_err: Option<RepoError> = None;
    let res = crate::schema::with_savepoint(storage, savepoint_name, |tx| match operation(tx) {
        Ok(val) => Ok(val),
        Err(err) => {
            inner_err = Some(err);
            Err(SchemaError::InvalidInput(
                "repository savepoint rollback".to_owned(),
            ))
        }
    });
    match (res, inner_err) {
        (Ok(val), _) => Ok(val),
        (Err(_), Some(err)) => Err(err),
        (Err(schema_err), None) => Err(RepoError::Schema(schema_err)),
    }
}

pub(crate) fn opt_text_bind(value: Option<&str>) -> SqlValue {
    match value {
        Some(text) => SqlValue::Text(text.to_owned()),
        None => SqlValue::Null,
    }
}

pub(crate) fn opt_i64_bind(value: Option<i64>) -> SqlValue {
    match value {
        Some(n) => SqlValue::Integer(n),
        None => SqlValue::Null,
    }
}

pub(crate) fn req_text(
    row: &SqlRow,
    table: &'static str,
    column: &'static str,
) -> Result<String, RepoError> {
    match row.columns.get(column) {
        Some(SqlValue::Text(s)) => Ok(s.clone()),
        other => Err(RepoError::CorruptRow {
            table,
            column,
            detail: format!("expected TEXT, got {other:?}"),
        }),
    }
}

pub(crate) fn opt_text(
    row: &SqlRow,
    table: &'static str,
    column: &'static str,
) -> Result<Option<String>, RepoError> {
    match row.columns.get(column) {
        None | Some(SqlValue::Null) => Ok(None),
        Some(SqlValue::Text(s)) => Ok(Some(s.clone())),
        other => Err(RepoError::CorruptRow {
            table,
            column,
            detail: format!("expected nullable TEXT, got {other:?}"),
        }),
    }
}

pub(crate) fn req_i64(
    row: &SqlRow,
    table: &'static str,
    column: &'static str,
) -> Result<i64, RepoError> {
    match row.columns.get(column) {
        Some(SqlValue::Integer(n)) => Ok(*n),
        other => Err(RepoError::CorruptRow {
            table,
            column,
            detail: format!("expected INTEGER, got {other:?}"),
        }),
    }
}

pub(crate) fn opt_i64(
    row: &SqlRow,
    table: &'static str,
    column: &'static str,
) -> Result<Option<i64>, RepoError> {
    match row.columns.get(column) {
        None | Some(SqlValue::Null) => Ok(None),
        Some(SqlValue::Integer(n)) => Ok(Some(*n)),
        other => Err(RepoError::CorruptRow {
            table,
            column,
            detail: format!("expected nullable INTEGER, got {other:?}"),
        }),
    }
}

pub(crate) fn req_bool(
    row: &SqlRow,
    table: &'static str,
    column: &'static str,
) -> Result<bool, RepoError> {
    match row.columns.get(column) {
        Some(SqlValue::Integer(0)) => Ok(false),
        Some(SqlValue::Integer(1)) => Ok(true),
        other => Err(RepoError::CorruptRow {
            table,
            column,
            detail: format!("expected INTEGER 0/1, got {other:?}"),
        }),
    }
}
