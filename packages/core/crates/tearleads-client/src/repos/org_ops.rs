//! Repositories for `organization_provisioning_attempts`,
//! `organization_sync_pauses`, `organization_sync_resume_resets`, and
//! `organization_data_usage_snapshots`.

use std::collections::BTreeSet;

use tearleads_core::canonical::StringMap;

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

const SELECT_PROVISIONING_COLS: &str = "replaced_organization_id, user_id, organization_id, root_container_id, identity_bundle_format, serialized_artifacts, creation_intent, created_at";

fn validate_provisioning_attempt_ids(
    attempt: &OrganizationProvisioningAttempt,
) -> Result<(), RepoError> {
    if attempt.replaced_organization_id.is_empty()
        || attempt.user_id.is_empty()
        || attempt.organization_id.is_empty()
    {
        return Err(RepoError::invalid_input(
            "organization provisioning attempt requires non-empty ids",
        ));
    }
    Ok(())
}

fn provisioning_attempt_bindings(attempt: &OrganizationProvisioningAttempt) -> Vec<SqlValue> {
    vec![
        SqlValue::Text(attempt.replaced_organization_id.clone()),
        SqlValue::Text(attempt.user_id.clone()),
        SqlValue::Text(attempt.organization_id.clone()),
        SqlValue::Text(attempt.root_container_id.clone()),
        SqlValue::Integer(attempt.identity_bundle_format),
        SqlValue::Text(attempt.serialized_artifacts.clone()),
        opt_text_bind(attempt.creation_intent.as_deref()),
        SqlValue::Text(attempt.created_at.clone()),
    ]
}

fn select_provisioning_attempt<S: StoragePort + ?Sized>(
    storage: &mut S,
    where_clause: &str,
    bindings: Vec<SqlValue>,
) -> Result<Option<OrganizationProvisioningAttempt>, RepoError> {
    let sql = format!(
        r#"SELECT {SELECT_PROVISIONING_COLS}
           FROM "organization_provisioning_attempts"
           WHERE {where_clause}
           LIMIT 1"#
    );
    let res = exec_sql(storage, &sql, bindings)?;
    res.rows.first().map(parse_provisioning_row).transpose()
}

fn select_attempt_by_pair<S: StoragePort + ?Sized>(
    storage: &mut S,
    where_clause: &str,
    first: &str,
    second: &str,
) -> Result<Option<OrganizationProvisioningAttempt>, RepoError> {
    select_provisioning_attempt(
        storage,
        where_clause,
        vec![
            SqlValue::Text(first.to_owned()),
            SqlValue::Text(second.to_owned()),
        ],
    )
}

/// Reads an `organization_provisioning_attempts` row by `replaced_organization_id`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_org_provisioning_attempt<S: StoragePort + ?Sized>(
    storage: &mut S,
    replaced_organization_id: &str,
) -> Result<Option<OrganizationProvisioningAttempt>, RepoError> {
    select_provisioning_attempt(
        storage,
        "replaced_organization_id = ?1",
        vec![SqlValue::Text(replaced_organization_id.to_owned())],
    )
}

/// Reads an `organization_provisioning_attempts` row by `(user_id, organization_id)`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_org_provisioning_attempt_by_organization_id<S: StoragePort + ?Sized>(
    storage: &mut S,
    user_id: &str,
    organization_id: &str,
) -> Result<Option<OrganizationProvisioningAttempt>, RepoError> {
    select_attempt_by_pair(
        storage,
        "user_id = ?1 AND organization_id = ?2",
        user_id,
        organization_id,
    )
}

