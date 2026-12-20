//! Typed synchronous client SQLite repositories over [`StoragePort`].
//!
//! Every repository executes synchronously over [`StoragePort`] (using
//! `SAVEPOINT` boundaries and `StoragePort::exec_many` for batched writes) so
//! native hosts (`tearleads-sqlite`), deterministic multi-device simulators,
//! and co-located browser Dedicated Workers share one strictly-typed storage
//! contract with zero SQL duplication.

/// Pending attachment upload and local blob projection repositories.
pub mod attachments;
/// Device-local thumbnail outcomes for local blobs.
pub mod blob_thumbnails;
/// Calendar index ledger and external-content FTS5 item repositories.
pub mod calendar;
mod checkpoint_decisions;
/// Monotonic anti-rollback checkpoints (`access_manifest_checkpoints`,
/// `document_purge_checkpoints`, and `principal_policy_checkpoints`).
pub mod checkpoints;
/// Local container and document effective-access derivation and propagation.
pub mod container_access;
mod container_access_docs;
/// Container hierarchy invariants (cycle freedom, org scope, and depth limits).
pub mod container_hierarchy;
/// Which organization this device has an object in, also once a folder's row is gone.
pub mod container_organization;
/// Container tombstone holds, metadata revalidations, and dormant metadata sweeps.
pub mod container_reconcile;
/// Removed folders that a listing has named again.
pub mod container_restorations;
/// Roles that listings claim for folders, and their proof by signed heads.
pub mod container_roles;
/// Containers, hydration tombstones, verified session roots, superseded
/// bindings, and container delete/quarantine cascades.
pub mod containers;
mod containers_removal;
/// User device enrollments and pending personal-org key-epoch rotations.
pub mod device_enrollments;
mod document_avatar_projection;
mod document_create_targets;
/// Document discovery sequence, pending discoveries, heads, and listing revalidations.
pub mod document_discovery;
mod document_discovery_heads;
mod document_loro;
mod document_projections;
/// Document Loro windows/isolation, intent link targets, orphan blobs, and attachment sightings.
pub mod document_runtime;
mod document_writes;
/// Documents, projections, and document-container link repositories.
pub mod documents;
mod dormant_metadata;
/// Records of permanent deletions that contradict what this device verified.
pub mod false_deletions;
/// Durable document checkpoint + tail/queue history and compaction repositories.
pub mod history;
mod history_queries;
mod history_types;
/// Immutable trusted user identity pins and verified device-chain checkpoints.
pub mod identity_pins;
/// Security incidents repository with canonical `incident_v1_<sha256>` IDs.
pub mod incidents;
mod intent_create_ops;
/// CAS settlement, error/hold updates, move abandonment, and blocked-create discard for `local_intents`.
pub mod intent_ops;
/// Local outbox intents and local sync notices repositories.
pub mod intents;
/// Immutable organization founders and terminal principal grant retirements.
pub mod org_anchors;
mod org_data_usage;
/// Organization provisioning attempts, sync pause/resume state, and data usage snapshots.
pub mod org_ops;
/// Organization read-model projections and presentation denials.
pub mod org_read_model;
mod org_read_model_apply;
mod org_read_model_denials;
mod org_read_model_lanes;
mod org_read_model_types;
/// Principal history Merkle evidence, ref-counted nodes, prefixes, stages, and key archives.
pub mod principal_history;
mod principal_history_retention;
mod principal_history_stages;
mod principal_history_types;
mod principal_key_archive;
/// Principal policy bundles, reference index, and mutation journal.
pub mod principal_policy;
mod principal_policy_checkpoints;
mod principal_policy_journal;
/// Root folders that this device refused, and the folder lists without them.
pub mod refused_roots;
/// External-content FTS5 hybrid search repositories (documents & containers).
pub mod search;
/// Document sync void verdicts, peer preemptions, and processed-cursor progress.
pub mod verdicts;
mod verdicts_types;
/// LRU-bounded verified access manifest bundle and KEK-level citation cache.
pub mod verified_manifests;
mod verified_manifests_queries;
/// Moves that the server has not taken over, seen from what they concern.
pub mod waiting_moves;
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
    /// Optimistic CAS or lifecycle transition conflict.
    #[error("repository conflict: {0}")]
    Conflict(String),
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
    /// A stored group policy that is not the one of the group's organization.
    #[error("the stored policy of group {group_id} is not the one of its organization")]
    FalseGroupPolicy {
        /// Organization that owns the group.
        organization_id: String,
        /// Group whose stored policy is false.
        group_id: String,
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
    /// Rolling back or releasing a savepoint failed after an inner error.
    #[error("savepoint rollback failed ({rollback}) after error: {inner}")]
    SavepointRollbackFailed {
        /// Stringified inner repository error that triggered rollback.
        inner: String,
        /// Underlying SQLite failure from `ROLLBACK TO` / `RELEASE`.
        rollback: PortError,
    },
}

