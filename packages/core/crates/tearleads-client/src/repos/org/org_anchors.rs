//! Immutable organization founder pins (`organization_founders`) and terminal
//! principal grant retirements (`principal_grant_retirements`).

use crate::ports::StoragePort;

use super::{RepoError, query_first, req_text, row_exists, run_in_savepoint, run_sql, text_binds};

/// Immutable organization founder pin in `organization_founders`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrganizationFounderPin {
    /// Organization id.
    pub organization_id: String,
    /// Founder user id.
    pub user_id: String,
    /// Founder signing key fingerprint.
    pub signing_key_fingerprint: String,
    /// Genesis organization state hash.
    pub genesis_state_hash: String,
}

/// Loads the immutable `organization_founders` pin for `organization_id`, if any.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_organization_founder<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
) -> Result<Option<OrganizationFounderPin>, RepoError> {
    query_first(
        storage,
        r#"SELECT organization_id, user_id, signing_key_fingerprint, genesis_state_hash
           FROM "organization_founders" WHERE organization_id = ?1"#,
        text_binds(&[organization_id]),
        |row| {
            Ok(OrganizationFounderPin {
                organization_id: req_text(row, "organization_founders", "organization_id")?,
                user_id: req_text(row, "organization_founders", "user_id")?,
                signing_key_fingerprint: req_text(
                    row,
                    "organization_founders",
                    "signing_key_fingerprint",
                )?,
                genesis_state_hash: req_text(row, "organization_founders", "genesis_state_hash")?,
            })
        },
    )
}

/// Pins an immutable organization founder row; repeats must match verbatim.
///
/// # Errors
/// Returns [`RepoError::EquivocationDetected`] or [`RepoError::Storage`].
pub fn pin_organization_founder<S: StoragePort + ?Sized>(
    storage: &mut S,
    pin: &OrganizationFounderPin,
) -> Result<OrganizationFounderPin, RepoError> {
    run_in_savepoint(storage, "pin_org_founder", |tx| {
        if let Some(existing) = get_organization_founder(tx, &pin.organization_id)? {
            if existing != *pin {
                return Err(RepoError::equivocation_detected(
                    format!("organization_founder:{}", pin.organization_id),
                    "founder pin conflicts with stored genesis founder".to_owned(),
                ));
            }
            return Ok(existing);
        }
        run_sql(
            tx,
            r#"INSERT INTO "organization_founders"
                 (organization_id, user_id, signing_key_fingerprint, genesis_state_hash)
               VALUES (?1, ?2, ?3, ?4)"#,
            text_binds(&[
                &pin.organization_id,
                &pin.user_id,
                &pin.signing_key_fingerprint,
                &pin.genesis_state_hash,
            ]),
        )?;
        Ok(pin.clone())
    })
}

/// Records a terminal `principal_grant_retirements` entry idempotently.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn record_principal_grant_retirement<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    container_id: &str,
    principal_id: &str,
    policy_state_hash: &str,
) -> Result<(), RepoError> {
    run_sql(
        storage,
        r#"INSERT OR IGNORE INTO "principal_grant_retirements"
             (organization_id, container_id, principal_id, policy_state_hash)
           VALUES (?1, ?2, ?3, ?4)"#,
        text_binds(&[
            organization_id,
            container_id,
            principal_id,
            policy_state_hash,
        ]),
    )
}

/// Checks whether a `(organization_id, container_id, principal_id, policy_state_hash)`
/// grant retirement pin is durably recorded.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn is_principal_grant_retired<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    container_id: &str,
    principal_id: &str,
    policy_state_hash: &str,
) -> Result<bool, RepoError> {
    row_exists(
        storage,
        r#"SELECT 1 FROM "principal_grant_retirements"
           WHERE organization_id = ?1 AND container_id = ?2
             AND principal_id = ?3 AND policy_state_hash = ?4"#,
        text_binds(&[
            organization_id,
            container_id,
            principal_id,
            policy_state_hash,
        ]),
    )
}