/// Atomically stores `attempt` in `organization_provisioning_attempts`, replacing
/// any prior attempt for the same user with the same `replaced_organization_id`
/// or `(user_id, creation_intent)`, and returns the replaced row if one existed.
///
/// Used when committing the attempt row ahead of an outgoing `POST /organizations`
/// request so a stale attempt replaced inside a rolled-back workflow savepoint
/// (for example after a user key-epoch rotation) is also replaced on disk.
///
/// # Errors
/// Returns [`RepoError::InvalidInput`], [`RepoError::Conflict`], [`RepoError::Storage`],
/// or [`RepoError::CorruptRow`].
pub fn upsert_org_provisioning_attempt<S: StoragePort + ?Sized>(
    storage: &mut S,
    attempt: &OrganizationProvisioningAttempt,
) -> Result<Option<OrganizationProvisioningAttempt>, RepoError> {
    validate_provisioning_attempt_ids(attempt)?;
    run_in_savepoint(storage, "upsert_org_prov_attempt", |tx| {
        let by_intent = match attempt.creation_intent.as_deref() {
            Some(intent) => select_attempt_by_pair(
                tx,
                "user_id = ?1 AND creation_intent = ?2",
                &attempt.user_id,
                intent,
            )?,
            None => None,
        };
        let by_key = select_attempt_by_pair(
            tx,
            "replaced_organization_id = ?1 AND user_id = ?2",
            &attempt.replaced_organization_id,
            &attempt.user_id,
        )?;
        let prior = match (by_intent, by_key) {
            (Some(intent_row), Some(key_row))
                if intent_row.replaced_organization_id != key_row.replaced_organization_id
                    || intent_row.organization_id != key_row.organization_id =>
            {
                return Err(RepoError::Conflict(
                    "organization provisioning attempt matches two distinct existing rows"
                        .to_owned(),
                ));
            }
            (Some(intent_row), _) => Some(intent_row),
            (None, key_row) => key_row,
        };
        if let Some(intent) = attempt.creation_intent.as_deref() {
            let _ = exec_sql(
                tx,
                r#"DELETE FROM "organization_provisioning_attempts"
                   WHERE user_id = ?1 AND creation_intent = ?2"#,
                vec![
                    SqlValue::Text(attempt.user_id.clone()),
                    SqlValue::Text(intent.to_owned()),
                ],
            )?;
        }
        let _ = delete_org_provisioning_attempt(
            tx,
            &attempt.replaced_organization_id,
            &attempt.user_id,
            None,
        )?;
        let _ = exec_sql(
            tx,
            &format!(
                r#"INSERT INTO "organization_provisioning_attempts" ({SELECT_PROVISIONING_COLS})
                   VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)"#
            ),
            provisioning_attempt_bindings(attempt),
        )?;
        Ok(prior)
    })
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
    validate_provisioning_attempt_ids(candidate)?;
    run_in_savepoint(storage, "org_prov_attempt", |tx| {
        let _ = exec_sql(
            tx,
            &format!(
                r#"INSERT INTO "organization_provisioning_attempts" ({SELECT_PROVISIONING_COLS})
                   VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                   ON CONFLICT DO NOTHING"#
            ),
            provisioning_attempt_bindings(candidate),
        )?;
        let existing = match candidate.creation_intent.as_deref() {
            Some(intent) => select_attempt_by_pair(
                tx,
                "user_id = ?1 AND creation_intent = ?2",
                &candidate.user_id,
                intent,
            )?,
            None => select_attempt_by_pair(
                tx,
                "replaced_organization_id = ?1 AND user_id = ?2",
                &candidate.replaced_organization_id,
                &candidate.user_id,
            )?,
        };
        existing.ok_or_else(|| {
            RepoError::Conflict(format!(
                "provisioning attempt for {} conflicts with another intent or user",
                candidate.replaced_organization_id
            ))
        })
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

/// Deletes any ordinary (intent-keyed) `organization_provisioning_attempts` row
/// for `(user_id, organization_id)` once the organization is known locally, so a
/// later deliberate creation with the same name mints a new organization instead
/// of reusing the completed attempt.
///
/// Replacement and native-restore attempts (`creation_intent IS NULL`) are
/// preserved because they stay live until their explicit finalization or
/// subscription-claim step completes.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn delete_ordinary_org_provisioning_attempt_by_organization_id<S: StoragePort + ?Sized>(
    storage: &mut S,
    user_id: &str,
    organization_id: &str,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"DELETE FROM "organization_provisioning_attempts"
           WHERE user_id = ?1
             AND organization_id = ?2
             AND creation_intent IS NOT NULL"#,
        vec![
            SqlValue::Text(user_id.to_owned()),
            SqlValue::Text(organization_id.to_owned()),
        ],
    )?;
    Ok(res.rows_affected > 0)
}

/// Combined state of `organization_sync_pauses` and `organization_sync_resume_resets`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OrgSyncPauseState {
    /// Currently paused organization ids.
    pub paused: BTreeSet<String>,
    /// Pending resume-reset nonces keyed by `organization_id`.
    pub resume_resets: StringMap<String>,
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
    let mut resume_resets = StringMap::new();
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
