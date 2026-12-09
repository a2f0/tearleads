//! Sans-I/O co-located storage session step driver.
//!
//! Drives coarse domain commands through explicit [`SqlBatchRequest`] steps so
//! a browser Dedicated Worker can co-locate `tearleads-client` WASM and
//! `sqlite3.wasm` (`opfs-sahpool`) and run entire multi-statement transactions
//! synchronously with zero per-statement `postMessage`, zero `await`, zero
//! `TransactionLease`, and zero WASM host imports.
//!
//! Batched writes emit a single SQL template with `batch_bindings` so the
//! co-located worker prepares the SQLite statement once and loops in-worker,
//! and query results use columnar headers (`column_names` once + positional
//! row arrays) to avoid per-row map allocations across the WASM boundary.
//!
//! Native hosts run the exact same [`StorageSession`] state machine directly
//! in-process against any [`StoragePort`] (such as `tearleads-sqlite`'s
//! `NativeSqliteConnection`) via [`StorageSession::execute_on_storage_port`].

mod port_exec;
mod registry;
#[cfg(test)]
mod tests;
mod types;

pub(crate) use registry::with_global_storage_registry;
pub use registry::{MAX_SCOPE_KEY_LEN, MAX_STORAGE_SESSIONS, StorageSessionRegistry};
pub use types::{
    CheckpointEntry, CheckpointsSnapshot, SqlBatchOutcome, SqlBatchQuery, SqlBatchQueryResult,
    SqlBatchRequest, StorageCommand, StorageCommandOutput, StorageCommandStep,
};

use crate::ClientError;
use crate::ports::{SqlValue, StoragePort};

/// Maximum entries permitted in one [`StorageCommand::UpsertCheckpointsBatch`].
pub const MAX_CHECKPOINT_BATCH_LEN: usize = 10_000;

/// Maximum byte length of a checkpoint key or prefix.
pub const MAX_CHECKPOINT_KEY_LEN: usize = 256;

/// Maximum byte length of a checkpoint `value_text` payload.
pub const MAX_CHECKPOINT_VALUE_LEN: usize = 65_536;

/// Maximum trampoline iterations permitted for one command.
pub const MAX_TRAMPOLINE_STEPS: usize = 16;

/// Slice identifier invalidated when engine schema changes.
pub const SCHEMA_SLICE: &str = "schema";

/// Slice identifier invalidated when engine checkpoints change.
pub const CHECKPOINTS_SLICE: &str = "checkpoints";

const CREATE_ENGINE_CHECKPOINTS_TABLE_SQL: &str = "\
CREATE TABLE IF NOT EXISTS engine_checkpoints (\
  checkpoint_key TEXT PRIMARY KEY NOT NULL,\
  value_text TEXT NOT NULL,\
  version INTEGER NOT NULL,\
  updated_at_ms INTEGER NOT NULL\
)";

const CREATE_ENGINE_CHECKPOINTS_INDEX_SQL: &str = "\
CREATE INDEX IF NOT EXISTS idx_engine_checkpoints_updated_at \
ON engine_checkpoints (updated_at_ms)";

const UPSERT_ENGINE_CHECKPOINT_SQL: &str = "\
INSERT INTO engine_checkpoints (checkpoint_key, value_text, version, updated_at_ms) \
VALUES (?1, ?2, ?3, ?4) \
ON CONFLICT(checkpoint_key) DO UPDATE SET \
  value_text = excluded.value_text, \
  version = excluded.version, \
  updated_at_ms = excluded.updated_at_ms";

const DELETE_ENGINE_CHECKPOINT_SQL: &str =
    "DELETE FROM engine_checkpoints WHERE checkpoint_key = ?1";

const SELECT_ALL_CHECKPOINTS_SQL: &str = "\
SELECT checkpoint_key, value_text, version, updated_at_ms \
FROM engine_checkpoints \
ORDER BY checkpoint_key ASC";

const SELECT_PREFIX_CHECKPOINTS_SQL: &str = "\
SELECT checkpoint_key, value_text, version, updated_at_ms \
FROM engine_checkpoints \
WHERE substr(checkpoint_key, 1, length(?1)) = ?1 \
ORDER BY checkpoint_key ASC";

