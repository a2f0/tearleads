//! Which organization this device has an object in: what a folder's row says, what
//! stays of it once the row is gone, and the way back for a row that a false
//! listing had moved.

use crate::ports::{SqlValue, StoragePort};

use super::{RepoError, exec_sql, opt_text_bind, req_text, run_in_savepoint};

/// Where a folder was listed, and when this device first saw it there.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListedContainerOrganization {
    /// The organization of the listing.
    pub organization_id: String,
    /// When this device made the row.
    pub listed_at: String,
}

/// Where a folder is according to its signed manifest.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct SignedContainerPlace {
    /// Owning organization id.
    pub organization_id: String,
    /// Parent container id, or `None` for a root.
    pub parent_id: Option<String>,
    /// The document that holds the folder's name.
    pub metadata_document_id: Option<String>,
    /// The system slot the folder fills, if any.
    pub system_slot: Option<String>,
}

/// Remembers the organizations of folders whose rows are about to be removed, so
/// that listing one of them again cannot move it. What was remembered first stays.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub(super) fn remember_container_organizations<S: StoragePort + ?Sized>(
    storage: &mut S,
    id_rows: &[Vec<SqlValue>],
) -> Result<(), RepoError> {
    let _ = storage.exec_many(
        r#"INSERT OR IGNORE INTO "container_sync_watermarks"
             (lane_kind, lane_id, watermark_updated_at, watermark_id, cursor_format)
           SELECT 'container_organization', id, local_created_at, organization_id, 2
           FROM "containers" WHERE id = ?1 AND organization_id <> ''"#,
        id_rows,
    )?;
    Ok(())
}

/// The organization in a folder's row, or the remembered one if the row is gone or
/// names none.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_listed_container_organization<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<Option<ListedContainerOrganization>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT 0 AS remembered, organization_id, local_created_at AS listed_at
           FROM "containers" WHERE id = ?1 AND organization_id <> ''
           UNION ALL
           SELECT 1, watermark_id, watermark_updated_at FROM "container_sync_watermarks"
           WHERE lane_kind = 'container_organization' AND lane_id = ?1
           ORDER BY remembered LIMIT 1"#,
        vec![SqlValue::Text(container_id.to_owned())],
    )?;
    let decode = |row| {
        Ok(ListedContainerOrganization {
            organization_id: req_text(row, "containers", "organization_id")?,
            listed_at: req_text(row, "containers", "listed_at")?,
        })
    };
    res.rows.first().map(decode).transpose()
}

/// The organizations that this device has a document in: its own, and those of the
/// folders that hold it or that it names.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_document_organizations<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
) -> Result<Vec<String>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT organization_id FROM "document_projection"
           WHERE document_id = ?1 AND organization_id <> ''
           UNION
           SELECT organization_id FROM "containers"
           WHERE organization_id <> '' AND (
             metadata_document_id = ?1
             OR id IN (SELECT container_id FROM "document_container_projection"
                       WHERE document_id = ?1)
             OR id IN (SELECT container_id FROM "document_projection" WHERE document_id = ?1))
           UNION
           SELECT watermark_id AS organization_id FROM "container_sync_watermarks"
           WHERE lane_kind = 'container_organization' AND lane_id IN (
             SELECT local_id FROM "documents"
             WHERE app_kind = 'container-metadata' AND document_id = ?1
             UNION ALL
             SELECT container_id FROM "document_projection" WHERE document_id = ?1)"#,
        vec![SqlValue::Text(document_id.to_owned())],
    )?;
    res.rows
        .iter()
        .map(|row| req_text(row, "containers", "organization_id"))
        .collect()
}

/// Puts a folder back where its signed manifest has it, after a false listing had
/// put it elsewhere. Only this moves a folder to another organization.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn return_container_to_signed_place<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    place: &SignedContainerPlace,
) -> Result<(), RepoError> {
    run_in_savepoint(storage, "return_container", |tx| {
        let _ = exec_sql(
            tx,
            r#"UPDATE "containers" SET
                 organization_id = ?2, parent_id = ?3, metadata_document_id = ?4, system_slot = ?5,
                 server_updated_at = NULL
               WHERE id = ?1"#,
            vec![
                SqlValue::Text(container_id.to_owned()),
                SqlValue::Text(place.organization_id.clone()),
                opt_text_bind(place.parent_id.as_deref()),
                opt_text_bind(place.metadata_document_id.as_deref()),
                opt_text_bind(place.system_slot.as_deref()),
            ],
        )?;
        let _ = exec_sql(
            tx,
            r#"UPDATE "container_sync_watermarks" SET watermark_id = ?2
               WHERE lane_kind = 'container_organization' AND lane_id = ?1"#,
            vec![
                SqlValue::Text(container_id.to_owned()),
                SqlValue::Text(place.organization_id.clone()),
            ],
        )?;
        Ok(())
    })
}
