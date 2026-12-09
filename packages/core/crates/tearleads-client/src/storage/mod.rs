//! Sans-I/O co-located storage session step driver.
//!
//! Drives coarse domain commands through explicit [`SqlBatchRequest`] steps so
//! a browser Dedicated Worker can co-locate `tearleads-client` WASM and
//! `sqlite3.wasm` (`opfs-sahpool`) and run entire multi-statement transactions
//! synchronously with zero per-statement `postMessage`, zero `await`, zero
//! `TransactionLease`, and zero WASM host imports.
//!
//! Session `revision` is stored durably inside SQLite (`engine_meta`) and
//! incremented inside the same `BEGIN ... COMMIT` transaction as each write, so
//! reopen and multi-tab leader failover preserve strict monotonic revisions
//! with zero drift between durable state and reported revisions.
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

use port_exec::{
    BUMP_ENGINE_REVISION_SQL, CREATE_ENGINE_CHECKPOINTS_TABLE_SQL, CREATE_ENGINE_META_TABLE_SQL,
    DELETE_ENGINE_CHECKPOINT_SQL, SEED_ENGINE_REVISION_SQL, SELECT_ALL_CHECKPOINTS_SQL,
    SELECT_ENGINE_REVISION_SQL, SELECT_PREFIX_BOUNDED_CHECKPOINTS_SQL,
    SELECT_PREFIX_UNBOUNDED_CHECKPOINTS_SQL, UPSERT_ENGINE_CHECKPOINT_SQL,
};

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