#[derive(Debug, Clone, PartialEq, Eq)]
enum CommandContinuation {
    EnsureSchemaReadback,
    FinishSnapshot {
        bump_revision: bool,
        dirty_slices: Vec<String>,
        result_index: usize,
        expected_results: usize,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum SessionPhase {
    Idle,
    AwaitingSql {
        batch_id: u64,
        continuation: CommandContinuation,
    },
}

/// Explicit Sans-I/O storage session state machine.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StorageSession {
    id: u64,
    scope_key: String,
    revision: u64,
    next_batch_id: u64,
    phase: SessionPhase,
}

impl StorageSession {
    /// Creates a fresh idle session at revision `0`.
    #[must_use]
    pub const fn new(id: u64, scope_key: String) -> Self {
        Self {
            id,
            scope_key,
            revision: 0,
            next_batch_id: 0,
            phase: SessionPhase::Idle,
        }
    }

    /// Session identifier allocated by [`StorageSessionRegistry`].
    #[must_use]
    pub const fn id(&self) -> u64 {
        self.id
    }

    /// Immutable scope key that owns this session.
    #[must_use]
    pub fn scope_key(&self) -> &str {
        &self.scope_key
    }

    /// Current monotonic committed revision.
    #[must_use]
    pub const fn revision(&self) -> u64 {
        self.revision
    }

    /// Returns `true` when no SQL batch is currently awaiting completion.
    #[must_use]
    pub const fn is_idle(&self) -> bool {
        matches!(self.phase, SessionPhase::Idle)
    }

    /// Begins one coarse [`StorageCommand`] and returns its first Sans-I/O step.
    ///
    /// # Errors
    /// Returns [`ClientError::InvalidArgument`] when another command is already
    /// awaiting SQL or when command inputs fail validation.
    pub fn begin_command(
        &mut self,
        command: StorageCommand,
    ) -> Result<StorageCommandStep, ClientError> {
        if !matches!(self.phase, SessionPhase::Idle) {
            return Err(ClientError::InvalidArgument(
                "storage session already has an in-flight SQL batch".to_owned(),
            ));
        }

        match command {
            StorageCommand::EnsureEngineSchema => Ok(self.begin_ensure_schema()),
            StorageCommand::UpsertCheckpointsBatch { entries } => self.begin_upsert_batch(entries),
            StorageCommand::QueryCheckpointsSnapshot { key_prefix } => {
                self.begin_query_snapshot(key_prefix)
            }
            StorageCommand::DeleteCheckpoint { key } => self.begin_delete_checkpoint(key),
        }
    }

    fn begin_ensure_schema(&mut self) -> StorageCommandStep {
        let queries = vec![
            SqlBatchQuery::single(CREATE_ENGINE_CHECKPOINTS_TABLE_SQL, Vec::new()),
            SqlBatchQuery::single(CREATE_ENGINE_CHECKPOINTS_INDEX_SQL, Vec::new()),
        ];
        self.emit_sql_batch(true, queries, CommandContinuation::EnsureSchemaReadback)
    }

    fn begin_upsert_batch(
        &mut self,
        entries: Vec<CheckpointEntry>,
    ) -> Result<StorageCommandStep, ClientError> {
        port_exec::validate_checkpoint_batch(&entries)?;
        let mut queries = Vec::with_capacity(2);
        if !entries.is_empty() {
            let batch_bindings: Vec<Vec<SqlValue>> = entries
                .into_iter()
                .map(|entry| {
                    vec![
                        SqlValue::Text(entry.key),
                        SqlValue::Text(entry.value_text),
                        SqlValue::Integer(entry.version),
                        SqlValue::Integer(entry.updated_at_ms),
                    ]
                })
                .collect();
            queries.push(SqlBatchQuery::many(
                UPSERT_ENGINE_CHECKPOINT_SQL,
                batch_bindings,
            ));
        }
        let result_index = queries.len();
        queries.push(SqlBatchQuery::single(
            SELECT_ALL_CHECKPOINTS_SQL,
            Vec::new(),
        ));
        let expected_results = queries.len();
        Ok(self.emit_sql_batch(
            true,
            queries,
            CommandContinuation::FinishSnapshot {
                bump_revision: true,
                dirty_slices: vec![CHECKPOINTS_SLICE.to_owned()],
                result_index,
                expected_results,
            },
        ))
    }

