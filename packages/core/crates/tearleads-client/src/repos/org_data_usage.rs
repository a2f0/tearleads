//! Repository for `organization_data_usage_snapshots`.

use crate::ports::{SqlValue, StoragePort};

use super::{RepoError, exec_sql, req_i64, req_text, run_in_savepoint};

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

fn decode_usage_snapshot(
    row: &crate::ports::SqlRow,
) -> Result<OrganizationDataUsageSnapshot, RepoError> {
    let table = "organization_data_usage_snapshots";
    Ok(OrganizationDataUsageSnapshot {
        organization_id: req_text(row, table, "organization_id")?,
        requester_user_id: req_text(row, table, "requester_user_id")?,
        projection_version: req_i64(row, table, "projection_version")?,
        blob_count: req_i64(row, table, "blob_count")?,
        blob_byte_length: req_i64(row, table, "blob_byte_length")?,
        document_byte_length: req_i64(row, table, "document_byte_length")?,
        document_count: req_i64(row, table, "document_count")?,
        document_update_count: req_i64(row, table, "document_update_count")?,
        total_byte_length: req_i64(row, table, "total_byte_length")?,
        category_breakdown_json: req_text(row, table, "category_breakdown_json")?,
        refreshed_at: req_text(row, table, "refreshed_at")?,
    })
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
    run_in_savepoint(storage, "load_org_usage", |tx| {
        let res = exec_sql(
            tx,
            r#"SELECT organization_id, requester_user_id, projection_version,
                      blob_count, blob_byte_length, document_byte_length,
                      document_count, document_update_count, total_byte_length,
                      category_breakdown_json, refreshed_at
               FROM "organization_data_usage_snapshots"
               WHERE organization_id = ?1 AND requester_user_id = ?2"#,
            vec![
                SqlValue::Text(organization_id.to_owned()),
                SqlValue::Text(requester_user_id.to_owned()),
            ],
        )?;
        let Some(row) = res.rows.first() else {
            return Ok(None);
        };
        match decode_usage_snapshot(row) {
            Ok(snapshot) if validate_usage_snapshot(&snapshot) => Ok(Some(snapshot)),
            Ok(_) | Err(RepoError::CorruptRow { .. }) => {
                let _ =
                    purge_org_data_usage_snapshots(tx, organization_id, Some(requester_user_id))?;
                Ok(None)
            }
            Err(err) => Err(err),
        }
    })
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
        return Err(RepoError::InvalidInput(
            "invalid organization data usage snapshot".to_owned(),
        ));
    }
    run_in_savepoint(storage, "save_org_usage", |tx| {
        let _ = exec_sql(
            tx,
            r#"DELETE FROM "organization_presentation_denials"
               WHERE organization_id = ?1
                 AND requester_user_id = ?2
                 AND projection = 'usage'"#,
            vec![
                SqlValue::Text(snapshot.organization_id.clone()),
                SqlValue::Text(snapshot.requester_user_id.clone()),
            ],
        )?;
        let _ = exec_sql(
            tx,
            r#"INSERT INTO "organization_data_usage_snapshots"
                 (organization_id, requester_user_id, projection_version,
                  blob_count, blob_byte_length, document_byte_length,
                  document_count, document_update_count, total_byte_length,
                  category_breakdown_json, refreshed_at)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
               ON CONFLICT (organization_id, requester_user_id) DO UPDATE SET
                 projection_version = excluded.projection_version,
                 blob_count = excluded.blob_count,
                 blob_byte_length = excluded.blob_byte_length,
                 document_byte_length = excluded.document_byte_length,
                 document_count = excluded.document_count,
                 document_update_count = excluded.document_update_count,
                 total_byte_length = excluded.total_byte_length,
                 category_breakdown_json = excluded.category_breakdown_json,
                 refreshed_at = excluded.refreshed_at"#,
            vec![
                SqlValue::Text(snapshot.organization_id.clone()),
                SqlValue::Text(snapshot.requester_user_id.clone()),
                SqlValue::Integer(snapshot.projection_version),
                SqlValue::Integer(snapshot.blob_count),
                SqlValue::Integer(snapshot.blob_byte_length),
                SqlValue::Integer(snapshot.document_byte_length),
                SqlValue::Integer(snapshot.document_count),
                SqlValue::Integer(snapshot.document_update_count),
                SqlValue::Integer(snapshot.total_byte_length),
                SqlValue::Text(snapshot.category_breakdown_json.clone()),
                SqlValue::Text(snapshot.refreshed_at.clone()),
            ],
        )?;
        Ok(())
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
            vec![
                SqlValue::Text(organization_id.to_owned()),
                SqlValue::Text(user_id.to_owned()),
            ],
        )?
    } else {
        exec_sql(
            storage,
            r#"DELETE FROM "organization_data_usage_snapshots"
               WHERE organization_id = ?1"#,
            vec![SqlValue::Text(organization_id.to_owned())],
        )?
    };
    Ok(res.rows_affected)
}
