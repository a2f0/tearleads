//! Repositories for `principal_policy_bundle_references` and
//! `principal_mutation_journal`.

use crate::ports::{SqlValue, StoragePort};

use super::typed_places::encode_json_string_array;
use super::{RepoError, exec_sql, req_i64, req_text, run_in_savepoint};

/// Secondary reference index entry in `principal_policy_bundle_references`.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct PrincipalPolicyBundleReference {
    /// Principal type.
    pub principal_type: String,
    /// Principal id.
    pub principal_id: String,
    /// Referenced policy version.
    pub version: i64,
    /// Referenced policy state hash.
    pub state_hash: String,
    /// Key epoch at that state.
    pub key_epoch: i64,
    /// Key fingerprint at that state.
    pub key_fingerprint: String,
    /// Enclosing bundle head version.
    pub bundle_version: i64,
    /// Enclosing bundle head state hash.
    pub bundle_state_hash: String,
}

/// Indexes `references` in `principal_policy_bundle_references`, rejecting
/// equivocation where one `(principal_type, principal_id, version, state_hash,
/// key_epoch, key_fingerprint)` maps to conflicting `(bundle_version, bundle_state_hash)`.
///
/// # Errors
/// Returns [`RepoError::EquivocationDetected`] or [`RepoError::Storage`].
pub fn index_principal_policy_bundle_references<S: StoragePort + ?Sized>(
    storage: &mut S,
    references: &[PrincipalPolicyBundleReference],
) -> Result<(), RepoError> {
    if references.is_empty() {
        return Ok(());
    }
    run_in_savepoint(storage, "index_policy_refs", |tx| {
        for r in references {
            let existing = exec_sql(
                tx,
                r#"SELECT bundle_version, bundle_state_hash
                   FROM "principal_policy_bundle_references"
                   WHERE principal_type = ?1
                     AND principal_id = ?2
                     AND version = ?3
                     AND state_hash = ?4
                     AND key_epoch = ?5
                     AND key_fingerprint = ?6
                     AND (bundle_version = ?7 OR bundle_state_hash = ?8)"#,
                vec![
                    SqlValue::Text(r.principal_type.clone()),
                    SqlValue::Text(r.principal_id.clone()),
                    SqlValue::Integer(r.version),
                    SqlValue::Text(r.state_hash.clone()),
                    SqlValue::Integer(r.key_epoch),
                    SqlValue::Text(r.key_fingerprint.clone()),
                    SqlValue::Integer(r.bundle_version),
                    SqlValue::Text(r.bundle_state_hash.clone()),
                ],
            )?;
            let table = "principal_policy_bundle_references";
            for row in &existing.rows {
                let stored_ver = req_i64(row, table, "bundle_version")?;
                let stored_hash = req_text(row, table, "bundle_state_hash")?;
                if stored_ver != r.bundle_version || stored_hash != r.bundle_state_hash {
                    return Err(RepoError::EquivocationDetected {
                        scope: format!("{}:{}", r.principal_type, r.principal_id),
                        detail: format!(
                            "conflicting bundle reference head ({stored_ver}, {stored_hash}) vs ({}, {})",
                            r.bundle_version, r.bundle_state_hash
                        ),
                    });
                }
            }
            let _ = exec_sql(
                tx,
                r#"INSERT OR IGNORE INTO "principal_policy_bundle_references"
                     (principal_type, principal_id, version, state_hash,
                      key_epoch, key_fingerprint, bundle_version, bundle_state_hash)
                   VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)"#,
                vec![
                    SqlValue::Text(r.principal_type.clone()),
                    SqlValue::Text(r.principal_id.clone()),
                    SqlValue::Integer(r.version),
                    SqlValue::Text(r.state_hash.clone()),
                    SqlValue::Integer(r.key_epoch),
                    SqlValue::Text(r.key_fingerprint.clone()),
                    SqlValue::Integer(r.bundle_version),
                    SqlValue::Text(r.bundle_state_hash.clone()),
                ],
            )?;
        }
        Ok(())
    })
}

/// Finds all indexed `(bundle_state_hash, bundle_version)` heads covering a
/// specific referenced policy state, checking that no two distinct
/// `bundle_state_hash` values claim the same `bundle_version`.
///
/// # Errors
/// Returns [`RepoError::EquivocationDetected`], [`RepoError::Storage`], or
/// [`RepoError::CorruptRow`].
pub fn find_indexed_bundle_heads<S: StoragePort + ?Sized>(
    storage: &mut S,
    principal_type: &str,
    principal_id: &str,
    version: i64,
    state_hash: &str,
    key_epoch: i64,
    key_fingerprint: &str,
) -> Result<Vec<(String, i64)>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT bundle_state_hash, bundle_version
           FROM "principal_policy_bundle_references"
           WHERE principal_type = ?1
             AND principal_id = ?2
             AND version = ?3
             AND state_hash = ?4
             AND key_epoch = ?5
             AND key_fingerprint = ?6
           ORDER BY bundle_version DESC, bundle_state_hash ASC"#,
        vec![
            SqlValue::Text(principal_type.to_owned()),
            SqlValue::Text(principal_id.to_owned()),
            SqlValue::Integer(version),
            SqlValue::Text(state_hash.to_owned()),
            SqlValue::Integer(key_epoch),
            SqlValue::Text(key_fingerprint.to_owned()),
        ],
    )?;
    let table = "principal_policy_bundle_references";
    let mut prev: Option<(i64, String)> = None;
    let mut out = Vec::with_capacity(res.rows.len());
    for row in &res.rows {
        let b_hash = req_text(row, table, "bundle_state_hash")?;
        let b_ver = req_i64(row, table, "bundle_version")?;
        if let Some((pv, ref ph)) = prev
            && pv == b_ver
            && ph != &b_hash
        {
            return Err(RepoError::EquivocationDetected {
                scope: format!("{principal_type}:{principal_id}"),
                detail: format!("duplicate bundle_version {b_ver} with distinct heads"),
            });
        }
        prev = Some((b_ver, b_hash.clone()));
        out.push((b_hash, b_ver));
    }
    Ok(out)
}