    fn begin_query_snapshot(
        &mut self,
        key_prefix: String,
    ) -> Result<StorageCommandStep, ClientError> {
        if key_prefix.len() > MAX_CHECKPOINT_KEY_LEN {
            return Err(ClientError::InvalidArgument(format!(
                "key_prefix exceeds maximum length of {MAX_CHECKPOINT_KEY_LEN} bytes"
            )));
        }
        let query = if key_prefix.is_empty() {
            SqlBatchQuery::single(SELECT_ALL_CHECKPOINTS_SQL, Vec::new())
        } else {
            SqlBatchQuery::single(
                SELECT_PREFIX_CHECKPOINTS_SQL,
                vec![SqlValue::Text(key_prefix)],
            )
        };
        Ok(self.emit_sql_batch(
            false,
            vec![query],
            CommandContinuation::FinishSnapshot {
                bump_revision: false,
                dirty_slices: Vec::new(),
                result_index: 0,
                expected_results: 1,
            },
        ))
    }

    fn begin_delete_checkpoint(&mut self, key: String) -> Result<StorageCommandStep, ClientError> {
        port_exec::validate_checkpoint_key(&key)?;
        let queries = vec![
            SqlBatchQuery::single(DELETE_ENGINE_CHECKPOINT_SQL, vec![SqlValue::Text(key)]),
            SqlBatchQuery::single(SELECT_ALL_CHECKPOINTS_SQL, Vec::new()),
        ];
        Ok(self.emit_sql_batch(
            true,
            queries,
            CommandContinuation::FinishSnapshot {
                bump_revision: true,
                dirty_slices: vec![CHECKPOINTS_SLICE.to_owned()],
                result_index: 1,
                expected_results: 2,
            },
        ))
    }

    /// Feeds the host's synchronous [`SqlBatchOutcome`] back into the active
    /// command and returns the next step.
    ///
    /// # Errors
    /// Returns [`ClientError::InvalidArgument`] when the session is `Idle` or
    /// when `outcome.batch_id` does not match the awaited batch.
    pub fn resume_command(
        &mut self,
        outcome: SqlBatchOutcome,
    ) -> Result<StorageCommandStep, ClientError> {
        let (expected_batch_id, continuation) = match &self.phase {
            SessionPhase::Idle => {
                return Err(ClientError::InvalidArgument(
                    "storage session is idle and not awaiting a SQL batch".to_owned(),
                ));
            }
            SessionPhase::AwaitingSql {
                batch_id,
                continuation,
            } => (*batch_id, continuation.clone()),
        };

        if outcome.batch_id != expected_batch_id {
            return Err(ClientError::InvalidArgument(format!(
                "unexpected sql batch_id {}: expected {expected_batch_id}",
                outcome.batch_id
            )));
        }

        if !outcome.ok {
            self.phase = SessionPhase::Idle;
            let error_message = if outcome.error_message.trim().is_empty() {
                "SQL batch execution failed".to_owned()
            } else {
                outcome.error_message
            };
            return Ok(StorageCommandStep::Failed {
                revision: self.revision,
                error_message,
            });
        }

        match continuation {
            CommandContinuation::EnsureSchemaReadback => {
                Ok(self.resume_ensure_schema_readback(&outcome.results))
            }
            CommandContinuation::FinishSnapshot {
                bump_revision,
                dirty_slices,
                result_index,
                expected_results,
            } => Ok(self.finish_snapshot(
                &outcome.results,
                bump_revision,
                dirty_slices,
                result_index,
                expected_results,
            )),
        }
    }

