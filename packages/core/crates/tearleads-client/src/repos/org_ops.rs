//! Repositories for `organization_provisioning_attempts`,
//! `organization_sync_pauses`, `organization_sync_resume_resets`, and
//! `organization_data_usage_snapshots`.

use std::collections::{BTreeMap, BTreeSet};

use crate::ports::{SqlValue, StoragePort};

pub use super::org_data_usage::{
    ORGANIZATION_DATA_USAGE_PROJECTION_VERSION, OrganizationDataUsageSnapshot,
    load_org_data_usage_snapshot, purge_org_data_usage_snapshots, save_org_data_usage_snapshot,
};
use super::{RepoError, exec_sql, opt_text, opt_text_bind, req_i64, req_text, run_in_savepoint};

/// Persisted crash-recovery record in `organization_provisioning_attempts`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrganizationProvisioningAttempt {
    /// Replaced or placeholder organization id (primary key).
    pub replaced_organization_id: String,
    /// Owning user id.
    pub user_id: String,
    /// Candidate newly provisioned organization id.
    pub organization_id: String,
    /// Candidate root container id.
    pub root_container_id: String,
    /// Identity bundle format version (default `1`).
    pub identity_bundle_format: i64,
    /// Serialized signed provisioning artifacts JSON.
    pub serialized_artifacts: String,
    /// Optional idempotency creation intent unique per `user_id`.
    pub creation_intent: Option<String>,
    /// ISO-8601 creation timestamp.
    pub created_at: String,
}

fn parse_provisioning_row(
    row: &crate::ports::SqlRow,
) -> Result<OrganizationProvisioningAttempt, RepoError> {
    let table = "organization_provisioning_attempts";
    Ok(OrganizationProvisioningAttempt {
        replaced_organization_id: req_text(row, table, "replaced_organization_id")?,
        user_id: req_text(row, table, "user_id")?,
        organization_id: req_text(row, table, "organization_id")?,
        root_container_id: req_text(row, table, "root_container_id")?,
        identity_bundle_format: req_i64(row, table, "identity_bundle_format")?,
        serialized_artifacts: req_text(row, table, "serialized_artifacts")?,
        creation_intent: opt_text(row, table, "creation_intent")?,
        created_at: req_text(row, table, "created_at")?,
    })
}

/// Reads an `organization_provisioning_attempts` row by `replaced_organization_id`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_org_provisioning_attempt<S: StoragePort + ?Sized>(
    storage: &mut S,
    replaced_organization_id: &str,
) -> Result<Option<OrganizationProvisioningAttempt>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT replaced_organization_id, user_id, organization_id, root_container_id,
                  identity_bundle_format, serialized_artifacts, creation_intent, created_at
           FROM "organization_provisioning_attempts"
           WHERE replaced_organization_id = ?1"#,
        vec![SqlValue::Text(replaced_organization_id.to_owned())],
    )?;
    res.rows.first().map(parse_provisioning_row).transpose()
}

