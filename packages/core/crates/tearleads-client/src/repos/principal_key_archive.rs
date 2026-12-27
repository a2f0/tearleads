//! Repository for `principal_key_envelope_archive`, cross-table fingerprint
//! candidate lookup, and org-scoped principal history reset.

use crate::ports::{SqlValue, StoragePort};

use super::principal_history_types::{KeyEnvelopeCandidate, PrincipalKeyEnvelopeArchiveRow};
use super::{RepoError, exec_sql, req_i64, req_text, run_in_savepoint};

/// Monotonically upserts archived envelopes in `principal_key_envelope_archive`
/// (`WHERE stored.version <= excluded.version`).
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn upsert_principal_key_envelope_archive<S: StoragePort + ?Sized>(
    storage: &mut S,
    rows: &[PrincipalKeyEnvelopeArchiveRow],
) -> Result<(), RepoError> {
    if rows.is_empty() {
        return Ok(());
    }
    run_in_savepoint(storage, "upsert_key_env_archive", |tx| {
        for row in rows {
            let _ = exec_sql(
                tx,
                r#"INSERT INTO "principal_key_envelope_archive"
                     (organization_id, principal_type, principal_id,
                      key_fingerprint, version, envelopes_json)
                   VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                   ON CONFLICT (organization_id, principal_type, principal_id, key_fingerprint)
                   DO UPDATE SET
                     version = excluded.version,
                     envelopes_json = excluded.envelopes_json
                   WHERE principal_key_envelope_archive.version <= excluded.version"#,
                vec![
                    SqlValue::Text(row.organization_id.clone()),
                    SqlValue::Text(row.principal_type.clone()),
                    SqlValue::Text(row.principal_id.clone()),
                    SqlValue::Text(row.key_fingerprint.clone()),
                    SqlValue::Integer(row.version),
                    SqlValue::Text(row.envelopes_json.clone()),
                ],
            )?;
        }
        Ok(())
    })
}

/// Finds the newest archived envelopes row for `key_fingerprint` (`ORDER BY version DESC LIMIT 1`).
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn find_newest_archived_envelopes_by_fingerprint<S: StoragePort + ?Sized>(
    storage: &mut S,
    key_fingerprint: &str,
) -> Result<Option<PrincipalKeyEnvelopeArchiveRow>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT organization_id, principal_type, principal_id,
                  key_fingerprint, version, envelopes_json
           FROM "principal_key_envelope_archive"
           WHERE key_fingerprint = ?1
           ORDER BY version DESC
           LIMIT 1"#,
        vec![SqlValue::Text(key_fingerprint.to_owned())],
    )?;
    let Some(row) = res.rows.first() else {
        return Ok(None);
    };
    let table = "principal_key_envelope_archive";
    Ok(Some(PrincipalKeyEnvelopeArchiveRow {
        organization_id: req_text(row, table, "organization_id")?,
        principal_type: req_text(row, table, "principal_type")?,
        principal_id: req_text(row, table, "principal_id")?,
        key_fingerprint: req_text(row, table, "key_fingerprint")?,
        version: req_i64(row, table, "version")?,
        envelopes_json: req_text(row, table, "envelopes_json")?,
    }))
}

/// Collects candidate key-envelope payloads for `key_fingerprint` across
/// `principal_key_envelope_archive`, `principal_policy_bundles`,
/// `principal_history_prefixes`, and `principal_history_stages` via their
/// expression indexes.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn select_key_envelope_candidates_for_fingerprint<S: StoragePort + ?Sized>(
    storage: &mut S,
    key_fingerprint: &str,
) -> Result<Vec<KeyEnvelopeCandidate>, RepoError> {
    let mut out = Vec::new();
    let fp = SqlValue::Text(key_fingerprint.to_owned());
    if let Some(archived) = find_newest_archived_envelopes_by_fingerprint(storage, key_fingerprint)?
    {
        out.push(KeyEnvelopeCandidate {
            source: "archive",
            payload_json: archived.envelopes_json,
        });
    }
    let bundles = exec_sql(
        storage,
        r#"SELECT current_member_envelopes_json
           FROM "principal_policy_bundles"
           WHERE json_extract(
             CASE WHEN json_valid("current_state_json") THEN "current_state_json" END,
             '$.keyFingerprint'
           ) = ?1
           ORDER BY is_current DESC, updated_at DESC"#,
        vec![fp.clone()],
    )?;
    for row in &bundles.rows {
        out.push(KeyEnvelopeCandidate {
            source: "policy_bundle",
            payload_json: req_text(
                row,
                "principal_policy_bundles",
                "current_member_envelopes_json",
            )?,
        });
    }
    let prefixes = exec_sql(
        storage,
        r#"SELECT current_json
           FROM "principal_history_prefixes"
           WHERE json_extract(
             CASE WHEN json_valid("current_json") THEN "current_json" END,
             '$.currentState.keyFingerprint'
           ) = ?1
           ORDER BY version DESC"#,
        vec![fp.clone()],
    )?;
    for row in &prefixes.rows {
        out.push(KeyEnvelopeCandidate {
            source: "history_prefix",
            payload_json: req_text(row, "principal_history_prefixes", "current_json")?,
        });
    }
    let stages = exec_sql(
        storage,
        r#"SELECT current_json
           FROM "principal_history_stages"
           WHERE json_extract(
             CASE WHEN json_valid("current_json") THEN "current_json" END,
             '$.currentState.keyFingerprint'
           ) = ?1
           ORDER BY complete DESC, after_version DESC"#,
        vec![fp],
    )?;
    for row in &stages.rows {
        out.push(KeyEnvelopeCandidate {
            source: "history_stage",
            payload_json: req_text(row, "principal_history_stages", "current_json")?,
        });
    }
    Ok(out)
}

