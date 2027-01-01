//! Repository for `organization_data_usage_snapshots`.

use crate::ports::StoragePort;

use super::{
    RepoError, TableRow, WritableRow, exec_sql, run_in_savepoint, run_sql, text_binds, writable_row,
};

/// Current schema version for `organization_data_usage_snapshots`.
pub const ORGANIZATION_DATA_USAGE_PROJECTION_VERSION: i64 = 1;

/// Persisted snapshot in `organization_data_usage_snapshots`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrganizationDataUsageSnapshot {
    /// Owning organization id.
    pub organization_id: String,
    /// Requester user id.
    pub requester_user_id: String,
    /// Schema projection version (must equal [`ORGANIZATION_DATA_USAGE_PROJECTION_VERSION`]).
    pub projection_version: i64,
    /// Total blob count.
    pub blob_count: i64,
    /// Total blob byte length.
    pub blob_byte_length: i64,
    /// Total document byte length.
    pub document_byte_length: i64,
    /// Total document count.
    pub document_count: i64,
    /// Total document update count.
    pub document_update_count: i64,
    /// Total combined byte length.
    pub total_byte_length: i64,
    /// Serialized per-category breakdown JSON array.
    pub category_breakdown_json: String,
    /// ISO-8601 timestamp when refreshed.
    pub refreshed_at: String,
}

writable_row! { OrganizationDataUsageSnapshot in "organization_data_usage_snapshots" =>
    organization_id, requester_user_id, projection_version, blob_count, blob_byte_length,
    document_byte_length, document_count, document_update_count, total_byte_length,
    category_breakdown_json, refreshed_at
}

fn validate_usage_snapshot(snapshot: &OrganizationDataUsageSnapshot) -> bool {
    snapshot.projection_version == ORGANIZATION_DATA_USAGE_PROJECTION_VERSION
        && snapshot.blob_count >= 0
        && snapshot.blob_byte_length >= 0
        && snapshot.document_byte_length >= 0
        && snapshot.document_count >= 0
        && snapshot.document_update_count >= 0
        && snapshot.total_byte_length >= 0
        && !snapshot.refreshed_at.is_empty()
}

/// Loads an `organization_data_usage_snapshots` row inside a `SAVEPOINT`. If
/// the stored row has malformed column types, a mismatched `projection_version`,
/// negative counts, or empty `refreshed_at`, self-heals by purging the invalid
/// row and returning `Ok(None)`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn load_org_data_usage_snapshot<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    requester_user_id: &str,
) -> Result<Option<OrganizationDataUsageSnapshot>, RepoError> {
    run_in_savepoint(
        storage,
        "load_org_usage",
        |tx| match OrganizationDataUsageSnapshot::first(
            tx,
            "WHERE organization_id = ?1 AND requester_user_id = ?2",
            text_binds(&[organization_id, requester_user_id]),
        ) {
            Ok(None) => Ok(None),
            Ok(Some(snapshot)) if validate_usage_snapshot(&snapshot) => Ok(Some(snapshot)),
            Ok(_) | Err(RepoError::CorruptRow(_)) => {
                let _ =
                    purge_org_data_usage_snapshots(tx, organization_id, Some(requester_user_id))?;
                Ok(None)
            }
            Err(err) => Err(err),
        },
    )
}

/// Atomically clears any `'usage'` row in `organization_presentation_denials`
/// and upserts the snapshot in `organization_data_usage_snapshots`.
///
/// # Errors
/// Returns [`RepoError::InvalidInput`] or [`RepoError::Storage`].
pub fn save_org_data_usage_snapshot<S: StoragePort + ?Sized>(
    storage: &mut S,
    snapshot: &OrganizationDataUsageSnapshot,
) -> Result<(), RepoError> {
    if snapshot.organization_id.is_empty()
        || snapshot.requester_user_id.is_empty()
        || !validate_usage_snapshot(snapshot)
    {
        return Err(RepoError::invalid_input(
            "invalid organization data usage snapshot",
        ));
    }
    run_in_savepoint(storage, "save_org_usage", |tx| {
        run_sql(
            tx,
            r#"DELETE FROM "organization_presentation_denials"
               WHERE organization_id = ?1
                 AND requester_user_id = ?2
                 AND projection = 'usage'"#,
            text_binds(&[&snapshot.organization_id, &snapshot.requester_user_id]),
        )?;
        snapshot.insert(
            tx,
            "ON CONFLICT (organization_id, requester_user_id) DO UPDATE SET
                 projection_version = excluded.projection_version,
                 blob_count = excluded.blob_count,
                 blob_byte_length = excluded.blob_byte_length,
                 document_byte_length = excluded.document_byte_length,
                 document_count = excluded.document_count,
                 document_update_count = excluded.document_update_count,
                 total_byte_length = excluded.total_byte_length,
                 category_breakdown_json = excluded.category_breakdown_json,
                 refreshed_at = excluded.refreshed_at",
        )
    })
}

/// Purges `organization_data_usage_snapshots` for `organization_id` (scoped to
/// one requester when `requester_user_id` is `Some`).
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn purge_org_data_usage_snapshots<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    requester_user_id: Option<&str>,
) -> Result<u64, RepoError> {
    let res = if let Some(user_id) = requester_user_id {
        exec_sql(
            storage,
            r#"DELETE FROM "organization_data_usage_snapshots"
               WHERE organization_id = ?1 AND requester_user_id = ?2"#,
            text_binds(&[organization_id, user_id]),
        )?
    } else {
        exec_sql(
            storage,
            r#"DELETE FROM "organization_data_usage_snapshots"
               WHERE organization_id = ?1"#,
            text_binds(&[organization_id]),
        )?
    };
    Ok(res.rows_affected)
}
