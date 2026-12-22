//! Verified session root bindings (`verified_session_roots`) and immutable
//! `superseded_container_bindings` replay fences.

use crate::ports::{SqlValue, StoragePort};

use super::{RepoError, exec_sql, opt_text_bind, req_text};

/// Verified root/system-folder binding in `verified_session_roots`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedSessionRoot {
    /// Owning organization id.
    pub organization_id: String,
    /// Verified container id.
    pub container_id: String,
    /// Epoch-1 `container.create` signer user id.
    pub create_signer_user_id: String,
    /// Root container id of the path.
    pub root_container_id: String,
    /// Epoch-1 signer user id of the root container.
    pub root_create_signer_user_id: String,
    /// Parent id (`None` for a root).
    pub parent_id: Option<String>,
    /// System slot (`None` for a root).
    pub system_slot: Option<String>,
}

/// Upserts a `verified_session_roots` binding.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn upsert_verified_session_root<S: StoragePort + ?Sized>(
    storage: &mut S,
    root: &VerifiedSessionRoot,
) -> Result<(), RepoError> {
    let _ = exec_sql(
        storage,
        r#"INSERT INTO "verified_session_roots" (
             organization_id, container_id, create_signer_user_id,
             root_container_id, root_create_signer_user_id, parent_id, system_slot
           ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
           ON CONFLICT (organization_id, container_id) DO UPDATE SET
             create_signer_user_id = excluded.create_signer_user_id,
             root_container_id = excluded.root_container_id,
             root_create_signer_user_id = excluded.root_create_signer_user_id,
             parent_id = excluded.parent_id,
             system_slot = excluded.system_slot"#,
        vec![
            SqlValue::Text(root.organization_id.clone()),
            SqlValue::Text(root.container_id.clone()),
            SqlValue::Text(root.create_signer_user_id.clone()),
            SqlValue::Text(root.root_container_id.clone()),
            SqlValue::Text(root.root_create_signer_user_id.clone()),
            opt_text_bind(root.parent_id.as_deref()),
            opt_text_bind(root.system_slot.as_deref()),
        ],
    )?;
    Ok(())
}

fn query_verified_root_column<S: StoragePort + ?Sized>(
    storage: &mut S,
    sql: &str,
    bindings: Vec<SqlValue>,
    column: &'static str,
) -> Result<Option<String>, RepoError> {
    let res = exec_sql(storage, sql, bindings)?;
    res.rows
        .first()
        .map(|row| req_text(row, "verified_session_roots", column))
        .transpose()
}

/// The folder id of the verified root of `organization_id`: the one that
/// `create_signer_user_id` signed, or the first one verified when it is `None`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_verified_organization_root<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    create_signer_user_id: Option<&str>,
) -> Result<Option<String>, RepoError> {
    query_verified_root_column(
        storage,
        r#"SELECT container_id FROM "verified_session_roots"
           WHERE organization_id = ?1 AND parent_id IS NULL AND system_slot IS NULL
             AND (?2 IS NULL OR create_signer_user_id = ?2)
           ORDER BY rowid LIMIT 1"#,
        vec![
            SqlValue::Text(organization_id.to_owned()),
            opt_text_bind(create_signer_user_id),
        ],
        "container_id",
    )
}

/// Who signed the creation of `container_id`, when this install has verified it
/// as a root of `organization_id`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn get_verified_root_signer<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    container_id: &str,
) -> Result<Option<String>, RepoError> {
    query_verified_root_column(
        storage,
        r#"SELECT create_signer_user_id FROM "verified_session_roots"
           WHERE organization_id = ?1 AND container_id = ?2
             AND parent_id IS NULL AND system_slot IS NULL"#,
        vec![
            SqlValue::Text(organization_id.to_owned()),
            SqlValue::Text(container_id.to_owned()),
        ],
        "create_signer_user_id",
    )
}

/// Records an immutable `superseded_container_bindings` replay fence.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn record_superseded_container_binding<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    organization_id: &str,
    superseded_at: &str,
) -> Result<(), RepoError> {
    let _ = exec_sql(
        storage,
        r#"INSERT OR IGNORE INTO "superseded_container_bindings"
             (container_id, organization_id, superseded_at)
           VALUES (?1, ?2, ?3)"#,
        vec![
            SqlValue::Text(container_id.to_owned()),
            SqlValue::Text(organization_id.to_owned()),
            SqlValue::Text(superseded_at.to_owned()),
        ],
    )?;
    Ok(())
}

/// Checks whether the container has left the organization, or this device has replaced the
/// whole organization, which is recorded under its own id.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn is_container_binding_superseded<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    organization_id: &str,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT 1 FROM "superseded_container_bindings"
           WHERE container_id IN (?1, ?2) AND organization_id = ?2"#,
        vec![
            SqlValue::Text(container_id.to_owned()),
            SqlValue::Text(organization_id.to_owned()),
        ],
    )?;
    Ok(!res.rows.is_empty())
}
