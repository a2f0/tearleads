//! Repository for `container_role_claims`: roles that a listing gives to
//! folders, and the signed heads that confirm or refute them.

use super::container_access::CONTAINER_METADATA_APP_KIND;
use super::containers::ContainerRecord;
use super::documents::get_document;
use super::{RepoError, exec_sql, opt_text_bind, req_text};
use crate::ports::{SqlValue, StoragePort};

/// What a folder's verified signed head says about its identity.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SignedContainerIdentity<'a> {
    /// Folder the head belongs to.
    pub container_id: &'a str,
    /// Organization that owns it.
    pub organization_id: &'a str,
    /// Parent folder, or `None` for a root.
    pub parent_id: Option<&'a str>,
    /// Document that holds its encrypted name.
    pub metadata_document_id: &'a str,
    /// Its role, or `None` for an ordinary folder.
    pub system_slot: Option<&'a str>,
}

/// Whether this device verified the signed head of a folder it holds: it has
/// read the folder's name, which needs that head. Both the role and the name's
/// document are immutable, so a later listing has nothing to add.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn is_container_identity_proven<S: StoragePort + ?Sized>(
    storage: &mut S,
    held: &ContainerRecord,
) -> Result<bool, RepoError> {
    let Some(document_id) = held
        .metadata_document_id
        .as_deref()
        .filter(|_| held.server_created_at.is_some())
    else {
        return Ok(false);
    };
    let name = get_document(storage, CONTAINER_METADATA_APP_KIND, &held.id)?;
    Ok(name.is_some_and(|doc| {
        doc.document_id.as_deref() == Some(document_id) && !doc.snapshot_end_version.is_empty()
    }))
}

/// Stores the unproven role that a listing gives a folder, or removes it.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn save_container_role_claim<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    system_slot: Option<&str>,
) -> Result<(), RepoError> {
    let id = SqlValue::Text(container_id.to_owned());
    let _ = match system_slot {
        Some(slot) => exec_sql(
            storage,
            r#"INSERT INTO "container_role_claims" (container_id, system_slot)
               VALUES (?1, ?2)
               ON CONFLICT (container_id) DO UPDATE SET system_slot = excluded.system_slot"#,
            vec![id, SqlValue::Text(slot.to_owned())],
        )?,
        None => exec_sql(
            storage,
            r#"DELETE FROM "container_role_claims" WHERE container_id = ?1"#,
            vec![id],
        )?,
    };
    Ok(())
}

/// Reads the unproven role of one folder, if a listing claimed any.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn find_container_role_claim<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<Option<String>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT system_slot FROM "container_role_claims" WHERE container_id = ?1"#,
        vec![SqlValue::Text(container_id.to_owned())],
    )?;
    let slot = |row| req_text(row, "container_role_claims", "system_slot");
    res.rows.first().map(slot).transpose()
}

/// A child folder whose role a listing claims and no signed head confirms yet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClaimedContainerRole {
    /// The folder.
    pub container_id: String,
    /// Document that holds its name, as listed.
    pub metadata_document_id: String,
    /// Slot the listing gives it.
    pub system_slot: String,
}

/// Lists the unproven roles of the folders directly under `parent_id`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_claimed_child_roles<S: StoragePort + ?Sized>(
    storage: &mut S,
    parent_id: &str,
) -> Result<Vec<ClaimedContainerRole>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT r.container_id, r.system_slot, c.metadata_document_id
           FROM "container_role_claims" r
           INNER JOIN "containers" c ON c.id = r.container_id
           WHERE c.parent_id = ?1 AND c.metadata_document_id IS NOT NULL
           ORDER BY r.container_id ASC"#,
        vec![SqlValue::Text(parent_id.to_owned())],
    )?;
    let table = "container_role_claims";
    res.rows
        .iter()
        .map(|row| {
            Ok(ClaimedContainerRole {
                container_id: req_text(row, table, "container_id")?,
                metadata_document_id: req_text(row, table, "metadata_document_id")?,
                system_slot: req_text(row, table, "system_slot")?,
            })
        })
        .collect()
}

/// Takes a folder's role and name document from its verified signed head, and
/// removes what a listing claimed.
///
/// The role counts only where the head puts the folder: someone else can sign
/// any role for a folder of their own, and a listing could then show that
/// folder under this account's root.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn confirm_container_identity<S: StoragePort + ?Sized>(
    storage: &mut S,
    signed: &SignedContainerIdentity<'_>,
) -> Result<(), RepoError> {
    let _ = exec_sql(
        storage,
        r#"UPDATE "containers" SET metadata_document_id = ?4, system_slot = signed.slot
           FROM (
             SELECT CASE WHEN c.organization_id = ?2 AND c.parent_id IS ?3 THEN ?5 END AS slot
             FROM "containers" c WHERE c.id = ?1
           ) AS signed
           WHERE id = ?1 AND server_created_at IS NOT NULL
             AND (metadata_document_id IS NOT ?4 OR system_slot IS NOT signed.slot)"#,
        vec![
            SqlValue::Text(signed.container_id.to_owned()),
            SqlValue::Text(signed.organization_id.to_owned()),
            opt_text_bind(signed.parent_id),
            SqlValue::Text(signed.metadata_document_id.to_owned()),
            opt_text_bind(signed.system_slot),
        ],
    )?;
    save_container_role_claim(storage, signed.container_id, None)
}