/// Atomically inserts `candidate` (`ON CONFLICT DO NOTHING`) and returns either
/// the newly stored attempt or the pre-existing attempt matching its
/// `(user_id, creation_intent)` (when set) or `replaced_organization_id`.
///
/// # Errors
/// Returns [`RepoError::InvalidInput`], [`RepoError::Storage`], or [`RepoError::CorruptRow`].
pub fn load_or_save_org_provisioning_attempt<S: StoragePort + ?Sized>(
    storage: &mut S,
    candidate: &OrganizationProvisioningAttempt,
) -> Result<OrganizationProvisioningAttempt, RepoError> {
    if candidate.replaced_organization_id.is_empty()
        || candidate.user_id.is_empty()
        || candidate.organization_id.is_empty()
    {
        return Err(RepoError::InvalidInput(
            "organization provisioning attempt requires non-empty ids".to_owned(),
        ));
    }
    run_in_savepoint(storage, "org_prov_attempt", |tx| {
        let _ = exec_sql(
            tx,
            r#"INSERT INTO "organization_provisioning_attempts"
                 (replaced_organization_id, user_id, organization_id, root_container_id,
                  identity_bundle_format, serialized_artifacts, creation_intent, created_at)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
               ON CONFLICT DO NOTHING"#,
            vec![
                SqlValue::Text(candidate.replaced_organization_id.clone()),
                SqlValue::Text(candidate.user_id.clone()),
                SqlValue::Text(candidate.organization_id.clone()),
                SqlValue::Text(candidate.root_container_id.clone()),
                SqlValue::Integer(candidate.identity_bundle_format),
                SqlValue::Text(candidate.serialized_artifacts.clone()),
                opt_text_bind(candidate.creation_intent.as_deref()),
                SqlValue::Text(candidate.created_at.clone()),
            ],
        )?;
        let res = if let Some(intent) = candidate.creation_intent.as_deref() {
            exec_sql(
                tx,
                r#"SELECT replaced_organization_id, user_id, organization_id, root_container_id,
                          identity_bundle_format, serialized_artifacts, creation_intent, created_at
                   FROM "organization_provisioning_attempts"
                   WHERE (user_id = ?1 AND creation_intent = ?2)
                      OR replaced_organization_id = ?3
                   LIMIT 1"#,
                vec![
                    SqlValue::Text(candidate.user_id.clone()),
                    SqlValue::Text(intent.to_owned()),
                    SqlValue::Text(candidate.replaced_organization_id.clone()),
                ],
            )?
        } else {
            exec_sql(
                tx,
                r#"SELECT replaced_organization_id, user_id, organization_id, root_container_id,
                          identity_bundle_format, serialized_artifacts, creation_intent, created_at
                   FROM "organization_provisioning_attempts"
                   WHERE replaced_organization_id = ?1"#,
                vec![SqlValue::Text(candidate.replaced_organization_id.clone())],
            )?
        };
        let row = res.rows.first().ok_or_else(|| RepoError::CorruptRow {
            table: "organization_provisioning_attempts",
            column: "replaced_organization_id",
            detail: "inserted or conflicting provisioning attempt not found".to_owned(),
        })?;
        parse_provisioning_row(row)
    })
}

/// Deletes an `organization_provisioning_attempts` row scoped to `user_id` and
/// `replaced_organization_id` (optionally also matching `organization_id`).
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn delete_org_provisioning_attempt<S: StoragePort + ?Sized>(
    storage: &mut S,
    replaced_organization_id: &str,
    user_id: &str,
    organization_id: Option<&str>,
) -> Result<bool, RepoError> {
    let res = if let Some(org_id) = organization_id {
        exec_sql(
            storage,
            r#"DELETE FROM "organization_provisioning_attempts"
               WHERE replaced_organization_id = ?1
                 AND user_id = ?2
                 AND organization_id = ?3"#,
            vec![
                SqlValue::Text(replaced_organization_id.to_owned()),
                SqlValue::Text(user_id.to_owned()),
                SqlValue::Text(org_id.to_owned()),
            ],
        )?
    } else {
        exec_sql(
            storage,
            r#"DELETE FROM "organization_provisioning_attempts"
               WHERE replaced_organization_id = ?1 AND user_id = ?2"#,
            vec![
                SqlValue::Text(replaced_organization_id.to_owned()),
                SqlValue::Text(user_id.to_owned()),
            ],
        )?
    };
    Ok(res.rows_affected > 0)
}

/// Combined state of `organization_sync_pauses` and `organization_sync_resume_resets`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OrgSyncPauseState {
    /// Currently paused organization ids.
    pub paused: BTreeSet<String>,
    /// Pending resume-reset nonces keyed by `organization_id`.
    pub resume_resets: BTreeMap<String, String>,
}

