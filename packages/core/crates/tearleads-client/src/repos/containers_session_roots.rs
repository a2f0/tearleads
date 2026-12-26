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

/// The folder ids of the verified roots of `organization_id`, the first one verified
/// first. With `create_signer_user_id`, only those that this user signed.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_verified_organization_roots<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    create_signer_user_id: Option<&str>,
) -> Result<Vec<String>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT container_id FROM "verified_session_roots"
           WHERE organization_id = ?1 AND parent_id IS NULL AND system_slot IS NULL
             AND (?2 IS NULL OR create_signer_user_id = ?2)
           ORDER BY rowid"#,
        vec![
            SqlValue::Text(organization_id.to_owned()),
            opt_text_bind(create_signer_user_id),
        ],
    )?;
    res.rows
        .iter()
        .map(|row| req_text(row, "verified_session_roots", "container_id"))
        .collect()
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
    let res = exec_sql(
        storage,
        r#"SELECT create_signer_user_id FROM "verified_session_roots"
           WHERE organization_id = ?1 AND container_id = ?2
             AND parent_id IS NULL AND system_slot IS NULL"#,
        vec![
            SqlValue::Text(organization_id.to_owned()),
            SqlValue::Text(container_id.to_owned()),
        ],
    )?;
    res.rows
        .first()
        .map(|row| req_text(row, "verified_session_roots", "create_signer_user_id"))
        .transpose()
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

/// Signed epoch-1 `container.create` statement for a personal-organization root
/// stored in `personal_root_proofs` so backups can carry it for offline
/// cryptographic verification before first sign-in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PersonalRootProof {
    /// Personal organization id derived from `container_id`.
    pub organization_id: String,
    /// Root container id.
    pub container_id: String,
    /// User id recorded in the signed `container.create` event.
    pub signer_user_id: String,
    /// Hex SHA-256 fingerprint of the root signing public key.
    pub signer_key_fingerprint: String,
    /// Canonical JSON of the signed epoch-1 `AccessEvent`.
    pub event_json: String,
    /// Canonical JSON of the epoch-1 `container.create` body.
    pub body_json: String,
    /// ISO-8601 timestamp when stored locally.
    pub updated_at: String,
}

/// Upserts a signed personal-root creation proof into `personal_root_proofs`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn upsert_personal_root_proof<S: StoragePort + ?Sized>(
    storage: &mut S,
    proof: &PersonalRootProof,
) -> Result<(), RepoError> {
    let _ = exec_sql(
        storage,
        r#"INSERT INTO "personal_root_proofs" (
             organization_id, container_id, signer_user_id,
             signer_key_fingerprint, event_json, body_json, updated_at
           ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
           ON CONFLICT (organization_id, container_id) DO UPDATE SET
             signer_user_id = excluded.signer_user_id,
             signer_key_fingerprint = excluded.signer_key_fingerprint,
             event_json = excluded.event_json,
             body_json = excluded.body_json,
             updated_at = excluded.updated_at"#,
        vec![
            SqlValue::Text(proof.organization_id.clone()),
            SqlValue::Text(proof.container_id.clone()),
            SqlValue::Text(proof.signer_user_id.clone()),
            SqlValue::Text(proof.signer_key_fingerprint.clone()),
            SqlValue::Text(proof.event_json.clone()),
            SqlValue::Text(proof.body_json.clone()),
            SqlValue::Text(proof.updated_at.clone()),
        ],
    )?;
    Ok(())
}

/// Inserts a signed personal-root proof only when no row already exists for
/// `(organization_id, container_id)`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn insert_personal_root_proof_if_absent<S: StoragePort + ?Sized>(
    storage: &mut S,
    proof: &PersonalRootProof,
) -> Result<(), RepoError> {
    let _ = exec_sql(
        storage,
        r#"INSERT OR IGNORE INTO "personal_root_proofs" (
             organization_id, container_id, signer_user_id,
             signer_key_fingerprint, event_json, body_json, updated_at
           ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)"#,
        vec![
            SqlValue::Text(proof.organization_id.clone()),
            SqlValue::Text(proof.container_id.clone()),
            SqlValue::Text(proof.signer_user_id.clone()),
            SqlValue::Text(proof.signer_key_fingerprint.clone()),
            SqlValue::Text(proof.event_json.clone()),
            SqlValue::Text(proof.body_json.clone()),
            SqlValue::Text(proof.updated_at.clone()),
        ],
    )?;
    Ok(())
}

/// Lists all stored `personal_root_proofs` rows.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_personal_root_proofs<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<PersonalRootProof>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT organization_id, container_id, signer_user_id,
                  signer_key_fingerprint, event_json, body_json, updated_at
           FROM "personal_root_proofs""#,
        Vec::new(),
    )?;
    res.rows
        .iter()
        .map(|row| {
            let mut r = super::RowReader::new(row, "personal_root_proofs");
            let rec = PersonalRootProof {
                organization_id: r.req_text("organization_id"),
                container_id: r.req_text("container_id"),
                signer_user_id: r.req_text("signer_user_id"),
                signer_key_fingerprint: r.req_text("signer_key_fingerprint"),
                event_json: r.req_text("event_json"),
                body_json: r.req_text("body_json"),
                updated_at: r.req_text("updated_at"),
            };
            r.finish(rec)
        })
        .collect()
}

/// Immutable replay fence row in `superseded_container_bindings`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SupersededContainerBinding {
    /// Superseded container id, or replaced organization id.
    pub container_id: String,
    /// Organization the container left (or the replaced organization).
    pub organization_id: String,
    /// ISO-8601 timestamp when recorded.
    pub superseded_at: String,
}

/// Lists all stored `superseded_container_bindings` rows.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_superseded_container_bindings<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<SupersededContainerBinding>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT container_id, organization_id, superseded_at
           FROM "superseded_container_bindings""#,
        Vec::new(),
    )?;
    res.rows
        .iter()
        .map(|row| {
            let mut r = super::RowReader::new(row, "superseded_container_bindings");
            let rec = SupersededContainerBinding {
                container_id: r.req_text("container_id"),
                organization_id: r.req_text("organization_id"),
                superseded_at: r.req_text("superseded_at"),
            };
            r.finish(rec)
        })
        .collect()
}

/// Reads the `personal_root_proofs` row for `(organization_id, container_id)`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_personal_root_proof<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    container_id: &str,
) -> Result<Option<PersonalRootProof>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT organization_id, container_id, signer_user_id,
                  signer_key_fingerprint, event_json, body_json, updated_at
           FROM "personal_root_proofs"
           WHERE organization_id = ?1 AND container_id = ?2"#,
        vec![
            SqlValue::Text(organization_id.to_owned()),
            SqlValue::Text(container_id.to_owned()),
        ],
    )?;
    let Some(row) = res.rows.first() else {
        return Ok(None);
    };
    let mut r = super::RowReader::new(row, "personal_root_proofs");
    let rec = PersonalRootProof {
        organization_id: r.req_text("organization_id"),
        container_id: r.req_text("container_id"),
        signer_user_id: r.req_text("signer_user_id"),
        signer_key_fingerprint: r.req_text("signer_key_fingerprint"),
        event_json: r.req_text("event_json"),
        body_json: r.req_text("body_json"),
        updated_at: r.req_text("updated_at"),
    };
    r.finish(rec).map(Some)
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