#[derive(Debug, Clone, PartialEq, Eq)]
enum CommandContinuation {
    EnsureSchemaReadback,
    FinishSnapshot {
        dirty_slices: Vec<String>,
        revision_result_index: usize,
        snapshot_result_index: usize,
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
    /// Creates a fresh idle session with cached revision `0` (synced from
    /// SQLite `engine_meta` on the first command).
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

    /// Last durable revision observed from SQLite `engine_meta`.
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
            SqlBatchQuery::single(CREATE_ENGINE_META_TABLE_SQL, Vec::new()),
            SqlBatchQuery::single(SEED_ENGINE_REVISION_SQL, Vec::new()),
            SqlBatchQuery::single(CREATE_ENGINE_CHECKPOINTS_TABLE_SQL, Vec::new()),
        ];
        self.emit_sql_batch(true, queries, CommandContinuation::EnsureSchemaReadback)
    }

    fn begin_upsert_batch(
        &mut self,
        entries: Vec<CheckpointEntry>,
    ) -> Result<StorageCommandStep, ClientError> {
        port_exec::validate_checkpoint_batch(&entries)?;
        if entries.is_empty() {
            let queries = vec![
                SqlBatchQuery::single(SELECT_ENGINE_REVISION_SQL, Vec::new()),
                SqlBatchQuery::single(SELECT_ALL_CHECKPOINTS_SQL, Vec::new()),
            ];
            return Ok(self.emit_sql_batch(
                false,
                queries,
                CommandContinuation::FinishSnapshot {
                    dirty_slices: Vec::new(),
                    revision_result_index: 0,
                    snapshot_result_index: 1,
                    expected_results: 2,
                },
            ));
        }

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
        let queries = vec![
            SqlBatchQuery::many(UPSERT_ENGINE_CHECKPOINT_SQL, batch_bindings),
            SqlBatchQuery::single(BUMP_ENGINE_REVISION_SQL, Vec::new()),
            SqlBatchQuery::single(SELECT_ENGINE_REVISION_SQL, Vec::new()),
            SqlBatchQuery::single(SELECT_ALL_CHECKPOINTS_SQL, Vec::new()),
        ];
        Ok(self.emit_sql_batch(
            true,
            queries,
            CommandContinuation::FinishSnapshot {
                dirty_slices: vec![CHECKPOINTS_SLICE.to_owned()],
                revision_result_index: 2,
                snapshot_result_index: 3,
                expected_results: 4,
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
        let select_query = if key_prefix.is_empty() {
            SqlBatchQuery::single(SELECT_ALL_CHECKPOINTS_SQL, Vec::new())
        } else if let Some(upper_bound) = port_exec::prefix_exclusive_upper_bound(&key_prefix) {
            SqlBatchQuery::single(
                SELECT_PREFIX_BOUNDED_CHECKPOINTS_SQL,
                vec![SqlValue::Text(key_prefix), SqlValue::Text(upper_bound)],
            )
        } else {
            SqlBatchQuery::single(
                SELECT_PREFIX_UNBOUNDED_CHECKPOINTS_SQL,
                vec![SqlValue::Text(key_prefix)],
            )
        };
        Ok(self.emit_sql_batch(
            false,
            vec![
                SqlBatchQuery::single(SELECT_ENGINE_REVISION_SQL, Vec::new()),
                select_query,
            ],
            CommandContinuation::FinishSnapshot {
                dirty_slices: Vec::new(),
                revision_result_index: 0,
                snapshot_result_index: 1,
                expected_results: 2,
            },
        ))
    }

    fn begin_delete_checkpoint(&mut self, key: String) -> Result<StorageCommandStep, ClientError> {
        port_exec::validate_checkpoint_key(&key)?;
        let queries = vec![
            SqlBatchQuery::single(DELETE_ENGINE_CHECKPOINT_SQL, vec![SqlValue::Text(key)]),
            SqlBatchQuery::single(BUMP_ENGINE_REVISION_SQL, Vec::new()),
            SqlBatchQuery::single(SELECT_ENGINE_REVISION_SQL, Vec::new()),
            SqlBatchQuery::single(SELECT_ALL_CHECKPOINTS_SQL, Vec::new()),
        ];
        Ok(self.emit_sql_batch(
            true,
            queries,
            CommandContinuation::FinishSnapshot {
                dirty_slices: vec![CHECKPOINTS_SLICE.to_owned()],
                revision_result_index: 2,
                snapshot_result_index: 3,
                expected_results: 4,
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
                dirty_slices,
                revision_result_index,
                snapshot_result_index,
                expected_results,
            } => Ok(self.finish_snapshot(
                &outcome.results,
                dirty_slices,
                revision_result_index,
                snapshot_result_index,
                expected_results,
            )),
        }
    }

    fn resume_ensure_schema_readback(
        &mut self,
        results: &[SqlBatchQueryResult],
    ) -> StorageCommandStep {
        if results.len() != 3 {
            self.phase = SessionPhase::Idle;
            return StorageCommandStep::Failed {
                revision: self.revision,
                error_message: format!(
                    "schema DDL batch returned {} results; expected 3",
                    results.len()
                ),
            };
        }
        self.emit_sql_batch(
            false,
            vec![
                SqlBatchQuery::single(SELECT_ENGINE_REVISION_SQL, Vec::new()),
                SqlBatchQuery::single(SELECT_ALL_CHECKPOINTS_SQL, Vec::new()),
            ],
            CommandContinuation::FinishSnapshot {
                dirty_slices: vec![SCHEMA_SLICE.to_owned()],
                revision_result_index: 0,
                snapshot_result_index: 1,
                expected_results: 2,
            },
        )
    }

    fn finish_snapshot(
        &mut self,
        results: &[SqlBatchQueryResult],
        dirty_slices: Vec<String>,
        revision_result_index: usize,
        snapshot_result_index: usize,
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
        let Some(rev_result) = results.get(revision_result_index) else {
            return StorageCommandStep::Failed {
                revision: self.revision,
                error_message: format!(
                    "missing SQL revision result at index {revision_result_index}"
                ),
            };
        };
        let durable_revision = match port_exec::parse_durable_revision(rev_result) {
            Ok(rev) => rev,
            Err(message) => {
                return StorageCommandStep::Failed {
                    revision: self.revision,
                    error_message: message,
                };
            }
        };
        let Some(select_result) = results.get(snapshot_result_index) else {
            return StorageCommandStep::Failed {
                revision: self.revision,
                error_message: format!("missing SQL result at index {snapshot_result_index}"),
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
        self.revision = self.revision.max(durable_revision);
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
