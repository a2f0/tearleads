//! Repositories for `document_discovery_heads` and `document_listing_revalidations`.

use crate::ports::{SqlRow, SqlValue, StoragePort};

use super::document_discovery::is_discovery_generation_current;
use super::{RepoError, exec_sql, req_i64, req_text, run_in_savepoint};

/// Cached verified discovery head in `document_discovery_heads`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentDiscoveryHead {
    /// Document id.
    pub document_id: String,
    /// Owning organization id.
    pub organization_id: String,
    /// Verified manifest hash.
    pub manifest_hash: String,
    /// Monotonic access epoch.
    pub access_epoch: i64,
    /// Serialized container links JSON.
    pub links_json: String,
}

/// Monotonically upserts a `document_discovery_heads` row (never regresses
/// `access_epoch` and rejects same-epoch `manifest_hash` equivocation),
/// optionally gated by `generation`.
///
/// # Errors
/// Returns [`RepoError::EquivocationDetected`], [`RepoError::Storage`], or
/// [`RepoError::CorruptRow`].
pub fn save_document_discovery_head<S: StoragePort + ?Sized>(
    storage: &mut S,
    head: &DocumentDiscoveryHead,
    generation: Option<i64>,
) -> Result<bool, RepoError> {
    run_in_savepoint(storage, "save_discovery_head", |tx| {
        if let Some(gen_val) = generation
            && !is_discovery_generation_current(tx, gen_val)?
        {
            return Ok(false);
        }
        let existing = exec_sql(
            tx,
            r#"SELECT manifest_hash, access_epoch
               FROM "document_discovery_heads"
               WHERE document_id = ?1 AND organization_id = ?2"#,
            vec![
                SqlValue::Text(head.document_id.clone()),
                SqlValue::Text(head.organization_id.clone()),
            ],
        )?;
        if let Some(row) = existing.rows.first() {
            let stored_epoch = req_i64(row, "document_discovery_heads", "access_epoch")?;
            let stored_hash = req_text(row, "document_discovery_heads", "manifest_hash")?;
            if stored_epoch > head.access_epoch {
                return Ok(false);
            }
            if stored_epoch == head.access_epoch && stored_hash != head.manifest_hash {
                return Err(RepoError::EquivocationDetected {
                    scope: format!(
                        "document_discovery_heads:{}:{}",
                        head.organization_id, head.document_id
                    ),
                    detail: format!(
                        "conflicting manifest_hash at access_epoch {stored_epoch}: stored {stored_hash}, got {}",
                        head.manifest_hash
                    ),
                });
            }
        }
        let res = exec_sql(
            tx,
            r#"INSERT INTO "document_discovery_heads"
                 (document_id, organization_id, manifest_hash, access_epoch, links_json)
               VALUES (?1, ?2, ?3, ?4, ?5)
               ON CONFLICT (document_id, organization_id) DO UPDATE SET
                 manifest_hash = excluded.manifest_hash,
                 access_epoch = excluded.access_epoch,
                 links_json = excluded.links_json"#,
            vec![
                SqlValue::Text(head.document_id.clone()),
                SqlValue::Text(head.organization_id.clone()),
                SqlValue::Text(head.manifest_hash.clone()),
                SqlValue::Integer(head.access_epoch),
                SqlValue::Text(head.links_json.clone()),
            ],
        )?;
        Ok(res.rows_affected > 0)
    })
}

/// Reads a `document_discovery_heads` row matching `(document_id, manifest_hash)`,
/// verifying it has not been purged in `document_purge_checkpoints` and matches
/// any stored `access_manifest_checkpoints` entry.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_document_discovery_head<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
    manifest_hash: &str,
) -> Result<Option<DocumentDiscoveryHead>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT h.document_id, h.organization_id, h.manifest_hash, h.access_epoch, h.links_json
           FROM "document_discovery_heads" h
           WHERE h.document_id = ?1
             AND h.manifest_hash = ?2
             AND NOT EXISTS (
               SELECT 1 FROM "document_purge_checkpoints" p
               WHERE p.document_id = h.document_id
             )
             AND NOT EXISTS (
               SELECT 1 FROM "access_manifest_checkpoints" c
               WHERE c.object_kind = 'document'
                 AND c.organization_id = h.organization_id
                 AND c.object_id = h.document_id
                 AND (c.epoch > h.access_epoch
                      OR (c.epoch = h.access_epoch AND c.manifest_hash != h.manifest_hash))
             )
           LIMIT 1"#,
        vec![
            SqlValue::Text(document_id.to_owned()),
            SqlValue::Text(manifest_hash.to_owned()),
        ],
    )?;
    let Some(row) = res.rows.first() else {
        return Ok(None);
    };
    let table = "document_discovery_heads";
    Ok(Some(DocumentDiscoveryHead {
        document_id: req_text(row, table, "document_id")?,
        organization_id: req_text(row, table, "organization_id")?,
        manifest_hash: req_text(row, table, "manifest_hash")?,
        access_epoch: req_i64(row, table, "access_epoch")?,
        links_json: req_text(row, table, "links_json")?,
    }))
}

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

fn parse_listing_reval(row: &SqlRow) -> Result<DocumentListingRevalidation, RepoError> {
    let table = "document_listing_revalidations";
    Ok(DocumentListingRevalidation {
        local_id: req_text(row, table, "local_id")?,
        document_id: req_text(row, table, "document_id")?,
        advertised_update_count: req_i64(row, table, "advertised_update_count")?,
        advertised_access_epoch: req_i64(row, table, "advertised_access_epoch")?,
        revision: req_text(row, table, "revision")?,
        requested_at: req_text(row, table, "requested_at")?,
    })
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
            let _ = exec_sql(
                tx,
                r#"INSERT INTO "document_listing_revalidations"
                     (local_id, document_id, advertised_update_count,
                      advertised_access_epoch, revision, requested_at)
                   VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                   ON CONFLICT (local_id) DO UPDATE SET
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
                     END"#,
                vec![
                    SqlValue::Text(req.local_id.clone()),
                    SqlValue::Text(req.document_id.clone()),
                    SqlValue::Integer(req.advertised_update_count),
                    SqlValue::Integer(req.advertised_access_epoch),
                    SqlValue::Text(req.revision.clone()),
                    SqlValue::Text(req.requested_at.clone()),
                ],
            )?;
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
    let res = exec_sql(
        storage,
        r#"SELECT local_id, document_id, advertised_update_count,
                  advertised_access_epoch, revision, requested_at
           FROM "document_listing_revalidations"
           WHERE local_id = ?1 AND document_id = ?2"#,
        vec![
            SqlValue::Text(local_id.to_owned()),
            SqlValue::Text(document_id.to_owned()),
        ],
    )?;
    res.rows.first().map(parse_listing_reval).transpose()
}

/// Lists all owed `document_listing_revalidations`, ordered by `document_id ASC, local_id ASC`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_owed_document_listing_revalidations<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<DocumentListingRevalidation>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT local_id, document_id, advertised_update_count,
                  advertised_access_epoch, revision, requested_at
           FROM "document_listing_revalidations"
           ORDER BY document_id ASC, local_id ASC"#,
        Vec::new(),
    )?;
    res.rows.iter().map(parse_listing_reval).collect()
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
    let res = exec_sql(
        storage,
        r#"DELETE FROM "document_listing_revalidations"
           WHERE local_id = ?1 AND revision = ?2"#,
        vec![
            SqlValue::Text(local_id.to_owned()),
            SqlValue::Text(expected_revision.to_owned()),
        ],
    )?;
    Ok(res.rows_affected > 0)
}
