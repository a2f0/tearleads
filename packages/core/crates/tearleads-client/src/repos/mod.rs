//! Typed synchronous client SQLite repositories over [`StoragePort`].
//!
//! Every repository executes synchronously over [`StoragePort`] (using
//! `SAVEPOINT` boundaries and `StoragePort::exec_many` for batched writes) so
//! native hosts (`tearleads-sqlite`), deterministic multi-device simulators,
//! and co-located browser Dedicated Workers share one strictly-typed storage
//! contract with zero SQL duplication.

/// Pending attachment upload and local blob projection repositories.
pub mod attachments;
/// Verified attachment binding, detachment, and blob upload provenance ledger.
#[path = "provenance/blob_attribution.rs"]
pub mod blob_attribution;
/// Device-local thumbnail outcomes for local blobs.
pub mod blob_thumbnails;
/// Calendar index ledger and external-content FTS5 item repositories.
pub mod calendar;
mod checkpoint_decisions;
/// Monotonic anti-rollback checkpoints.
pub mod checkpoints;
/// Local container and document effective-access derivation and propagation.
pub mod container_access;
mod container_access_docs;
/// Verified container and document link-set/purge access-event provenance ledger.
#[path = "provenance/container_attribution.rs"]
pub mod container_attribution;
/// Container hierarchy invariants (cycle freedom, org scope, and depth limits).
pub mod container_hierarchy;
/// Which organization this device has an object in, also once a folder's row is gone.
pub mod container_organization;
/// Container metadata revalidations and dormant container metadata.
pub mod container_reconcile;
/// Removed folders that a listing has named again.
pub mod container_restorations;
/// Roles that listings claim for folders, and their proof by signed heads.
pub mod container_roles;
/// Containers, hydration tombstones, verified roots, and delete/quarantine cascades.
pub mod containers;
mod containers_removal;
mod containers_removal_walk;
mod containers_session_roots;
#[path = "devices/device_chain_checkpoints.rs"]
mod device_chain_checkpoints;
/// User device enrollments and pending personal-org key-epoch rotations.
#[path = "devices/device_enrollments.rs"]
pub mod device_enrollments;
/// Unified `(userId, deviceId) -> DisplayIdentity` resolver over local SQLite projections.
#[path = "identities/display_identities.rs"]
pub mod display_identities;
/// Verified local attribution ledger (`document_verified_attribution`) and pure Sans-I/O span reducer.
#[path = "provenance/document_attribution.rs"]
pub mod document_attribution;
#[path = "provenance/document_attribution_reducer.rs"]
mod document_attribution_reducer;
#[path = "provenance/document_attribution_types.rs"]
mod document_attribution_types;
mod document_avatar_projection;
mod document_create_targets;
/// Reads that documents owe because a listing showed them changed.
pub mod document_listing_revalidations;
mod document_loro;
mod document_projections;
/// Document Loro windows/isolation, intent link targets, and attachment sightings.
pub mod document_runtime;
mod document_writes;
/// Documents, projections, and document-container link repositories.
pub mod documents;
mod dormant_metadata;
mod error;
/// Records of permanent deletions that contradict what this device verified.
pub mod false_deletions;
/// The notice that a saved change of a group was not made.
pub mod group_change_notices;
/// Names of custom groups, as this device read them out of signed policies.
pub mod group_names;
/// Durable document checkpoint + tail/queue history and compaction repositories.
#[path = "history/history.rs"]
pub mod history;
#[path = "history/history_queries.rs"]
mod history_queries;
#[path = "history/history_types.rs"]
mod history_types;
#[path = "identities/identity_pin_decisions.rs"]
mod identity_pin_decisions;
/// Immutable trusted user identity pins and verified device-chain checkpoints.
#[path = "identities/identity_pins.rs"]
pub mod identity_pins;
/// Security incidents repository with canonical `incident_v1_<sha256>` IDs.
pub mod incidents;
#[path = "intents/intent_cancel_ops.rs"]
mod intent_cancel_ops;
#[path = "intents/intent_create_ops.rs"]
mod intent_create_ops;
/// CAS settlement, error/hold updates, move abandonment, and blocked-create discard for `local_intents`.
#[path = "intents/intent_ops.rs"]
pub mod intent_ops;
/// Local outbox intents repository, with the local sync notices.
#[path = "intents/intents.rs"]
pub mod intents;
/// When this install last looked at the member keys of an organization.
pub mod key_looks;
/// Verified outcomes for pending organization leave requests.
pub mod leave_request_checks;
/// Where a listing shows a folder outside its signed place.
pub mod listed_places;
/// Local sync notices, and the folders that a key change left out.
pub mod local_sync_notices;
/// Unsent work of a folder that is merged into another one.
pub mod merged_places;
/// What has to leave a folder on the server before that folder is moved on.
pub mod move_leavers;
/// Immutable organization founders and terminal principal grant retirements.
#[path = "org/org_anchors.rs"]
pub mod org_anchors;
#[path = "org/org_data_usage.rs"]
mod org_data_usage;
/// Organization-scoped observed user identity pins.
#[path = "identities/org_identity_pins.rs"]
pub mod org_identity_pins;
/// Organization provisioning attempts, sync pause/resume state, and data usage snapshots.
#[path = "org/org_ops.rs"]
pub mod org_ops;
/// Organization read-model projections and presentation denials.
#[path = "org/org_read_model.rs"]
pub mod org_read_model;
#[path = "org/org_read_model_apply.rs"]
mod org_read_model_apply;
#[path = "org/org_read_model_denials.rs"]
mod org_read_model_denials;
#[path = "org/org_read_model_lanes.rs"]
mod org_read_model_lanes;
#[path = "org/org_read_model_types.rs"]
mod org_read_model_types;
#[path = "org/organization_directories.rs"]
mod organization_directories;
/// Device-local cache of decrypted own-device labels and descriptors from `UserDeviceState`.
#[path = "devices/own_device_labels.rs"]
pub mod own_device_labels;
/// Principal history Merkle evidence, ref-counted nodes, prefixes, stages, and cache clearing.
#[path = "principals/principal_history.rs"]
pub mod principal_history;
#[path = "principals/principal_history_retention.rs"]
mod principal_history_retention;
#[path = "principals/principal_history_stages.rs"]
mod principal_history_stages;
#[path = "principals/principal_history_types.rs"]
mod principal_history_types;
#[path = "principals/principal_key_archive.rs"]
mod principal_key_archive;
/// Principal policy bundles, reference index, and mutation journal.
#[path = "principals/principal_policy.rs"]
pub mod principal_policy;
#[path = "principals/principal_policy_checkpoints.rs"]
mod principal_policy_checkpoints;
#[path = "principals/principal_policy_journal.rs"]
mod principal_policy_journal;
/// Root folders that this device refused, and the folder lists without them.
pub mod refused_roots;
/// Folders that lost a stored system role, and the unsent documents held for it.
pub mod refuted_container_roles;
/// How far a restored file says that the server had got.
pub mod restored_checkpoints;
/// Unsent work out of a backup, and the places where it is shown.
pub mod restored_places;
mod row_reader;
/// External-content FTS5 hybrid search repositories (documents & containers).
pub mod search;
mod sql;
/// Placements that a listing says are gone, until a verified head decides.
pub mod tombstone_holds;
#[path = "transparency/transparency_pin_codec.rs"]
pub(crate) mod transparency_pin_codec;
#[path = "transparency/transparency_pin_decisions.rs"]
mod transparency_pin_decisions;
/// Durable per-`logId` transparency log pins and unwitnessed freshness queues.
#[path = "transparency/transparency_pins.rs"]
pub mod transparency_pins;
/// Where unsent work was written, and verified signed folder places.
pub mod typed_places;
mod typed_places_sql;
/// The queue of attachment files on this device that nothing uses.
pub mod unused_files;
mod upserts;
/// Document sync void verdicts, peer preemptions, and processed-cursor progress.
pub mod verdicts;
mod verdicts_types;
/// LRU-bounded verified access manifest bundle and KEK-level citation cache.
pub mod verified_manifests;
/// Moves that the server has not taken over, seen from what they concern.
pub mod waiting_moves;
/// Container sync watermarks and document lane revalidation repositories.
pub mod watermarks;

