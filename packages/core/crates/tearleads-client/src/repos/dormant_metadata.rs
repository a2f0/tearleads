//! Repository for `dormant_container_metadata`.

use crate::ports::{SqlValue, StoragePort};

use super::{
    RepoError, SQLITE_IN_BATCH_SIZE, exec_sql, in_placeholders, query_all, req_text,
    run_in_savepoint, run_sql, text_binds,
};

/// Persisted row in `dormant_container_metadata`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DormantContainerMetadata {
    /// Dormant container id (primary key).
    pub container_id: String,
    /// Owning organization id.
    pub organization_id: String,
    /// ISO-8601 retention timestamp.
    pub retained_at: String,
}

/// Retains dormant container metadata rows (`ON CONFLICT DO UPDATE`).
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn retain_dormant_container_metadata<S: StoragePort + ?Sized>(
    storage: &mut S,
    rows: &[DormantContainerMetadata],
) -> Result<(), RepoError> {
    if rows.is_empty() {
        return Ok(());
    }
    run_in_savepoint(storage, "retain_dormant_meta", |tx| {
        for row in rows {
            run_sql(
                tx,
                r#"INSERT INTO "dormant_container_metadata"
                     (container_id, organization_id, retained_at)
                   VALUES (?1, ?2, ?3)
                   ON CONFLICT (container_id) DO UPDATE SET
                     organization_id = excluded.organization_id,
                     retained_at = excluded.retained_at"#,
                text_binds(&[&row.container_id, &row.organization_id, &row.retained_at]),
            )?;
        }
        Ok(())
    })
}

/// Removes `dormant_container_metadata` rows by `container_id`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn clear_dormant_container_metadata<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_ids: &[String],
) -> Result<u64, RepoError> {
    if container_ids.is_empty() {
        return Ok(0);
    }
    run_in_savepoint(storage, "clear_dormant_meta", |tx| {
        let mut deleted = 0_u64;
        for chunk in container_ids.chunks(SQLITE_IN_BATCH_SIZE) {
            let placeholders = in_placeholders(1, chunk.len());
            let res = exec_sql(
                tx,
                &format!(
                    r#"DELETE FROM "dormant_container_metadata" WHERE container_id IN ({placeholders})"#
                ),
                chunk.iter().map(|id| SqlValue::Text(id.clone())).collect(),
            )?;
            deleted = deleted.saturating_add(res.rows_affected);
        }
        Ok(deleted)
    })
}

/// Lists `dormant_container_metadata` for `organization_id`, ordered by `container_id ASC`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_dormant_container_metadata_by_org<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
) -> Result<Vec<DormantContainerMetadata>, RepoError> {
    query_all(
        storage,
        r#"SELECT container_id, organization_id, retained_at
           FROM "dormant_container_metadata"
           WHERE organization_id = ?1
           ORDER BY container_id ASC"#,
        text_binds(&[organization_id]),
        |row| {
            let table = "dormant_container_metadata";
            Ok(DormantContainerMetadata {
                container_id: req_text(row, table, "container_id")?,
                organization_id: req_text(row, table, "organization_id")?,
                retained_at: req_text(row, table, "retained_at")?,
            })
        },
    )
}
