//! Public command, batch, and snapshot types for [`super::StorageSession`].

use crate::ports::SqlValue;

/// One checkpoint record stored in `engine_checkpoints`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckpointEntry {
    /// Unique checkpoint identifier.
    pub key: String,
    /// Serialized checkpoint value.
    pub value_text: String,
    /// Monotonic checkpoint version.
    pub version: i64,
    /// Last-updated Unix epoch milliseconds.
    pub updated_at_ms: i64,
}

/// Coarse `ViewModel` snapshot returned to main-thread tabs after a command.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckpointsSnapshot {
    /// Session revision at which this snapshot was captured.
    pub revision: u64,
    /// Ordered checkpoint entries matching the query.
    pub entries: Vec<CheckpointEntry>,
    /// Number of entries in this snapshot.
    pub total_count: u64,
}

/// Coarse domain command executed by [`super::StorageSession`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StorageCommand {
    /// Idempotently creates the engine checkpoint schema and reads back the
    /// initial snapshot via a two-batch trampoline (`DDL -> SELECT`).
    EnsureEngineSchema,
    /// Atomically upserts `entries` with a single prepared statement and reads
    /// back the updated snapshot in one SQLite transaction.
    UpsertCheckpointsBatch {
        /// Entries to upsert atomically.
        entries: Vec<CheckpointEntry>,
    },
    /// Reads a sorted checkpoint snapshot filtered by optional `key_prefix`.
    QueryCheckpointsSnapshot {
        /// Optional prefix filter; empty returns every checkpoint.
        key_prefix: String,
    },
    /// Atomically deletes one checkpoint by `key` and returns the updated
    /// snapshot.
    DeleteCheckpoint {
        /// Checkpoint key to delete.
        key: String,
    },
}

/// One SQL query or multi-row prepared statement batch inside a
/// [`SqlBatchRequest`].
#[derive(Debug, Clone, PartialEq)]
pub struct SqlBatchQuery {
    /// SQL text to prepare/execute.
    pub sql: String,
    /// Positional bindings for single-shot execution (when `batch_bindings` is empty).
    pub bindings: Vec<SqlValue>,
    /// Optional multi-row parameter sets for write-only DML executed against a
    /// single prepared statement (`rows` in the corresponding
    /// [`SqlBatchQueryResult`] are omitted; only `rows_affected` is populated).
    pub batch_bindings: Vec<Vec<SqlValue>>,
}

impl SqlBatchQuery {
    pub(super) fn single(sql: &str, bindings: Vec<SqlValue>) -> Self {
        Self {
            sql: sql.to_owned(),
            bindings,
            batch_bindings: Vec::new(),
        }
    }

    /// Creates a write-only multi-row prepared batch query (returns `rows_affected`
    /// only, never row payloads).
    pub(super) fn many(sql: &str, batch_bindings: Vec<Vec<SqlValue>>) -> Self {
        Self {
            sql: sql.to_owned(),
            bindings: Vec::new(),
            batch_bindings,
        }
    }
}

/// Columnar result for one [`SqlBatchQuery`].
#[derive(Debug, Clone, PartialEq, Default)]
pub struct SqlBatchQueryResult {
    /// Column names emitted once per query result.
    pub column_names: Vec<String>,
    /// Positional row values aligned with `column_names`.
    pub rows: Vec<Vec<SqlValue>>,
    /// Number of rows modified by a write statement.
    pub rows_affected: u64,
}

/// Synchronous SQL batch emitted by [`super::StorageSession`] for the host to run.
#[derive(Debug, Clone, PartialEq)]
pub struct SqlBatchRequest {
    /// Monotonic correlation identifier echoed in [`SqlBatchOutcome`].
    pub batch_id: u64,
    /// Whether the host must wrap `queries` in `BEGIN ... COMMIT` / `ROLLBACK`.
    pub transactional: bool,
    /// Ordered SQL statements to run synchronously.
    pub queries: Vec<SqlBatchQuery>,
}

/// Outcome returned by the host after synchronously running a
/// [`SqlBatchRequest`].
#[derive(Debug, Clone, PartialEq)]
pub struct SqlBatchOutcome {
    /// Correlation identifier matching [`SqlBatchRequest::batch_id`].
    pub batch_id: u64,
    /// `true` when every statement (and commit, if transactional) succeeded.
    pub ok: bool,
    /// Per-query results in `queries` order when `ok` is `true`.
    pub results: Vec<SqlBatchQueryResult>,
    /// Failure description when `ok` is `false`.
    pub error_message: String,
}

/// Completed coarse command result returned by [`super::StorageSession`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StorageCommandOutput {
    /// Current session revision after the command completed.
    pub revision: u64,
    /// Named slices invalidated by this command (empty for read-only queries).
    pub dirty_slices: Vec<String>,
    /// Resulting coarse `ViewModel` snapshot.
    pub snapshot: CheckpointsSnapshot,
}

/// One Sans-I/O step returned by [`super::StorageSession::begin_command`] or
/// [`super::StorageSession::resume_command`].
#[derive(Debug, Clone, PartialEq)]
pub enum StorageCommandStep {
    /// Host must run `sql_batch` synchronously and feed its outcome into
    /// [`super::StorageSession::resume_command`].
    NeedSql {
        /// Current session revision (not yet bumped for an in-flight write).
        revision: u64,
        /// Batch of SQL queries to execute synchronously.
        sql_batch: SqlBatchRequest,
    },
    /// Command completed cleanly.
    Completed(StorageCommandOutput),
    /// Command failed (for example, SQLite reported an error and rolled back,
    /// leaving durable state and revision unchanged, or the host returned a
    /// malformed outcome shape); the session is back in `Idle` with its last
    /// observed `revision`.
    Failed {
        /// Unchanged session revision.
        revision: u64,
        /// Human-readable error detail.
        error_message: String,
    },
}
