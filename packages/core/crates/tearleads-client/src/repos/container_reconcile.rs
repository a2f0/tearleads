//! Repositories for `container_metadata_revalidations` and
//! `dormant_container_metadata`.

use crate::ports::StoragePort;

pub use super::dormant_metadata::{
    DormantContainerMetadata, clear_dormant_container_metadata,
    list_dormant_container_metadata_by_org, retain_dormant_container_metadata,
};
use super::{RepoError, TableRow, exec_changed, exec_sql, query_first, table_row, text_binds};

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

table_row! { ContainerMetadataRevalidation in "container_metadata_revalidations" =>
    document_id, advertised_update_count, revision, requested_at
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
    entry.insert(
        storage,
        "ON CONFLICT (document_id) DO UPDATE SET
             advertised_update_count = MAX(
               container_metadata_revalidations.advertised_update_count,
               excluded.advertised_update_count
             ),
             revision = excluded.revision,
             requested_at = excluded.requested_at",
    )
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
    query_first(
        storage,
        sql,
        text_binds(&[document_id]),
        ContainerMetadataRevalidation::decode,
    )
}

/// Lists all pending `container_metadata_revalidations`, ordered by `document_id ASC`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_container_metadata_revalidations<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<ContainerMetadataRevalidation>, RepoError> {
    ContainerMetadataRevalidation::all(storage, "ORDER BY document_id ASC", Vec::new())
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
    exec_changed(
        storage,
        r#"DELETE FROM "container_metadata_revalidations"
           WHERE document_id = ?1 AND revision = ?2"#,
        text_binds(&[document_id, expected_revision]),
    )
}
