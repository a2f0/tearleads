//! Repositories for `container_metadata_revalidations`,
//! `dormant_container_metadata`, and `dormant_metadata_sweep_requests`.

use crate::ports::{SqlRow, SqlValue, StoragePort};

pub use super::dormant_metadata::{
    DormantContainerMetadata, DormantMetadataSweepRequest, claim_dormant_metadata_sweep_attempt,
    clear_dormant_container_metadata, complete_dormant_metadata_sweep_request,
    list_dormant_container_metadata_by_org, list_dormant_metadata_sweep_requests,
    list_dormant_organization_ids, request_dormant_metadata_sweeps_for_user,
    retain_dormant_container_metadata,
};
use super::{RepoError, exec_sql, req_i64, req_text};

/// Persisted row in `container_metadata_revalidations`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContainerMetadataRevalidation {
    /// Metadata document id (primary key).
    pub document_id: String,
    /// Highest server-advertised update count requiring revalidation.
    pub advertised_update_count: i64,
    /// Monotonic revision token used for CAS settlement.
    pub revision: String,
    /// ISO-8601 timestamp when requested.
    pub requested_at: String,
}

fn parse_meta_reval(row: &SqlRow) -> Result<ContainerMetadataRevalidation, RepoError> {
    let table = "container_metadata_revalidations";
    Ok(ContainerMetadataRevalidation {
        document_id: req_text(row, table, "document_id")?,
        advertised_update_count: req_i64(row, table, "advertised_update_count")?,
        revision: req_text(row, table, "revision")?,
        requested_at: req_text(row, table, "requested_at")?,
    })
}

/// Upserts a `container_metadata_revalidations` request, keeping
/// `MAX(stored.advertised_update_count, candidate)` so a lagging replica never
/// lowers revalidation debt.
///
/// # Errors
/// Returns [`RepoError::InvalidInput`] or [`RepoError::Storage`].
pub fn request_container_metadata_revalidation<S: StoragePort + ?Sized>(
    storage: &mut S,
    entry: &ContainerMetadataRevalidation,
) -> Result<(), RepoError> {
    if entry.document_id.is_empty()
        || entry.revision.is_empty()
        || entry.advertised_update_count < 0
    {
        return Err(RepoError::invalid_input(
            "invalid container metadata revalidation entry",
        ));
    }
    let _ = exec_sql(
        storage,
        r#"INSERT INTO "container_metadata_revalidations"
             (document_id, advertised_update_count, revision, requested_at)
           VALUES (?1, ?2, ?3, ?4)
           ON CONFLICT (document_id) DO UPDATE SET
             advertised_update_count = MAX(
               container_metadata_revalidations.advertised_update_count,
               excluded.advertised_update_count
             ),
             revision = excluded.revision,
             requested_at = excluded.requested_at"#,
        vec![
            SqlValue::Text(entry.document_id.clone()),
            SqlValue::Integer(entry.advertised_update_count),
            SqlValue::Text(entry.revision.clone()),
            SqlValue::Text(entry.requested_at.clone()),
        ],
    )?;
    Ok(())
}

/// Deletes revalidations of metadata documents that no container names any more.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn forget_unheld_container_metadata_revalidations<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<u64, RepoError> {
    let res = exec_sql(
        storage,
        r#"DELETE FROM "container_metadata_revalidations"
           WHERE NOT EXISTS (
             SELECT 1 FROM "containers" c
             WHERE c.metadata_document_id = container_metadata_revalidations.document_id
           )"#,
        Vec::new(),
    )?;
    Ok(res.rows_affected)
}

/// Reads the pending revalidation of one metadata document, if any.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn find_container_metadata_revalidation<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
) -> Result<Option<ContainerMetadataRevalidation>, RepoError> {
    let sql = r#"SELECT document_id, advertised_update_count, revision, requested_at
                 FROM "container_metadata_revalidations" WHERE document_id = ?1"#;
    let res = exec_sql(storage, sql, vec![SqlValue::Text(document_id.to_owned())])?;
    res.rows.first().map(parse_meta_reval).transpose()
}

/// Lists all pending `container_metadata_revalidations`, ordered by `document_id ASC`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_container_metadata_revalidations<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<ContainerMetadataRevalidation>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT document_id, advertised_update_count, revision, requested_at
           FROM "container_metadata_revalidations"
           ORDER BY document_id ASC"#,
        Vec::new(),
    )?;
    res.rows.iter().map(parse_meta_reval).collect()
}

/// CAS-settles a `container_metadata_revalidations` row matching `expected_revision`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn settle_container_metadata_revalidation<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
    expected_revision: &str,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"DELETE FROM "container_metadata_revalidations"
           WHERE document_id = ?1 AND revision = ?2"#,
        vec![
            SqlValue::Text(document_id.to_owned()),
            SqlValue::Text(expected_revision.to_owned()),
        ],
    )?;
    Ok(res.rows_affected > 0)
}
