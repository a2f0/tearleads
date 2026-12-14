//! Repositories for `principal_policy_bundles`,
//! `principal_policy_bundle_references`, and `principal_mutation_journal`.

use crate::ports::{SqlRow, SqlValue, StoragePort};

pub use super::principal_policy_journal::{
    PrincipalMutationJournalRow, PrincipalPolicyBundleReference, claim_principal_mutation_journal,
    clear_principal_mutation_journal, find_indexed_bundle_heads, get_principal_mutation_journal,
    index_principal_policy_bundle_references,
};
use super::{
    RepoError, SQLITE_IN_BATCH_SIZE, exec_sql, in_placeholders, opt_i64, req_bool, req_i64,
    req_text, run_in_savepoint,
};

/// Persisted verified bundle row in `principal_policy_bundles`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrincipalPolicyBundle {
    /// Principal type (`"organization"` | `"group"` | `"container"`).
    pub principal_type: String,
    /// Principal id.
    pub principal_id: String,
    /// Verified current-state hash.
    pub state_hash: String,
    /// Whether this bundle is the current head (`is_current = 1`).
    pub is_current: bool,
    /// Identity bundle format version (default `1`).
    pub identity_bundle_format: i64,
    /// Serialized current state JSON.
    pub current_state_json: String,
    /// Serialized current payload JSON.
    pub current_payload_json: String,
    /// Serialized current projection JSON.
    pub current_projection_json: String,
    /// Serialized current grants JSON.
    pub current_grants_json: String,
    /// Serialized current member key envelopes JSON.
    pub current_member_envelopes_json: String,
    /// Serialized previous states JSON array.
    pub previous_states_json: String,
    /// ISO-8601 updated timestamp.
    pub updated_at: String,
}

fn parse_policy_bundle(row: &SqlRow) -> Result<PrincipalPolicyBundle, RepoError> {
    let table = "principal_policy_bundles";
    Ok(PrincipalPolicyBundle {
        principal_type: req_text(row, table, "principal_type")?,
        principal_id: req_text(row, table, "principal_id")?,
        state_hash: req_text(row, table, "state_hash")?,
        is_current: req_bool(row, table, "is_current")?,
        identity_bundle_format: req_i64(row, table, "identity_bundle_format")?,
        current_state_json: req_text(row, table, "current_state_json")?,
        current_payload_json: req_text(row, table, "current_payload_json")?,
        current_projection_json: req_text(row, table, "current_projection_json")?,
        current_grants_json: req_text(row, table, "current_grants_json")?,
        current_member_envelopes_json: req_text(row, table, "current_member_envelopes_json")?,
        previous_states_json: req_text(row, table, "previous_states_json")?,
        updated_at: req_text(row, table, "updated_at")?,
    })
}

fn bundles_content_equal(a: &PrincipalPolicyBundle, b: &PrincipalPolicyBundle) -> bool {
    a.identity_bundle_format == b.identity_bundle_format
        && a.current_state_json == b.current_state_json
        && a.current_payload_json == b.current_payload_json
        && a.current_projection_json == b.current_projection_json
        && a.current_grants_json == b.current_grants_json
        && a.current_member_envelopes_json == b.current_member_envelopes_json
        && a.previous_states_json == b.previous_states_json
}

/// Reads the current (`is_current = 1`) bundle for `(principal_type, principal_id)`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_current_principal_policy_bundle<S: StoragePort + ?Sized>(
    storage: &mut S,
    principal_type: &str,
    principal_id: &str,
) -> Result<Option<PrincipalPolicyBundle>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT principal_type, principal_id, state_hash, is_current,
                  identity_bundle_format, current_state_json, current_payload_json,
                  current_projection_json, current_grants_json,
                  current_member_envelopes_json, previous_states_json, updated_at
           FROM "principal_policy_bundles"
           WHERE principal_type = ?1 AND principal_id = ?2 AND is_current = 1"#,
        vec![
            SqlValue::Text(principal_type.to_owned()),
            SqlValue::Text(principal_id.to_owned()),
        ],
    )?;
    res.rows.first().map(parse_policy_bundle).transpose()
}