/// Persisted in-flight signed mutation row in `principal_mutation_journal`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrincipalMutationJournalRow {
    /// Principal scope id (primary key).
    pub scope_id: String,
    /// Owning organization id.
    pub organization_id: String,
    /// Identity bundle format version (default `1`).
    pub identity_bundle_format: i64,
    /// Canonical serialized signed request JSON.
    pub serialized_request: String,
    /// Detached signature.
    pub signature: String,
}

/// Reads the pending `principal_mutation_journal` row for `scope_id`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_principal_mutation_journal<S: StoragePort + ?Sized>(
    storage: &mut S,
    scope_id: &str,
) -> Result<Option<PrincipalMutationJournalRow>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT scope_id, organization_id, identity_bundle_format,
                  serialized_request, signature
           FROM "principal_mutation_journal"
           WHERE scope_id = ?1"#,
        vec![SqlValue::Text(scope_id.to_owned())],
    )?;
    let Some(row) = res.rows.first() else {
        return Ok(None);
    };
    let table = "principal_mutation_journal";
    Ok(Some(PrincipalMutationJournalRow {
        scope_id: req_text(row, table, "scope_id")?,
        organization_id: req_text(row, table, "organization_id")?,
        identity_bundle_format: req_i64(row, table, "identity_bundle_format")?,
        serialized_request: req_text(row, table, "serialized_request")?,
        signature: req_text(row, table, "signature")?,
    }))
}

/// Atomically claims `principal_mutation_journal` for `row.scope_id`. Refuses
/// with [`RepoError::Conflict`] if an unresolved journal entry already exists.
///
/// # Errors
/// Returns [`RepoError::Conflict`] or [`RepoError::Storage`].
pub fn claim_principal_mutation_journal<S: StoragePort + ?Sized>(
    storage: &mut S,
    row: &PrincipalMutationJournalRow,
) -> Result<(), RepoError> {
    run_in_savepoint(storage, "claim_mutation_journal", |tx| {
        if get_principal_mutation_journal(tx, &row.scope_id)?.is_some() {
            return Err(RepoError::Conflict(format!(
                "pending principal mutation journal already exists for {}",
                row.scope_id
            )));
        }
        let _ = exec_sql(
            tx,
            r#"INSERT INTO "principal_mutation_journal"
                 (scope_id, organization_id, identity_bundle_format,
                  serialized_request, signature)
               VALUES (?1, ?2, ?3, ?4, ?5)"#,
            vec![
                SqlValue::Text(row.scope_id.clone()),
                SqlValue::Text(row.organization_id.clone()),
                SqlValue::Integer(row.identity_bundle_format),
                SqlValue::Text(row.serialized_request.clone()),
                SqlValue::Text(row.signature.clone()),
            ],
        )?;
        Ok(())
    })
}

/// Full-row CAS clear for `principal_mutation_journal` (only deletes when
/// `scope_id`, `organization_id`, `serialized_request`, and `signature` all match).
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn clear_principal_mutation_journal<S: StoragePort + ?Sized>(
    storage: &mut S,
    row: &PrincipalMutationJournalRow,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"DELETE FROM "principal_mutation_journal"
           WHERE scope_id = ?1
             AND organization_id = ?2
             AND serialized_request = ?3
             AND signature = ?4"#,
        vec![
            SqlValue::Text(row.scope_id.clone()),
            SqlValue::Text(row.organization_id.clone()),
            SqlValue::Text(row.serialized_request.clone()),
            SqlValue::Text(row.signature.clone()),
        ],
    )?;
    Ok(res.rows_affected > 0)
}

/// The identity that the stored policies with `state_hashes` name for `user_id`: the
/// `identityBundleFingerprint` of their member entries. `None` if there is no entry, or
/// if two of them differ. A policy is stored once this device has verified it.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_signed_member_identity<S: StoragePort + ?Sized>(
    storage: &mut S,
    state_hashes: &[&str],
    user_id: &str,
) -> Result<Option<String>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT DISTINCT member.value->>'identityBundleFingerprint' AS identity
           FROM "principal_policy_bundles" AS held
           JOIN json_each(held.current_projection_json) AS member
           WHERE held.state_hash IN (SELECT value FROM json_each(?1))
             AND member.value->>'userId' = ?2"#,
        vec![
            SqlValue::Text(encode_json_string_array(state_hashes)),
            SqlValue::Text(user_id.to_owned()),
        ],
    )?;
    let [named] = res.rows.as_slice() else {
        return Ok(None);
    };
    req_text(named, "principal_policy_bundles", "identity").map(Some)
}
