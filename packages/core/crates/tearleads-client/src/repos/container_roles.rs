//! Repository for `container_role_claims`: roles that a listing gives to
//! folders, and the signed heads that confirm or refute them.

use super::container_access::CONTAINER_METADATA_APP_KIND;
use super::containers::{ContainerRecord, get_container};
use super::containers_removal::{
    has_unsynced_container_structural_intent, update_unsynced_container_move_source,
};
use super::documents::get_document;
use super::refuted_container_roles::{is_slot_seeking_signed_owner, record_refuted_listed_role};
use super::{RepoError, exec_sql, opt_text_bind, req_text, run_in_savepoint};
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
/// document are immutable, so a later listing has nothing to add. A name that
/// was only given here has no verified access state, and proves nothing.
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
        doc.document_id.as_deref() == Some(document_id)
            && doc.access_state_hash.is_some()
            && !doc.snapshot_end_version.is_empty()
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

/// A folder whose role a listing claims and no signed head confirms yet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClaimedContainerRole {
    /// The folder.
    pub container_id: String,
    /// Document that holds its name, as listed.
    pub metadata_document_id: String,
    /// Organization that owns it, as listed.
    pub organization_id: String,
    /// Slot the listing gives it.
    pub system_slot: String,
}

/// Lists the unproven roles of the folders directly under `parent_id`, or of the
/// roots if there is none.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_claimed_child_roles<S: StoragePort + ?Sized>(
    storage: &mut S,
    parent_id: Option<&str>,
) -> Result<Vec<ClaimedContainerRole>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT r.container_id, r.system_slot, c.metadata_document_id, c.organization_id
           FROM "container_role_claims" r
           INNER JOIN "containers" c ON c.id = r.container_id
           WHERE c.parent_id IS ?1 AND c.metadata_document_id <> ''
           ORDER BY r.container_id ASC"#,
        vec![opt_text_bind(parent_id)],
    )?;
    let table = "container_role_claims";
    res.rows
        .iter()
        .map(|row| {
            Ok(ClaimedContainerRole {
                container_id: req_text(row, table, "container_id")?,
                metadata_document_id: req_text(row, table, "metadata_document_id")?,
                organization_id: req_text(row, table, "organization_id")?,
                system_slot: req_text(row, table, "system_slot")?,
            })
        })
        .collect()
}

/// Whether a listing gives `system_slot` to a folder of `organization_id` under
/// `parent_id`, or to one of its roots, and no signed head confirms it yet. The
/// organization's metadata folder is a root, so a claim can stand outside the
/// parent that a role is looked up under.
///
/// A claim anywhere else does not count. Confirming it could not give the role to
/// a folder under `parent_id`, and a refresh does not wait for it.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn is_container_role_claimed<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    parent_id: &str,
    system_slot: &str,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT 1 FROM "container_role_claims" r
           INNER JOIN "containers" c ON c.id = r.container_id
           WHERE r.system_slot = ?1 AND c.organization_id = ?2
             AND (c.parent_id IS NULL OR c.parent_id = ?3) LIMIT 1"#,
        vec![
            SqlValue::Text(system_slot.to_owned()),
            SqlValue::Text(organization_id.to_owned()),
            SqlValue::Text(parent_id.to_owned()),
        ],
    )?;
    Ok(!res.rows.is_empty())
}

/// Lists the folders of an organization that have the role `system_slot`, or that a listing
/// claims it for. Older versions stored roles without a check, so neither proves anything;
/// the stored ones are first.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_folders_with_role<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    system_slot: &str,
) -> Result<Vec<String>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT c.id FROM "containers" c
           LEFT JOIN "container_role_claims" r ON r.container_id = c.id
           WHERE c.organization_id = ?1 AND (c.system_slot = ?2 OR r.system_slot = ?2)
           ORDER BY c.system_slot IS NOT ?2, c.id"#,
        vec![
            SqlValue::Text(organization_id.to_owned()),
            SqlValue::Text(system_slot.to_owned()),
        ],
    )?;
    let id = |row| req_text(row, "containers", "id");
    res.rows.iter().map(id).collect()
}

/// Lists every unproven role as `(container_id, system_slot)`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_container_role_claims<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<(String, String)>, RepoError> {
    let table = "container_role_claims";
    let res = exec_sql(
        storage,
        r#"SELECT container_id, system_slot FROM "container_role_claims""#,
        Vec::new(),
    )?;
    res.rows
        .iter()
        .map(|row| {
            Ok((
                req_text(row, table, "container_id")?,
                req_text(row, table, "system_slot")?,
            ))
        })
        .collect()
}