/// Reads both `organization_sync_pauses` and `organization_sync_resume_resets`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn read_org_sync_pause_state<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<OrgSyncPauseState, RepoError> {
    let paused_res = exec_sql(
        storage,
        r#"SELECT organization_id FROM "organization_sync_pauses" ORDER BY organization_id ASC"#,
        Vec::new(),
    )?;
    let resets_res = exec_sql(
        storage,
        r#"SELECT organization_id, resume_nonce FROM "organization_sync_resume_resets"
           ORDER BY organization_id ASC"#,
        Vec::new(),
    )?;
    let mut paused = BTreeSet::new();
    for row in &paused_res.rows {
        paused.insert(req_text(
            row,
            "organization_sync_pauses",
            "organization_id",
        )?);
    }
    let mut resume_resets = BTreeMap::new();
    for row in &resets_res.rows {
        let org_id = req_text(row, "organization_sync_resume_resets", "organization_id")?;
        let nonce = req_text(row, "organization_sync_resume_resets", "resume_nonce")?;
        resume_resets.insert(org_id, nonce);
    }
    Ok(OrgSyncPauseState {
        paused,
        resume_resets,
    })
}

/// Atomically replaces `organization_sync_pauses`, clears `newly_paused` from
/// `organization_sync_resume_resets`, and upserts `newly_resumed` nonces.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn write_org_sync_pause_change<S: StoragePort + ?Sized>(
    storage: &mut S,
    next_paused: &BTreeSet<String>,
    newly_paused: &[String],
    newly_resumed: &[(String, String)],
) -> Result<(), RepoError> {
    run_in_savepoint(storage, "org_sync_pause_change", |tx| {
        let _ = exec_sql(tx, r#"DELETE FROM "organization_sync_pauses""#, Vec::new())?;
        if !next_paused.is_empty() {
            let pause_rows: Vec<Vec<SqlValue>> = next_paused
                .iter()
                .map(|org_id| vec![SqlValue::Text(org_id.clone())])
                .collect();
            let _ = tx.exec_many(
                r#"INSERT INTO "organization_sync_pauses" (organization_id) VALUES (?1)"#,
                &pause_rows,
            )?;
        }
        if !newly_paused.is_empty() {
            let del_rows: Vec<Vec<SqlValue>> = newly_paused
                .iter()
                .map(|org_id| vec![SqlValue::Text(org_id.clone())])
                .collect();
            let _ = tx.exec_many(
                r#"DELETE FROM "organization_sync_resume_resets" WHERE organization_id = ?1"#,
                &del_rows,
            )?;
        }
        if !newly_resumed.is_empty() {
            let upsert_rows: Vec<Vec<SqlValue>> = newly_resumed
                .iter()
                .map(|(org_id, nonce)| {
                    vec![
                        SqlValue::Text(org_id.clone()),
                        SqlValue::Text(nonce.clone()),
                    ]
                })
                .collect();
            let _ = tx.exec_many(
                r#"INSERT INTO "organization_sync_resume_resets"
                     (organization_id, resume_nonce)
                   VALUES (?1, ?2)
                   ON CONFLICT (organization_id) DO UPDATE SET
                     resume_nonce = excluded.resume_nonce"#,
                &upsert_rows,
            )?;
        }
        Ok(())
    })
}

/// Conditionally deletes `organization_sync_resume_resets` rows whose
/// `resume_nonce` still matches `expected`, so a stale crawl never clears a
/// newer pause/resume cycle.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn delete_matching_org_resume_resets<S: StoragePort + ?Sized>(
    storage: &mut S,
    expected: &[(String, String)],
) -> Result<u64, RepoError> {
    if expected.is_empty() {
        return Ok(0);
    }
    run_in_savepoint(storage, "delete_org_resume_resets", |tx| {
        let mut deleted = 0_u64;
        for (org_id, nonce) in expected {
            let res = exec_sql(
                tx,
                r#"DELETE FROM "organization_sync_resume_resets"
                   WHERE organization_id = ?1 AND resume_nonce = ?2"#,
                vec![
                    SqlValue::Text(org_id.clone()),
                    SqlValue::Text(nonce.clone()),
                ],
            )?;
            deleted = deleted.saturating_add(res.rows_affected);
        }
        Ok(deleted)
    })
}