/// Loads both the current bundle and (if different) the retained bundle for
/// `state_hash` in one round trip.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn load_current_and_retained_bundles<S: StoragePort + ?Sized>(
    storage: &mut S,
    principal_type: &str,
    principal_id: &str,
    state_hash: &str,
) -> Result<Vec<PrincipalPolicyBundle>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT principal_type, principal_id, state_hash, is_current,
                  identity_bundle_format, current_state_json, current_payload_json,
                  current_projection_json, current_grants_json,
                  current_member_envelopes_json, previous_states_json, updated_at
           FROM "principal_policy_bundles"
           WHERE principal_type = ?1
             AND principal_id = ?2
             AND (is_current = 1 OR state_hash = ?3)
           ORDER BY is_current DESC, state_hash ASC"#,
        vec![
            SqlValue::Text(principal_type.to_owned()),
            SqlValue::Text(principal_id.to_owned()),
            SqlValue::Text(state_hash.to_owned()),
        ],
    )?;
    res.rows.iter().map(parse_policy_bundle).collect()
}

/// Lists all stored `principal_policy_bundles`, ordered deterministically by
/// `is_current DESC, principal_type ASC, principal_id ASC, state_hash ASC`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_all_principal_policy_bundles<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<PrincipalPolicyBundle>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT principal_type, principal_id, state_hash, is_current,
                  identity_bundle_format, current_state_json, current_payload_json,
                  current_projection_json, current_grants_json,
                  current_member_envelopes_json, previous_states_json, updated_at
           FROM "principal_policy_bundles"
           ORDER BY is_current DESC, principal_type ASC, principal_id ASC, state_hash ASC"#,
        Vec::new(),
    )?;
    res.rows.iter().map(parse_policy_bundle).collect()
}

fn upsert_bundle_row<S: StoragePort + ?Sized>(
    tx: &mut S,
    bundle: &PrincipalPolicyBundle,
    is_current: bool,
) -> Result<(), RepoError> {
    let _ = exec_sql(
        tx,
        r#"INSERT INTO "principal_policy_bundles"
             (principal_type, principal_id, state_hash, is_current,
              identity_bundle_format, current_state_json, current_payload_json,
              current_projection_json, current_grants_json,
              current_member_envelopes_json, previous_states_json, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
           ON CONFLICT (principal_type, principal_id, state_hash) DO UPDATE SET
             is_current = excluded.is_current,
             identity_bundle_format = excluded.identity_bundle_format,
             current_state_json = excluded.current_state_json,
             current_payload_json = excluded.current_payload_json,
             current_projection_json = excluded.current_projection_json,
             current_grants_json = excluded.current_grants_json,
             current_member_envelopes_json = excluded.current_member_envelopes_json,
             previous_states_json = excluded.previous_states_json,
             updated_at = excluded.updated_at"#,
        vec![
            SqlValue::Text(bundle.principal_type.clone()),
            SqlValue::Text(bundle.principal_id.clone()),
            SqlValue::Text(bundle.state_hash.clone()),
            SqlValue::Integer(i64::from(is_current)),
            SqlValue::Integer(bundle.identity_bundle_format),
            SqlValue::Text(bundle.current_state_json.clone()),
            SqlValue::Text(bundle.current_payload_json.clone()),
            SqlValue::Text(bundle.current_projection_json.clone()),
            SqlValue::Text(bundle.current_grants_json.clone()),
            SqlValue::Text(bundle.current_member_envelopes_json.clone()),
            SqlValue::Text(bundle.previous_states_json.clone()),
            SqlValue::Text(bundle.updated_at.clone()),
        ],
    )?;
    Ok(())
}

fn get_policy_bundle_by_hash<S: StoragePort + ?Sized>(
    storage: &mut S,
    principal_type: &str,
    principal_id: &str,
    state_hash: &str,
) -> Result<Option<PrincipalPolicyBundle>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT principal_type, principal_id, state_hash, is_current,
                  identity_bundle_format, current_state_json, current_payload_json,
                  current_projection_json, current_grants_json,
                  current_member_envelopes_json, previous_states_json, updated_at
           FROM "principal_policy_bundles"
           WHERE principal_type = ?1 AND principal_id = ?2 AND state_hash = ?3"#,
        vec![
            SqlValue::Text(principal_type.to_owned()),
            SqlValue::Text(principal_id.to_owned()),
            SqlValue::Text(state_hash.to_owned()),
        ],
    )?;
    res.rows.first().map(parse_policy_bundle).transpose()
}

fn extract_stored_head_version<S: StoragePort + ?Sized>(
    tx: &mut S,
    prev: &PrincipalPolicyBundle,
    caller_hint: Option<i64>,
) -> Result<Option<i64>, RepoError> {
    let res = exec_sql(
        tx,
        "SELECT CASE WHEN json_valid(?1) THEN json_extract(?1, '$.version') END AS ver",
        vec![SqlValue::Text(prev.current_state_json.clone())],
    )?;
    if let Some(row) = res.rows.first()
        && let Some(ver) = opt_i64(row, "principal_policy_bundles", "ver")?
    {
        return Ok(Some(ver));
    }
    Ok(caller_hint)
}

