//! Repository for clearing derived principal policy and history SQLite cache
//! tables (including legacy `principal_key_envelope_archive` rows) while
//! preserving durable checkpoints and security anchors.

use crate::ports::{SqlValue, StoragePort};

use super::{RepoError, exec_sql, req_text, run_in_savepoint};

const ORG_HISTORY_AND_ARCHIVE_DELETE_SQL: &[(&str, &str)] = &[
    (
        r#"DELETE FROM "organization_policy_directories""#,
        r#"DELETE FROM "organization_policy_directories" WHERE "organization_id" = ?1"#,
    ),
    (
        r#"DELETE FROM "principal_history_entries""#,
        r#"DELETE FROM "principal_history_entries" WHERE "organization_id" = ?1"#,
    ),
    (
        r#"DELETE FROM "principal_history_nodes""#,
        r#"DELETE FROM "principal_history_nodes" WHERE "organization_id" = ?1"#,
    ),
    (
        r#"DELETE FROM "principal_history_prefixes""#,
        r#"DELETE FROM "principal_history_prefixes" WHERE "organization_id" = ?1"#,
    ),
    (
        r#"DELETE FROM "principal_history_stages""#,
        r#"DELETE FROM "principal_history_stages" WHERE "organization_id" = ?1"#,
    ),
    (
        r#"DELETE FROM "principal_key_envelope_archive""#,
        r#"DELETE FROM "principal_key_envelope_archive" WHERE "organization_id" = ?1"#,
    ),
];

const POLICY_BUNDLE_CACHE_TABLES: &[&str] = &[
    "principal_policy_bundles",
    "principal_policy_bundle_references",
];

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
            for &(delete_all, _) in ORG_HISTORY_AND_ARCHIVE_DELETE_SQL {
                let _ = exec_sql(tx, delete_all, Vec::new())?;
            }
            for table in POLICY_BUNDLE_CACHE_TABLES {
                let _ = exec_sql(tx, &format!(r#"DELETE FROM "{table}""#), Vec::new())?;
            }
            return Ok(None);
        };
        let bindings = vec![SqlValue::Text(org_id.to_owned())];
        for &(_, delete_org) in ORG_HISTORY_AND_ARCHIVE_DELETE_SQL {
            let _ = exec_sql(tx, delete_org, bindings.clone())?;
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
