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
        for sql in [
            r#"DELETE FROM "principal_history_entries" WHERE organization_id = ?1"#,
            r#"DELETE FROM "principal_history_nodes" WHERE organization_id = ?1"#,
            r#"DELETE FROM "principal_history_prefixes" WHERE organization_id = ?1"#,
            r#"DELETE FROM "principal_history_stages" WHERE organization_id = ?1"#,
            r#"DELETE FROM "principal_key_envelope_archive" WHERE organization_id = ?1"#,
        ] {
            let _ = exec_sql(tx, sql, bindings.clone())?;
        }
        Ok(())
    })
}