/// Saves `bundle` as the current (`is_current = 1`) policy bundle for its
/// principal, retiring the prior current head (`is_current = 0`) if strictly
/// older, checking anti-equivocation against the stored head, any retained row
/// at `bundle.state_hash`, and optional durable checkpoint
/// `(checkpoint_version, checkpoint_state_hash)`, and indexing `references`.
///
/// The stored head's version is extracted from its persisted
/// `current_state_json` (`$.version`) when present, falling back to the
/// caller-supplied `stored_head_version` (from `principal_policy_checkpoints`
/// or the verified head state).
///
/// Returns `false` (no-op) if `incoming_version` is strictly older than the
/// effective stored head version.
///
/// # Errors
/// Returns [`RepoError::EquivocationDetected`], [`RepoError::InvalidInput`],
/// [`RepoError::Storage`], or [`RepoError::CorruptRow`].
pub fn save_current_principal_policy_bundle<S: StoragePort + ?Sized>(
    storage: &mut S,
    bundle: &PrincipalPolicyBundle,
    incoming_version: i64,
    stored_head_version: Option<i64>,
    durable_checkpoint: Option<(i64, &str)>,
    references: &[PrincipalPolicyBundleReference],
) -> Result<bool, RepoError> {
    let scope = format!("{}:{}", bundle.principal_type, bundle.principal_id);
    if let Some((cp_ver, cp_hash)) = durable_checkpoint {
        if incoming_version == cp_ver && bundle.state_hash != cp_hash {
            return Err(RepoError::EquivocationDetected {
                scope,
                detail: format!("incoming head conflicts with checkpoint at version {cp_ver}"),
            });
        }
        if incoming_version < cp_ver {
            return Ok(false);
        }
    }
    run_in_savepoint(storage, "save_current_policy_bundle", |tx| {
        let existing =
            get_current_principal_policy_bundle(tx, &bundle.principal_type, &bundle.principal_id)?;
        if let Some(prev) = existing.as_ref() {
            if prev.state_hash == bundle.state_hash {
                if !bundles_content_equal(prev, bundle) {
                    return Err(RepoError::EquivocationDetected {
                        scope: scope.clone(),
                        detail: "conflicting bundle content at identical state_hash".to_owned(),
                    });
                }
                index_principal_policy_bundle_references(tx, references)?;
                return Ok(true);
            }
            let prev_ver =
                extract_stored_head_version(tx, prev, stored_head_version)?.ok_or_else(|| {
                    RepoError::InvalidInput(format!(
                        "stored_head_version is required to advance existing policy head for {scope}"
                    ))
                })?;
            if incoming_version == prev_ver {
                return Err(RepoError::EquivocationDetected {
                    scope: scope.clone(),
                    detail: format!("conflicting state_hash at version {prev_ver}"),
                });
            }
            if incoming_version < prev_ver {
                return Ok(false);
            }
            // Check retained rows at `bundle.state_hash` before retiring the head.
            if let Some(retained) = get_policy_bundle_by_hash(
                tx,
                &bundle.principal_type,
                &bundle.principal_id,
                &bundle.state_hash,
            )? && !bundles_content_equal(&retained, bundle)
            {
                return Err(RepoError::EquivocationDetected {
                    scope: scope.clone(),
                    detail: "incoming head content conflicts with retained bundle at state_hash"
                        .to_owned(),
                });
            }
            let _ = exec_sql(
                tx,
                r#"UPDATE "principal_policy_bundles"
                   SET is_current = 0
                   WHERE principal_type = ?1 AND principal_id = ?2 AND state_hash = ?3"#,
                vec![
                    SqlValue::Text(prev.principal_type.clone()),
                    SqlValue::Text(prev.principal_id.clone()),
                    SqlValue::Text(prev.state_hash.clone()),
                ],
            )?;
        } else if let Some(retained) = get_policy_bundle_by_hash(
            tx,
            &bundle.principal_type,
            &bundle.principal_id,
            &bundle.state_hash,
        )? && !bundles_content_equal(&retained, bundle)
        {
            return Err(RepoError::EquivocationDetected {
                scope: scope.clone(),
                detail: "incoming head content conflicts with retained bundle at state_hash"
                    .to_owned(),
            });
        }
        upsert_bundle_row(tx, bundle, true)?;
        index_principal_policy_bundle_references(tx, references)?;
        Ok(true)
    })
}