impl RepoError {
    /// Constructs [`RepoError::InvalidInput`] out-of-line to avoid inlining
    /// `String::from` at every validation call site in release WASM builds.
    #[inline(never)]
    #[must_use]
    pub fn invalid_input(message: &str) -> Self {
        Self::InvalidInput(message.to_owned())
    }
}

#[inline(never)]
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

#[inline(never)]
fn rollback_and_release_repo_savepoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    savepoint_name: &str,
) -> Result<(), PortError> {
    let rb = storage.exec(&SqlQuery {
        sql: format!("ROLLBACK TO SAVEPOINT {savepoint_name}"),
        bindings: Vec::new(),
    });
    let rel = storage.exec(&SqlQuery {
        sql: format!("RELEASE SAVEPOINT {savepoint_name}"),
        bindings: Vec::new(),
    });
    rb.and(rel).map(|_| ())
}

#[inline(never)]
fn begin_repo_savepoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    savepoint_name: &str,
) -> Result<(), RepoError> {
    if savepoint_name.is_empty()
        || !savepoint_name
            .bytes()
            .all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'_'))
    {
        return Err(RepoError::InvalidInput(format!(
            "invalid SQLite savepoint name: {savepoint_name}"
        )));
    }
    let _ = exec_sql(storage, &format!("SAVEPOINT {savepoint_name}"), Vec::new())?;
    Ok(())
}

#[inline(never)]
fn release_repo_savepoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    savepoint_name: &str,
) -> Result<(), RepoError> {
    if let Err(release_err) = exec_sql(
        storage,
        &format!("RELEASE SAVEPOINT {savepoint_name}"),
        Vec::new(),
    ) {
        if let Err(rollback) = rollback_and_release_repo_savepoint(storage, savepoint_name) {
            return Err(RepoError::SavepointRollbackFailed {
                inner: release_err.to_string(),
                rollback,
            });
        }
        return Err(release_err);
    }
    Ok(())
}

#[inline(never)]
fn abort_repo_savepoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    savepoint_name: &str,
    err: RepoError,
) -> RepoError {
    if let Err(rollback) = rollback_and_release_repo_savepoint(storage, savepoint_name) {
        return RepoError::SavepointRollbackFailed {
            inner: err.to_string(),
            rollback,
        };
    }
    err
}

/// Executes `operation` inside a named SQLite `SAVEPOINT`, releasing on success
/// or rolling back and releasing on failure.
///
/// Rejects non-`[a-z0-9_]` savepoint names before issuing SQL and returns
/// [`RepoError::SavepointRollbackFailed`] if cleanup itself fails.
///
/// # Errors
/// Returns [`RepoError::InvalidInput`] for invalid savepoint names, the inner
/// `operation` error after rolling back, or [`RepoError::SavepointRollbackFailed`]
/// if `ROLLBACK TO SAVEPOINT` / `RELEASE SAVEPOINT` fails.
pub fn run_in_savepoint<S, T, F>(
    storage: &mut S,
    savepoint_name: &str,
    operation: F,
) -> Result<T, RepoError>
where
    S: StoragePort + ?Sized,
    F: FnOnce(&mut S) -> Result<T, RepoError>,
{
    begin_repo_savepoint(storage, savepoint_name)?;
    match operation(storage) {
        Ok(val) => {
            release_repo_savepoint(storage, savepoint_name)?;
            Ok(val)
        }
        Err(err) => Err(abort_repo_savepoint(storage, savepoint_name, err)),
    }
}