pub use self::error::{
    CorruptRowError, EquivocationDetectedError, FalseGroupPolicyError, OwnershipMismatchError,
    RepoError, RollbackDetectedError, SavepointRollbackFailedError,
};
pub(crate) use self::row_reader::{
    Column, RowReader, TableRow, WritableRow, table_row, writable_row,
};
pub(crate) use crate::binds;

pub(crate) use self::sql::{
    exec_changed, exec_sql, in_batches, query_all, query_first, row_exists, run_sql, text_binds,
};
pub(crate) use self::upserts::{insert_sql, overwrite_clause, upsert, upsert_sql};
use crate::ports::{PortError, SqlQuery, SqlRow, SqlValue, StoragePort, StorageRef};

#[inline(never)]
fn rollback_and_release_repo_savepoint(
    storage: &mut dyn StoragePort,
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
fn begin_repo_savepoint(
    storage: &mut dyn StoragePort,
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

fn is_savepoint_aborted_by_sqlite(err: &PortError) -> bool {
    matches!(err, PortError::Io(msg) if msg.contains("no such savepoint"))
}

#[inline(never)]
fn release_repo_savepoint(
    storage: &mut dyn StoragePort,
    savepoint_name: &str,
) -> Result<(), RepoError> {
    if let Err(release_err) = exec_sql(
        storage,
        &format!("RELEASE SAVEPOINT {savepoint_name}"),
        Vec::new(),
    ) {
        if let Err(rollback) = rollback_and_release_repo_savepoint(storage, savepoint_name) {
            if release_err.is_storage_full() && is_savepoint_aborted_by_sqlite(&rollback) {
                return Err(release_err);
            }
            return Err(RepoError::savepoint_rollback_failed(
                release_err.to_string(),
                rollback,
            ));
        }
        return Err(release_err);
    }
    Ok(())
}

/// An error that work in a savepoint can fail with.
pub trait SavepointError: From<RepoError> + std::fmt::Display {
    /// Whether the disk or the browser's storage quota is full.
    fn is_storage_full(&self) -> bool;
}

impl SavepointError for RepoError {
    fn is_storage_full(&self) -> bool {
        Self::is_storage_full(self)
    }
}

#[inline(never)]
fn abort_repo_savepoint<E: SavepointError>(
    storage: &mut dyn StoragePort,
    savepoint_name: &str,
    err: E,
) -> E {
    if let Err(rollback) = rollback_and_release_repo_savepoint(storage, savepoint_name) {
        // SQLite automatically rolls back the enclosing transaction and drops
        // all active savepoints on SQLITE_FULL, so ROLLBACK TO SAVEPOINT fails
        // with "no such savepoint" after rollback has already completed.
        if err.is_storage_full() && is_savepoint_aborted_by_sqlite(&rollback) {
            return err;
        }
        return RepoError::savepoint_rollback_failed(err.to_string(), rollback).into();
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
    try_in_savepoint(storage, savepoint_name, operation)
}

/// Like [`run_in_savepoint`], for an `operation` with an error type of its own.
///
/// # Errors
/// Returns the error of `operation`, or [`RepoError`] if the savepoint cannot be opened,
/// released or undone.
pub fn try_in_savepoint<S, T, E, F>(
    storage: &mut S,
    savepoint_name: &str,
    operation: F,
) -> Result<T, E>
where
    S: StoragePort + ?Sized,
    E: SavepointError,
    F: FnOnce(&mut S) -> Result<T, E>,
{
    begin_repo_savepoint(&mut StorageRef(storage), savepoint_name)?;
    match operation(storage) {
        Ok(val) => {
            release_repo_savepoint(&mut StorageRef(storage), savepoint_name)?;
            Ok(val)
        }
        Err(err) => Err(abort_repo_savepoint(
            &mut StorageRef(storage),
            savepoint_name,
            err,
        )),
    }
}

/// Safe chunk size for SQLite `IN (?1, ...)` parameter lists, well below
/// `SQLITE_MAX_VARIABLE_NUMBER` (`999`).
pub(crate) const SQLITE_IN_BATCH_SIZE: usize = 400;

/// `count` placeholders for an `IN` list. The first has the number `start_index`.
#[must_use]
pub fn in_placeholders(start_index: usize, count: usize) -> String {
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
pub(crate) fn req_text(
    row: &SqlRow,
    table: &'static str,
    column: &'static str,
) -> Result<String, RepoError> {
    match row.columns.get(column) {
        Some(SqlValue::Text(s)) => Ok(s.clone()),
        other => Err(RepoError::corrupt_row(
            table,
            column,
            format!("expected TEXT, got {}", SqlValue::kind_name(other)),
        )),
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
        other => Err(RepoError::corrupt_row(
            table,
            column,
            format!("expected nullable TEXT, got {}", SqlValue::kind_name(other)),
        )),
    }
}

/// Extracts one of the names that `parse` knows.
pub(crate) fn req_name<T>(
    row: &SqlRow,
    table: &'static str,
    column: &'static str,
    parse: fn(&str) -> Option<T>,
) -> Result<T, RepoError> {
    let text = req_text(row, table, column)?;
    parse(&text)
        .ok_or_else(|| RepoError::corrupt_row(table, column, format!("unknown value {text:?}")))
}

#[inline(never)]
pub(crate) fn req_i64(
    row: &SqlRow,
    table: &'static str,
    column: &'static str,
) -> Result<i64, RepoError> {
    match row.columns.get(column) {
        Some(SqlValue::Integer(n)) => Ok(*n),
        other => Err(RepoError::corrupt_row(
            table,
            column,
            format!("expected INTEGER, got {}", SqlValue::kind_name(other)),
        )),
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
        other => Err(RepoError::corrupt_row(
            table,
            column,
            format!(
                "expected nullable INTEGER, got {}",
                SqlValue::kind_name(other)
            ),
        )),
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
        other => Err(RepoError::corrupt_row(
            table,
            column,
            format!("expected INTEGER 0/1, got {}", SqlValue::kind_name(other)),
        )),
    }
}

#[cfg(test)]
mod fresh_rows_tests;
#[cfg(test)]
mod savepoint_tests;