/// Retains a historical (`is_current = 0`) bundle without altering the current
/// head, rejecting content equivocation at an existing `state_hash`, and indexes
/// `references`.
///
/// # Errors
/// Returns [`RepoError::EquivocationDetected`] or [`RepoError::Storage`].
pub fn retain_principal_policy_bundle<S: StoragePort + ?Sized>(
    storage: &mut S,
    bundle: &PrincipalPolicyBundle,
    references: &[PrincipalPolicyBundleReference],
) -> Result<(), RepoError> {
    run_in_savepoint(storage, "retain_policy_bundle", |tx| {
        let existing = exec_sql(
            tx,
            r#"SELECT principal_type, principal_id, state_hash, is_current,
                      identity_bundle_format, current_state_json, current_payload_json,
                      current_projection_json, current_grants_json,
                      current_member_envelopes_json, previous_states_json, updated_at
               FROM "principal_policy_bundles"
               WHERE principal_type = ?1 AND principal_id = ?2 AND state_hash = ?3"#,
            vec![
                SqlValue::Text(bundle.principal_type.clone()),
                SqlValue::Text(bundle.principal_id.clone()),
                SqlValue::Text(bundle.state_hash.clone()),
            ],
        )?;
        if let Some(row) = existing.rows.first() {
            let stored = parse_policy_bundle(row)?;
            if !bundles_content_equal(&stored, bundle) {
                return Err(RepoError::EquivocationDetected {
                    scope: format!("{}:{}", bundle.principal_type, bundle.principal_id),
                    detail: "retained bundle content conflicts with stored row".to_owned(),
                });
            }
        } else {
            upsert_bundle_row(tx, bundle, false)?;
        }
        index_principal_policy_bundle_references(tx, references)
    })
}

/// Deletes `principal_policy_bundles` and `principal_policy_bundle_references`
/// for the listed `(principal_type, principal_id)` pairs (checkpoints survive
/// remote reset).
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn delete_principal_policy_caches_for_principals<S: StoragePort + ?Sized>(
    storage: &mut S,
    principals: &[(String, String)],
) -> Result<(), RepoError> {
    if principals.is_empty() {
        return Ok(());
    }
    let mut unique: Vec<(&str, &str)> = Vec::with_capacity(principals.len());
    for (t, id) in principals {
        let pair = (t.as_str(), id.as_str());
        if !unique.contains(&pair) {
            unique.push(pair);
        }
    }
    run_in_savepoint(storage, "delete_policy_caches", |tx| {
        for (p_type, p_id) in unique {
            let bindings = vec![
                SqlValue::Text(p_type.to_owned()),
                SqlValue::Text(p_id.to_owned()),
            ];
            let _ = exec_sql(
                tx,
                r#"DELETE FROM "principal_policy_bundles"
                   WHERE principal_type = ?1 AND principal_id = ?2"#,
                bindings.clone(),
            )?;
            let _ = exec_sql(
                tx,
                r#"DELETE FROM "principal_policy_bundle_references"
                   WHERE principal_type = ?1 AND principal_id = ?2"#,
                bindings,
            )?;
        }
        Ok(())
    })
}

/// Deletes `principal_policy_bundles` and `principal_policy_bundle_references`
/// matching `principal_ids` of `principal_type`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn delete_principal_policy_caches_by_ids<S: StoragePort + ?Sized>(
    storage: &mut S,
    principal_type: &str,
    principal_ids: &[String],
) -> Result<(), RepoError> {
    if principal_ids.is_empty() {
        return Ok(());
    }
    run_in_savepoint(storage, "delete_policy_caches_by_ids", |tx| {
        for chunk in principal_ids.chunks(SQLITE_IN_BATCH_SIZE) {
            let ph = in_placeholders(2, chunk.len());
            let mut bindings = Vec::with_capacity(1 + chunk.len());
            bindings.push(SqlValue::Text(principal_type.to_owned()));
            for id in chunk {
                bindings.push(SqlValue::Text(id.clone()));
            }
            let _ = exec_sql(
                tx,
                &format!(
                    r#"DELETE FROM "principal_policy_bundles"
                       WHERE principal_type = ?1 AND principal_id IN ({ph})"#
                ),
                bindings.clone(),
            )?;
            let _ = exec_sql(
                tx,
                &format!(
                    r#"DELETE FROM "principal_policy_bundle_references"
                       WHERE principal_type = ?1 AND principal_id IN ({ph})"#
                ),
                bindings,
            )?;
        }
        Ok(())
    })
}