/// Takes a folder's place, role and name document from its verified signed head,
/// and removes what a listing claimed. Returns the role that the head took away
/// from a folder that this device had believed to be a system folder.
///
/// A folder can be renamed before its head was read. The row of its name then
/// has the listed document, and everything from the signed one would be refused.
/// Its content key and place in the server's history go. The text that was read
/// from the listed document stays until the signed one is read.
///
/// The role counts only where the head puts the folder: someone else can sign
/// any role for a folder of their own, and a listing could then show that
/// folder under this account's root. A folder that the user is creating or moving
/// stays where they put it, and one that is held in another organization stays
/// there, so neither has the signed role meanwhile.
///
/// What waits for a place in the folder is not checked again here: a move changes what the
/// next listing shows of the folder, and that does it.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn confirm_container_identity<S: StoragePort + ?Sized>(
    storage: &mut S,
    signed: &SignedContainerIdentity<'_>,
) -> Result<Option<String>, RepoError> {
    run_in_savepoint(storage, "confirm_container_identity", |tx| {
        store_signed_identity(tx, signed)
    })
}

fn store_signed_identity<S: StoragePort + ?Sized>(
    storage: &mut S,
    signed: &SignedContainerIdentity<'_>,
) -> Result<Option<String>, RepoError> {
    let held = get_container(storage, signed.container_id)?;
    let held_org_id = held.as_ref().map(|h| h.organization_id.as_str());
    let believed = held
        .as_ref()
        .filter(|held| held.server_created_at.is_some())
        .and_then(|held| held.system_slot.clone());
    let claimed = find_container_role_claim(storage, signed.container_id)?;
    let is_in_signed_org = held_org_id == Some(signed.organization_id);
    let held_parent = held.as_ref().and_then(|held| held.parent_id.as_deref());
    let is_misplaced = is_in_signed_org
        && held_parent != signed.parent_id
        && !has_unsynced_container_structural_intent(storage, signed.container_id)?;
    let parent_id = if is_misplaced {
        signed.parent_id
    } else {
        held_parent
    };
    let slot = signed
        .system_slot
        .filter(|_| is_in_signed_org && parent_id == signed.parent_id);
    let _ = exec_sql(
        storage,
        r#"UPDATE "containers" SET parent_id = ?2, metadata_document_id = ?3, system_slot = ?4
           WHERE id = ?1 AND server_created_at IS NOT NULL
             AND (parent_id IS NOT ?2 OR metadata_document_id IS NOT ?3 OR system_slot IS NOT ?4)"#,
        vec![
            SqlValue::Text(signed.container_id.to_owned()),
            opt_text_bind(parent_id),
            SqlValue::Text(signed.metadata_document_id.to_owned()),
            opt_text_bind(slot),
        ],
    )?;
    let rebound = exec_sql(
        storage,
        r#"UPDATE "documents" SET document_id = ?3, access_state_hash = NULL,
             last_commit_lsn = NULL, pull_continuation = NULL, committed_version = NULL,
             content_key_bundle = NULL, sync_failure_code = NULL,
             sync_failure_message = NULL, sync_failure_attempted_at = NULL
           WHERE app_kind = ?2 AND local_id = ?1 AND document_id IS NOT ?3
             AND EXISTS (SELECT 1 FROM "containers" c
                         WHERE c.id = ?1 AND c.server_created_at IS NOT NULL)"#,
        vec![
            SqlValue::Text(signed.container_id.to_owned()),
            SqlValue::Text(CONTAINER_METADATA_APP_KIND.to_owned()),
            SqlValue::Text(signed.metadata_document_id.to_owned()),
        ],
    )?;
    if rebound.rows_affected > 0 {
        let _ = super::document_attribution::delete_document_verified_attribution(
            storage,
            CONTAINER_METADATA_APP_KIND,
            signed.container_id,
        )?;
        // Also drop any stale sync progress bound to the old metadata document
        // so a subsequent push-then-pull on the new document does not trigger
        // a late progress-rebind wipe of freshly pushed attribution rows.
        let _ = exec_sql(
            storage,
            r#"DELETE FROM "document_sync_progress"
               WHERE app_kind = ?1 AND local_id = ?2 AND document_id <> ?3"#,
            vec![
                SqlValue::Text(CONTAINER_METADATA_APP_KIND.to_owned()),
                SqlValue::Text(signed.container_id.to_owned()),
                SqlValue::Text(signed.metadata_document_id.to_owned()),
            ],
        )?;
    }
    save_container_role_claim(storage, signed.container_id, None)?;
    // The user's own move of the folder starts from there. It goes back there if it is
    // cancelled, so a listing alone cannot say it.
    if is_in_signed_org {
        let _ =
            update_unsynced_container_move_source(storage, signed.container_id, signed.parent_id)?;
    }
    let stored_slot =
        get_container(storage, signed.container_id)?.and_then(|held| held.system_slot);
    if believed.is_none() {
        let is_false_for_org = |slot: &str| {
            signed.system_slot != Some(slot) || held_org_id != Some(signed.organization_id)
        };
        let seeking_org = held_org_id.unwrap_or(signed.organization_id);
        if let Some(ref slot) = claimed
            && stored_slot.as_deref() != Some(slot.as_str())
            && is_false_for_org(slot)
            && is_slot_seeking_signed_owner(storage, seeking_org, signed.container_id, slot)?
        {
            record_refuted_listed_role(storage, signed.container_id, slot)?;
        }
        return Ok(None);
    }
    if stored_slot == believed {
        return Ok(None);
    }
    Ok(believed)
}
