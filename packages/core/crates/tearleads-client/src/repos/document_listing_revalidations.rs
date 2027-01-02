//! Reads that documents owe because a listing showed them changed
//! (`document_listing_revalidations`).

use crate::ports::StoragePort;

use super::{
    RepoError, TableRow, WritableRow, exec_changed, exec_sql, run_in_savepoint, text_binds,
    writable_row,
};

/// Persisted row in `document_listing_revalidations`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentListingRevalidation {
    /// Local document id (primary key).
    pub local_id: String,
    /// Remote document id.
    pub document_id: String,
    /// Highest server-advertised update count.
    pub advertised_update_count: i64,
    /// Highest server-advertised access epoch.
    pub advertised_access_epoch: i64,
    /// CAS revision token.
    pub revision: String,
    /// ISO-8601 request timestamp.
    pub requested_at: String,
}

writable_row! { DocumentListingRevalidation in "document_listing_revalidations" =>
    local_id, document_id, advertised_update_count, advertised_access_epoch, revision,
    requested_at
}

/// Upserts `document_listing_revalidations`, preserving `revision` and
/// `requested_at` when an already-recorded row for the same `document_id`
/// already covers the advertised epoch and update count.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn request_document_listing_revalidations<S: StoragePort + ?Sized>(
    storage: &mut S,
    requests: &[DocumentListingRevalidation],
) -> Result<(), RepoError> {
    if requests.is_empty() {
        return Ok(());
    }
    run_in_savepoint(storage, "request_doc_listing_reval", |tx| {
        for req in requests {
            req.insert(tx, "ON CONFLICT (local_id) DO UPDATE SET
                     document_id = excluded.document_id,
                     advertised_update_count = CASE
                       WHEN document_listing_revalidations.document_id = excluded.document_id
                       THEN MAX(document_listing_revalidations.advertised_update_count, excluded.advertised_update_count)
                       ELSE excluded.advertised_update_count
                     END,
                     advertised_access_epoch = CASE
                       WHEN document_listing_revalidations.document_id = excluded.document_id
                       THEN MAX(document_listing_revalidations.advertised_access_epoch, excluded.advertised_access_epoch)
                       ELSE excluded.advertised_access_epoch
                     END,
                     revision = CASE
                       WHEN document_listing_revalidations.document_id = excluded.document_id
                        AND excluded.advertised_access_epoch <= document_listing_revalidations.advertised_access_epoch
                        AND excluded.advertised_update_count <= document_listing_revalidations.advertised_update_count
                       THEN document_listing_revalidations.revision
                       ELSE excluded.revision
                     END,
                     requested_at = CASE
                       WHEN document_listing_revalidations.document_id = excluded.document_id
                        AND excluded.advertised_access_epoch <= document_listing_revalidations.advertised_access_epoch
                        AND excluded.advertised_update_count <= document_listing_revalidations.advertised_update_count
                       THEN document_listing_revalidations.requested_at
                       ELSE excluded.requested_at
                     END")?;
        }
        Ok(())
    })
}

/// Finds a pending listing revalidation matching both `local_id` and `document_id`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn find_document_listing_revalidation<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
    document_id: &str,
) -> Result<Option<DocumentListingRevalidation>, RepoError> {
    DocumentListingRevalidation::first(
        storage,
        "WHERE local_id = ?1 AND document_id = ?2",
        text_binds(&[local_id, document_id]),
    )
}

/// Lists all owed `document_listing_revalidations`, ordered by `document_id ASC, local_id ASC`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_owed_document_listing_revalidations<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<DocumentListingRevalidation>, RepoError> {
    DocumentListingRevalidation::all(
        storage,
        "ORDER BY document_id ASC, local_id ASC",
        Vec::new(),
    )
}

/// Deletes listing revalidations whose `(local_id, document_id)` is no longer
/// held in `documents` (`app_kind = 'documents'`) or in any folder. A note that
/// left its last folder may not be readable any more, and a folder that lists it
/// again owes the read anew.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn forget_unheld_document_listing_revalidations<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<u64, RepoError> {
    let res = exec_sql(
        storage,
        r#"DELETE FROM "document_listing_revalidations"
           WHERE NOT EXISTS (
             SELECT 1 FROM "documents" d
             WHERE d.app_kind = 'documents'
               AND d.local_id = document_listing_revalidations.local_id
               AND d.document_id = document_listing_revalidations.document_id
           )
           OR NOT EXISTS (
             SELECT 1 FROM "document_container_projection" l
             WHERE l.document_id = document_listing_revalidations.document_id
           )"#,
        Vec::new(),
    )?;
    Ok(res.rows_affected)
}

/// CAS-settles a listing revalidation matching `(local_id, expected_revision)`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn settle_document_listing_revalidation<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
    expected_revision: &str,
) -> Result<bool, RepoError> {
    exec_changed(
        storage,
        r#"DELETE FROM "document_listing_revalidations"
           WHERE local_id = ?1 AND revision = ?2"#,
        text_binds(&[local_id, expected_revision]),
    )
}