/// Safe chunk size for SQLite `IN (?1, ...)` parameter lists, well below
/// `SQLITE_MAX_VARIABLE_NUMBER` (`999`).
pub(crate) const SQLITE_IN_BATCH_SIZE: usize = 400;

pub(crate) fn in_placeholders(start_index: usize, count: usize) -> String {
    let mut out = String::with_capacity(count.saturating_mul(4));
    for offset in 0..count {
        if offset > 0 {
            out.push_str(", ");
        }
        let idx = start_index + offset;
        out.push('?');
        out.push_str(&idx.to_string());
    }
    out
}

#[inline(never)]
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

#[inline(never)]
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
            detail: format!("expected TEXT, got {}", SqlValue::kind_name(other)),
        }),
    }
}

#[inline(never)]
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
            detail: format!("expected nullable TEXT, got {}", SqlValue::kind_name(other)),
        }),
    }
}

#[inline(never)]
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
            detail: format!("expected INTEGER, got {}", SqlValue::kind_name(other)),
        }),
    }
}

#[inline(never)]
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
            detail: format!(
                "expected nullable INTEGER, got {}",
                SqlValue::kind_name(other)
            ),
        }),
    }
}

#[inline(never)]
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
            detail: format!("expected INTEGER 0/1, got {}", SqlValue::kind_name(other)),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct ScriptedSavepointStorage {
        sqls: Vec<String>,
        fail_release_count: usize,
        fail_rollback: bool,
    }

    impl StoragePort for ScriptedSavepointStorage {
        fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
            self.sqls.push(query.sql.clone());
            if self.fail_rollback && query.sql.starts_with("ROLLBACK TO SAVEPOINT") {
                return Err(PortError::Unavailable("disk full".to_owned()));
            }
            if query.sql.starts_with("RELEASE SAVEPOINT") && self.fail_release_count > 0 {
                self.fail_release_count -= 1;
                return Err(PortError::Unavailable("busy on release".to_owned()));
            }
            Ok(SqlQueryResult::default())
        }
    }

    #[test]
    fn run_in_savepoint_surfaces_rollback_failure() {
        let mut storage = ScriptedSavepointStorage {
            sqls: Vec::new(),
            fail_release_count: 0,
            fail_rollback: true,
        };
        let result: Result<(), RepoError> = run_in_savepoint(&mut storage, "test_sp", |_| {
            Err(RepoError::InvalidInput("boom".to_owned()))
        });
        assert!(matches!(
            result,
            Err(RepoError::SavepointRollbackFailed { inner, rollback: PortError::Unavailable(msg) })
                if inner.contains("boom") && msg == "disk full"
        ));
    }

    #[test]
    fn run_in_savepoint_handles_release_failure_and_nested_rollback() {
        // Case 1: RELEASE fails, recovery ROLLBACK+RELEASE succeeds -> returns release Storage error.
        let mut s1 = ScriptedSavepointStorage {
            sqls: Vec::new(),
            fail_release_count: 1,
            fail_rollback: false,
        };
        let r1: Result<(), RepoError> = run_in_savepoint(&mut s1, "rel_sp", |_| Ok(()));
        assert!(matches!(
            r1,
            Err(RepoError::Storage(PortError::Unavailable(msg))) if msg == "busy on release"
        ));
        assert_eq!(
            s1.sqls,
            vec![
                "SAVEPOINT rel_sp",
                "RELEASE SAVEPOINT rel_sp",
                "ROLLBACK TO SAVEPOINT rel_sp",
                "RELEASE SAVEPOINT rel_sp",
            ]
        );

        // Case 2: RELEASE fails AND recovery ROLLBACK fails -> surfaces SavepointRollbackFailed.
        let mut s2 = ScriptedSavepointStorage {
            sqls: Vec::new(),
            fail_release_count: 1,
            fail_rollback: true,
        };
        let r2: Result<(), RepoError> = run_in_savepoint(&mut s2, "rel_sp", |_| Ok(()));
        assert!(matches!(
            r2,
            Err(RepoError::SavepointRollbackFailed { inner, rollback: PortError::Unavailable(msg) })
                if inner.contains("busy on release") && msg == "disk full"
        ));
    }
}