const ORG_HISTORY_AND_ARCHIVE_TABLES: &[&str] = &[
    "organization_policy_directories",
    "principal_history_entries",
    "principal_history_nodes",
    "principal_history_prefixes",
    "principal_history_stages",
    "principal_key_envelope_archive",
];

const POLICY_BUNDLE_CACHE_TABLES: &[&str] = &[
    "principal_policy_bundles",
    "principal_policy_bundle_references",
];

/// Clears all principal history evidence, stages, prefixes, and archived key
/// envelopes for `organization_id` (used on remote reset; checkpoints survive).
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn clear_org_principal_history_and_archive<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
) -> Result<(), RepoError> {
    run_in_savepoint(storage, "clear_org_principal_history", |tx| {
        let bindings = vec![SqlValue::Text(organization_id.to_owned())];
        for table in ORG_HISTORY_AND_ARCHIVE_TABLES {
            let _ = exec_sql(
                tx,
                &format!(r#"DELETE FROM "{table}" WHERE organization_id = ?1"#),
                bindings.clone(),
            )?;
        }
        Ok(())
    })
}

/// Clears all eight derived principal policy and history SQLite cache tables
/// (`organization_policy_directories`, `principal_history_entries`,
/// `principal_history_nodes`, `principal_history_prefixes`,
/// `principal_history_stages`, `principal_key_envelope_archive`,
/// `principal_policy_bundles`, and `principal_policy_bundle_references`) in one
/// savepoint while strictly preserving `principal_policy_checkpoints`, `principal_grant_retirements`,
/// `principal_mutation_journal`, and all other security anchors. (If an
/// unresolved `principal_mutation_journal` group change is later refused before
/// the group's prior bundle is re-read, its user notice falls back to a generic
/// `GroupChangeKind::Other` summary.)
///
/// When `organization_id` is `None`, clears all rows across every organization
/// (including any orphaned bundle rows without a checkpoint) and returns `None`.
/// When `organization_id` is `Some(org_id)`, clears only rows owned by `org_id`
/// and returns the group `principal_id`s owned by `org_id` in
/// `principal_policy_checkpoints` so live in-memory group policy caches can drop
/// the matching scope.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn clear_principal_policy_caches<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: Option<&str>,
) -> Result<Option<Vec<String>>, RepoError> {
    run_in_savepoint(storage, "clear_principal_policy_caches", |tx| {
        let Some(org_id) = organization_id else {
            for table in ORG_HISTORY_AND_ARCHIVE_TABLES
                .iter()
                .chain(POLICY_BUNDLE_CACHE_TABLES.iter())
            {
                let _ = exec_sql(tx, &format!(r#"DELETE FROM "{table}""#), Vec::new())?;
            }
            return Ok(None);
        };
        let bindings = vec![SqlValue::Text(org_id.to_owned())];
        for table in ORG_HISTORY_AND_ARCHIVE_TABLES {
            let _ = exec_sql(
                tx,
                &format!(r#"DELETE FROM "{table}" WHERE "organization_id" = ?1"#),
                bindings.clone(),
            )?;
        }
        for table in POLICY_BUNDLE_CACHE_TABLES {
            let _ = exec_sql(
                tx,
                &format!(
                    r#"DELETE FROM "{table}"
                       WHERE ("principal_type" = 'organization' AND "principal_id" = ?1)
                          OR EXISTS (
                            SELECT 1 FROM "principal_policy_checkpoints" AS cp
                            WHERE cp."principal_type" = "{table}"."principal_type"
                              AND cp."principal_id" = "{table}"."principal_id"
                              AND cp."organization_id" = ?1
                          )"#
                ),
                bindings.clone(),
            )?;
        }
        let groups = exec_sql(
            tx,
            r#"SELECT "principal_id" FROM "principal_policy_checkpoints"
               WHERE "principal_type" = 'group' AND "organization_id" = ?1
               ORDER BY "principal_id" ASC"#,
            bindings,
        )?;
        let mut group_ids = Vec::with_capacity(groups.rows.len());
        for row in &groups.rows {
            group_ids.push(req_text(
                row,
                "principal_policy_checkpoints",
                "principal_id",
            )?);
        }
        Ok(Some(group_ids))
    })
}