    fn resume_ensure_schema_readback(
        &mut self,
        results: &[SqlBatchQueryResult],
    ) -> StorageCommandStep {
        if results.len() != 2 {
            self.phase = SessionPhase::Idle;
            return StorageCommandStep::Failed {
                revision: self.revision,
                error_message: format!(
                    "schema DDL batch returned {} results; expected 2",
                    results.len()
                ),
            };
        }
        self.emit_sql_batch(
            false,
            vec![SqlBatchQuery::single(
                SELECT_ALL_CHECKPOINTS_SQL,
                Vec::new(),
            )],
            CommandContinuation::FinishSnapshot {
                bump_revision: true,
                dirty_slices: vec![SCHEMA_SLICE.to_owned(), CHECKPOINTS_SLICE.to_owned()],
                result_index: 0,
                expected_results: 1,
            },
        )
    }

    fn finish_snapshot(
        &mut self,
        results: &[SqlBatchQueryResult],
        bump_revision: bool,
        dirty_slices: Vec<String>,
        result_index: usize,
        expected_results: usize,
    ) -> StorageCommandStep {
        self.phase = SessionPhase::Idle;
        if results.len() != expected_results {
            return StorageCommandStep::Failed {
                revision: self.revision,
                error_message: format!(
                    "SQL batch returned {} results; expected {expected_results}",
                    results.len()
                ),
            };
        }
        let Some(select_result) = results.get(result_index) else {
            return StorageCommandStep::Failed {
                revision: self.revision,
                error_message: format!("missing SQL result at index {result_index}"),
            };
        };
        let entries = match port_exec::parse_checkpoint_rows(select_result) {
            Ok(entries) => entries,
            Err(message) => {
                return StorageCommandStep::Failed {
                    revision: self.revision,
                    error_message: message,
                };
            }
        };
        if bump_revision {
            self.revision = self.revision.saturating_add(1);
        }
        let total_count = u64::try_from(entries.len()).unwrap_or(u64::MAX);
        StorageCommandStep::Completed(StorageCommandOutput {
            revision: self.revision,
            dirty_slices,
            snapshot: CheckpointsSnapshot {
                revision: self.revision,
                entries,
                total_count,
            },
        })
    }

    /// Executes `command` synchronously to completion directly against a native
    /// [`StoragePort`] implementation (for example `NativeSqliteConnection`).
    ///
    /// # Errors
    /// Returns [`ClientError::InvalidArgument`] if command validation fails,
    /// the storage backend reports an error, or the trampoline exceeds
    /// [`MAX_TRAMPOLINE_STEPS`].
    pub fn execute_on_storage_port<S: StoragePort>(
        &mut self,
        storage: &mut S,
        command: StorageCommand,
    ) -> Result<StorageCommandOutput, ClientError> {
        let mut step = self.begin_command(command)?;
        for _ in 0..MAX_TRAMPOLINE_STEPS {
            match step {
                StorageCommandStep::Completed(output) => return Ok(output),
                StorageCommandStep::Failed { error_message, .. } => {
                    return Err(ClientError::InvalidArgument(error_message));
                }
                StorageCommandStep::NeedSql { sql_batch, .. } => {
                    let outcome = port_exec::execute_batch_on_storage_port(storage, &sql_batch);
                    step = self.resume_command(outcome)?;
                }
            }
        }
        self.phase = SessionPhase::Idle;
        Err(ClientError::InvalidArgument(format!(
            "storage command exceeded maximum trampoline steps ({MAX_TRAMPOLINE_STEPS})"
        )))
    }

    fn emit_sql_batch(
        &mut self,
        transactional: bool,
        queries: Vec<SqlBatchQuery>,
        continuation: CommandContinuation,
    ) -> StorageCommandStep {
        self.next_batch_id = self.next_batch_id.saturating_add(1);
        let batch_id = self.next_batch_id;
        self.phase = SessionPhase::AwaitingSql {
            batch_id,
            continuation,
        };
        StorageCommandStep::NeedSql {
            revision: self.revision,
            sql_batch: SqlBatchRequest {
                batch_id,
                transactional,
                queries,
            },
        }
    }
}
