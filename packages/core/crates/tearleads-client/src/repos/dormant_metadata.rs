//! Repositories for `dormant_container_metadata` and
//! `dormant_metadata_sweep_requests`.

use crate::ports::{SqlValue, StoragePort};

use super::{
    RepoError, SQLITE_IN_BATCH_SIZE, exec_sql, in_placeholders, opt_text, req_i64, req_text,
    run_in_savepoint,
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
            let _ = exec_sql(
                tx,
                r#"INSERT INTO "dormant_container_metadata"
                     (container_id, organization_id, retained_at)
                   VALUES (?1, ?2, ?3)
                   ON CONFLICT (container_id) DO UPDATE SET
                     organization_id = excluded.organization_id,
                     retained_at = excluded.retained_at"#,
                vec![
                    SqlValue::Text(row.container_id.clone()),
                    SqlValue::Text(row.organization_id.clone()),
                    SqlValue::Text(row.retained_at.clone()),
                ],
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
    let res = exec_sql(
        storage,
        r#"SELECT container_id, organization_id, retained_at
           FROM "dormant_container_metadata"
           WHERE organization_id = ?1
           ORDER BY container_id ASC"#,
        vec![SqlValue::Text(organization_id.to_owned())],
    )?;
    let table = "dormant_container_metadata";
    let mut out = Vec::with_capacity(res.rows.len());
    for row in &res.rows {
        out.push(DormantContainerMetadata {
            container_id: req_text(row, table, "container_id")?,
            organization_id: req_text(row, table, "organization_id")?,
            retained_at: req_text(row, table, "retained_at")?,
        });
    }
    Ok(out)
}

/// Lists distinct organization ids currently present in `dormant_container_metadata`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_dormant_organization_ids<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<String>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT DISTINCT organization_id
           FROM "dormant_container_metadata"
           ORDER BY organization_id ASC"#,
        Vec::new(),
    )?;
    res.rows
        .iter()
        .map(|row| req_text(row, "dormant_container_metadata", "organization_id"))
        .collect()
}

/// Persisted row in `dormant_metadata_sweep_requests`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DormantMetadataSweepRequest {
    /// Owning organization id.
    pub organization_id: String,
    /// Requester user id.
    pub requester_user_id: String,
    /// Monotonic generation counter.
    pub generation: i64,
    /// Attempts executed within the current generation.
    pub attempt_count: i64,
    /// ISO-8601 timestamp of the latest sweep attempt.
    pub last_attempted_at: Option<String>,
    /// ISO-8601 timestamp when the sweep was requested.
    pub requested_at: String,
}

/// Requests dormant metadata sweeps for every organization currently holding
/// rows in `dormant_container_metadata`, bumping `generation` and resetting
/// `attempt_count = 0` on conflict.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn request_dormant_metadata_sweeps_for_user<S: StoragePort + ?Sized>(
    storage: &mut S,
    requester_user_id: &str,
    requested_at: &str,
) -> Result<usize, RepoError> {
    run_in_savepoint(storage, "request_dormant_sweeps", |tx| {
        let org_ids = list_dormant_organization_ids(tx)?;
        for org_id in &org_ids {
            let _ = exec_sql(
                tx,
                r#"INSERT INTO "dormant_metadata_sweep_requests"
                     (organization_id, requester_user_id, generation, attempt_count,
                      last_attempted_at, requested_at)
                   VALUES (?1, ?2, 1, 0, NULL, ?3)
                   ON CONFLICT (organization_id, requester_user_id) DO UPDATE SET
                     generation = dormant_metadata_sweep_requests.generation + 1,
                     attempt_count = 0,
                     last_attempted_at = NULL,
                     requested_at = excluded.requested_at"#,
                vec![
                    SqlValue::Text(org_id.clone()),
                    SqlValue::Text(requester_user_id.to_owned()),
                    SqlValue::Text(requested_at.to_owned()),
                ],
            )?;
        }
        Ok(org_ids.len())
    })
}

/// Lists pending `dormant_metadata_sweep_requests` for `requester_user_id`,
/// ordered by `organization_id ASC`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_dormant_metadata_sweep_requests<S: StoragePort + ?Sized>(
    storage: &mut S,
    requester_user_id: &str,
) -> Result<Vec<DormantMetadataSweepRequest>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT organization_id, requester_user_id, generation, attempt_count,
                  last_attempted_at, requested_at
           FROM "dormant_metadata_sweep_requests"
           WHERE requester_user_id = ?1
           ORDER BY organization_id ASC"#,
        vec![SqlValue::Text(requester_user_id.to_owned())],
    )?;
    let table = "dormant_metadata_sweep_requests";
    let mut out = Vec::with_capacity(res.rows.len());
    for row in &res.rows {
        out.push(DormantMetadataSweepRequest {
            organization_id: req_text(row, table, "organization_id")?,
            requester_user_id: req_text(row, table, "requester_user_id")?,
            generation: req_i64(row, table, "generation")?,
            attempt_count: req_i64(row, table, "attempt_count")?,
            last_attempted_at: opt_text(row, table, "last_attempted_at")?,
            requested_at: req_text(row, table, "requested_at")?,
        });
    }
    Ok(out)
}

/// CAS-claims one sweep attempt for `(organization_id, requester_user_id)` matching
/// `expected_generation` and `expected_attempt_count`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn claim_dormant_metadata_sweep_attempt<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    requester_user_id: &str,
    expected_generation: i64,
    expected_attempt_count: i64,
    attempted_at: &str,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"UPDATE "dormant_metadata_sweep_requests"
           SET attempt_count = attempt_count + 1,
               last_attempted_at = ?5
           WHERE organization_id = ?1
             AND requester_user_id = ?2
             AND generation = ?3
             AND attempt_count = ?4"#,
        vec![
            SqlValue::Text(organization_id.to_owned()),
            SqlValue::Text(requester_user_id.to_owned()),
            SqlValue::Integer(expected_generation),
            SqlValue::Integer(expected_attempt_count),
            SqlValue::Text(attempted_at.to_owned()),
        ],
    )?;
    Ok(res.rows_affected > 0)
}

/// CAS-completes (deletes) a sweep request matching `expected_generation`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn complete_dormant_metadata_sweep_request<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    requester_user_id: &str,
    expected_generation: i64,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"DELETE FROM "dormant_metadata_sweep_requests"
           WHERE organization_id = ?1
             AND requester_user_id = ?2
             AND generation = ?3"#,
        vec![
            SqlValue::Text(organization_id.to_owned()),
            SqlValue::Text(requester_user_id.to_owned()),
            SqlValue::Integer(expected_generation),
        ],
    )?;
    Ok(res.rows_affected > 0)
}
