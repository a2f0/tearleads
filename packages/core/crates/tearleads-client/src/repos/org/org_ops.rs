//! Repositories for `organization_provisioning_attempts`,
//! `organization_sync_pauses`, and `organization_data_usage_snapshots`.

use tearleads_core::canonical::StringSet;

use crate::ports::{SqlValue, StoragePort};

pub use super::org_data_usage::{
    ORGANIZATION_DATA_USAGE_PROJECTION_VERSION, OrganizationDataUsageSnapshot,
    load_org_data_usage_snapshot, purge_org_data_usage_snapshots, save_org_data_usage_snapshot,
};
use super::{
    RepoError, TableRow, WritableRow, exec_changed, exec_sql, req_text, run_in_savepoint, run_sql,
    text_binds, writable_row,
};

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

writable_row! { OrganizationProvisioningAttempt in "organization_provisioning_attempts" =>
    replaced_organization_id, user_id, organization_id, root_container_id,
    identity_bundle_format, serialized_artifacts, creation_intent, created_at
}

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

fn select_provisioning_attempt<S: StoragePort + ?Sized>(
    storage: &mut S,
    where_clause: &str,
    bindings: Vec<SqlValue>,
) -> Result<Option<OrganizationProvisioningAttempt>, RepoError> {
    let clauses = format!("WHERE {where_clause} LIMIT 1");
    OrganizationProvisioningAttempt::first(storage, &clauses, bindings)
}

fn select_attempt_by_pair<S: StoragePort + ?Sized>(
    storage: &mut S,
    where_clause: &str,
    first: &str,
    second: &str,
) -> Result<Option<OrganizationProvisioningAttempt>, RepoError> {
    select_provisioning_attempt(storage, where_clause, text_binds(&[first, second]))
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
        text_binds(&[replaced_organization_id]),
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
            run_sql(
                tx,
                r#"DELETE FROM "organization_provisioning_attempts"
                   WHERE user_id = ?1 AND creation_intent = ?2"#,
                text_binds(&[&attempt.user_id, intent]),
            )?;
        }
        let _ = delete_org_provisioning_attempt(
            tx,
            &attempt.replaced_organization_id,
            &attempt.user_id,
            None,
        )?;
        attempt.insert(tx, "")?;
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
        candidate.insert(tx, "ON CONFLICT DO NOTHING")?;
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
            text_binds(&[replaced_organization_id, user_id, org_id]),
        )?
    } else {
        exec_sql(
            storage,
            r#"DELETE FROM "organization_provisioning_attempts"
               WHERE replaced_organization_id = ?1 AND user_id = ?2"#,
            text_binds(&[replaced_organization_id, user_id]),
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
    exec_changed(
        storage,
        r#"DELETE FROM "organization_provisioning_attempts"
           WHERE user_id = ?1
             AND organization_id = ?2
             AND creation_intent IS NOT NULL"#,
        text_binds(&[user_id, organization_id]),
    )
}

/// Lists the organizations whose sync is paused.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn read_org_sync_pauses<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<StringSet, RepoError> {
    let result = exec_sql(
        storage,
        r#"SELECT organization_id FROM "organization_sync_pauses" ORDER BY organization_id ASC"#,
        Vec::new(),
    )?;
    let mut paused = StringSet::new();
    for row in &result.rows {
        paused.insert(req_text(
            row,
            "organization_sync_pauses",
            "organization_id",
        )?);
    }
    Ok(paused)
}

/// Replaces the organizations whose sync is paused.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn write_org_sync_pauses<S: StoragePort + ?Sized>(
    storage: &mut S,
    paused: &StringSet,
) -> Result<(), RepoError> {
    run_in_savepoint(storage, "org_sync_pause_change", |tx| {
        run_sql(tx, r#"DELETE FROM "organization_sync_pauses""#, Vec::new())?;
        if !paused.is_empty() {
            let rows: Vec<Vec<SqlValue>> =
                paused.iter().map(|org_id| text_binds(&[org_id])).collect();
            let _ = tx.exec_many(
                r#"INSERT INTO "organization_sync_pauses" (organization_id) VALUES (?1)"#,
                &rows,
            )?;
        }
        Ok(())
    })
}
