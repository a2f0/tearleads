//! Organization-scoped observed user identity pins
//! (`organization_observed_identity_pins`) and effective per-organization pin
//! resolution alongside global verified pins (`trusted_user_identity_pins`).

use crate::ports::{SqlValue, StoragePort};

use super::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, decode_identity_pin_row,
    get_bound_user_id_for_signing_key, get_trusted_user_identity_pin, req_provenance,
};
use super::{RepoError, exec_sql, req_text, run_in_savepoint};

const TABLE: &str = "organization_observed_identity_pins";

pub(super) fn pin_keys_match(
    left: &TrustedUserIdentityPin,
    right: &TrustedUserIdentityPin,
) -> bool {
    left.format_version == right.format_version
        && left.signing_suite == right.signing_suite
        && left.signing_public_key == right.signing_public_key
        && left.signing_key_fingerprint == right.signing_key_fingerprint
        && left.encapsulation_suite == right.encapsulation_suite
        && left.encapsulation_public_key == right.encapsulation_public_key
        && left.encapsulation_key_fingerprint == right.encapsulation_key_fingerprint
}

/// Reads an organization-scoped observed pin by
/// `(identity_trust_domain, organization_id, user_id)`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
#[inline(never)]
pub fn get_org_observed_identity_pin<S: StoragePort + ?Sized>(
    storage: &mut S,
    identity_trust_domain: &str,
    organization_id: &str,
    user_id: &str,
) -> Result<Option<TrustedUserIdentityPin>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT identity_trust_domain, user_id, format_version,
                  signing_suite, signing_public_key, signing_key_fingerprint,
                  encapsulation_suite, encapsulation_public_key, encapsulation_key_fingerprint,
                  first_seen_at
           FROM "organization_observed_identity_pins"
           WHERE identity_trust_domain = ?1 AND organization_id = ?2 AND user_id = ?3"#,
        vec![
            SqlValue::Text(identity_trust_domain.to_owned()),
            SqlValue::Text(organization_id.to_owned()),
            SqlValue::Text(user_id.to_owned()),
        ],
    )?;
    let Some(row) = res.rows.first() else {
        return Ok(None);
    };
    decode_identity_pin_row(row, TABLE, IdentityPinProvenance::Observed).map(Some)
}

/// Resolves the effective identity pin for `user_id` inside `organization_id`:
/// 1. Any global pin in `trusted_user_identity_pins` (`SelfPin`, `Link`, or a
///    backup-restored global `Observed` pin) takes precedence across all
///    organizations.
/// 2. Otherwise, when `organization_id` is present and non-empty, returns any
///    organization-scoped observed pin in `organization_observed_identity_pins`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
#[inline(never)]
pub fn get_effective_user_identity_pin<S: StoragePort + ?Sized>(
    storage: &mut S,
    identity_trust_domain: &str,
    organization_id: Option<&str>,
    user_id: &str,
) -> Result<Option<TrustedUserIdentityPin>, RepoError> {
    if let Some(global) = get_trusted_user_identity_pin(storage, identity_trust_domain, user_id)? {
        return Ok(Some(global));
    }
    if let Some(org_id) = organization_id.filter(|id| !id.is_empty()) {
        return get_org_observed_identity_pin(storage, identity_trust_domain, org_id, user_id);
    }
    Ok(None)
}

/// Reads the `user_id` bound to `(identity_trust_domain, organization_id,
/// signing_key_fingerprint)` in `organization_observed_identity_pins`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
#[inline(never)]
pub fn get_bound_user_id_for_org_signing_key<S: StoragePort + ?Sized>(
    storage: &mut S,
    identity_trust_domain: &str,
    organization_id: &str,
    signing_key_fingerprint: &str,
) -> Result<Option<String>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT user_id FROM "organization_observed_identity_pins"
           WHERE identity_trust_domain = ?1 AND organization_id = ?2
             AND signing_key_fingerprint = ?3
           ORDER BY first_seen_at ASC, user_id ASC
           LIMIT 1"#,
        vec![
            SqlValue::Text(identity_trust_domain.to_owned()),
            SqlValue::Text(organization_id.to_owned()),
            SqlValue::Text(signing_key_fingerprint.to_owned()),
        ],
    )?;
    let Some(row) = res.rows.first() else {
        return Ok(None);
    };
    Ok(Some(req_text(row, TABLE, "user_id")?))
}

/// Inserts an immutable organization-scoped `Observed` identity pin for
/// `(identity_trust_domain, organization_id, user_id)`.
///
/// Enforces:
/// - Any existing global pin in `trusted_user_identity_pins` for `user_id` must
///   match exactly (and is returned unchanged without duplicating).
/// - No global pin in `trusted_user_identity_pins` may bind the same signing
///   key to a different user.
/// - Within `(identity_trust_domain, organization_id)`, an existing observed pin
///   for `user_id` is immutable and one signing key binds at most one user.
///
/// # Errors
/// Returns [`RepoError::InvalidInput`], [`RepoError::EquivocationDetected`], or
/// [`RepoError::Storage`].
#[inline(never)]
pub fn upsert_org_observed_identity_pin<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    pin: &TrustedUserIdentityPin,
) -> Result<TrustedUserIdentityPin, RepoError> {
    if organization_id.is_empty() {
        return Err(RepoError::invalid_input(
            "organization_observed_identity_pins requires non-empty organization_id",
        ));
    }
    if pin.format_version != 1 {
        return Err(RepoError::InvalidInput(format!(
            "organization identity pin format_version must be 1, got {}",
            pin.format_version
        )));
    }
    if pin.provenance != IdentityPinProvenance::Observed {
        return Err(RepoError::invalid_input(
            "organization_observed_identity_pins stores only observed provenance",
        ));
    }
    let scope = format!(
        "org_observed_identity:{}/{organization_id}/{}",
        pin.identity_trust_domain, pin.user_id
    );
    run_in_savepoint(storage, "upsert_org_identity_pin", |tx| {
        if let Some(global) =
            get_trusted_user_identity_pin(tx, &pin.identity_trust_domain, &pin.user_id)?
        {
            if !pin_keys_match(&global, pin) {
                return Err(RepoError::EquivocationDetected {
                    scope: scope.clone(),
                    detail: "identity pin keys or fingerprints conflict with stored pin".to_owned(),
                });
            }
            return Ok(global);
        }
        if let Some(bound_user_id) = get_bound_user_id_for_signing_key(
            tx,
            &pin.identity_trust_domain,
            &pin.signing_key_fingerprint,
        )? && bound_user_id != pin.user_id
        {
            return Err(RepoError::EquivocationDetected {
                scope: scope.clone(),
                detail: format!("signing key fingerprint already bound to user {bound_user_id}"),
            });
        }
        if let Some(existing) = get_org_observed_identity_pin(
            tx,
            &pin.identity_trust_domain,
            organization_id,
            &pin.user_id,
        )? {
            if !pin_keys_match(&existing, pin) {
                return Err(RepoError::EquivocationDetected {
                    scope: scope.clone(),
                    detail:
                        "identity pin keys or fingerprints conflict with stored organization pin"
                            .to_owned(),
                });
            }
            return Ok(existing);
        }
        if let Some(bound_user_id) = get_bound_user_id_for_org_signing_key(
            tx,
            &pin.identity_trust_domain,
            organization_id,
            &pin.signing_key_fingerprint,
        )? && bound_user_id != pin.user_id
        {
            return Err(RepoError::EquivocationDetected {
                scope,
                detail: format!(
                    "signing key fingerprint already bound to user {bound_user_id} in organization {organization_id}"
                ),
            });
        }
        let _ = exec_sql(
            tx,
            r#"INSERT INTO "organization_observed_identity_pins"
                 (identity_trust_domain, organization_id, user_id, format_version,
                  signing_suite, signing_public_key, signing_key_fingerprint,
                  encapsulation_suite, encapsulation_public_key, encapsulation_key_fingerprint,
                  first_seen_at)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)"#,
            vec![
                SqlValue::Text(pin.identity_trust_domain.clone()),
                SqlValue::Text(organization_id.to_owned()),
                SqlValue::Text(pin.user_id.clone()),
                SqlValue::Integer(pin.format_version),
                SqlValue::Text(pin.signing_suite.clone()),
                SqlValue::Text(pin.signing_public_key.clone()),
                SqlValue::Text(pin.signing_key_fingerprint.clone()),
                SqlValue::Text(pin.encapsulation_suite.clone()),
                SqlValue::Text(pin.encapsulation_public_key.clone()),
                SqlValue::Text(pin.encapsulation_key_fingerprint.clone()),
                SqlValue::Text(pin.first_seen_at.clone()),
            ],
        )?;
        Ok(pin.clone())
    })
}

/// Removes organization-scoped observed rows superseded by a verified global
/// `Link` or `SelfPin` in `trusted_user_identity_pins`.
#[inline(never)]
pub(super) fn clear_org_observed_pins_superseded_by<S: StoragePort + ?Sized>(
    tx: &mut S,
    identity_trust_domain: &str,
    user_id: &str,
    signing_key_fingerprint: &str,
) -> Result<(), RepoError> {
    let _ = exec_sql(
        tx,
        r#"DELETE FROM "organization_observed_identity_pins"
           WHERE identity_trust_domain = ?1
             AND (user_id = ?2 OR signing_key_fingerprint = ?3)"#,
        vec![
            SqlValue::Text(identity_trust_domain.to_owned()),
            SqlValue::Text(user_id.to_owned()),
            SqlValue::Text(signing_key_fingerprint.to_owned()),
        ],
    )?;
    Ok(())
}

/// A pinned identity, and the newest state of the device chain that it signed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedUserIdentity {
    /// Canonical API authority URL.
    pub identity_trust_domain: String,
    /// Owning organization when this pin is an organization-scoped observed pin;
    /// `None` for global pins in `trusted_user_identity_pins`.
    pub organization_id: Option<String>,
    /// Pinned user id.
    pub user_id: String,
    /// How this install came to trust the pinned keys.
    pub provenance: IdentityPinProvenance,
    /// Base64 signing public key.
    pub signing_public_key: String,
    /// Base64 encapsulation public key.
    pub encapsulation_public_key: String,
    /// Hex SHA-256 state hash of the chain's newest verified state.
    pub device_state_hash: String,
}

/// Reads every pinned identity whose device chain has been verified (global
/// pins in `trusted_user_identity_pins` plus organization-scoped observed pins
/// in `organization_observed_identity_pins` for users without a global pin).
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
#[inline(never)]
pub fn list_verified_user_identities<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<VerifiedUserIdentity>, RepoError> {
    const PINS: &str = "trusted_user_identity_pins";
    const CHAINS: &str = "user_device_chain_checkpoints";
    let sql = r#"SELECT p.identity_trust_domain, NULL AS organization_id, p.user_id,
                        p.signing_public_key, p.encapsulation_public_key,
                        p.provenance, c.state_hash
                 FROM "trusted_user_identity_pins" p
                 JOIN "user_device_chain_checkpoints" c
                   ON c.identity_trust_domain = p.identity_trust_domain
                  AND c.user_id = p.user_id
                  AND c.root_signing_key_fingerprint = p.signing_key_fingerprint
                  AND c.root_recovery_key_fingerprint = p.encapsulation_key_fingerprint
                 UNION ALL
                 SELECT o.identity_trust_domain, o.organization_id, o.user_id,
                        o.signing_public_key, o.encapsulation_public_key,
                        'observed' AS provenance, c.state_hash
                 FROM "organization_observed_identity_pins" o
                 JOIN "user_device_chain_checkpoints" c
                   ON c.identity_trust_domain = o.identity_trust_domain
                  AND c.user_id = o.user_id
                  AND c.root_signing_key_fingerprint = o.signing_key_fingerprint
                  AND c.root_recovery_key_fingerprint = o.encapsulation_key_fingerprint
                 WHERE NOT EXISTS (
                   SELECT 1 FROM "trusted_user_identity_pins" g
                   WHERE g.identity_trust_domain = o.identity_trust_domain
                     AND g.user_id = o.user_id
                 )"#;
    let res = exec_sql(storage, sql, Vec::new())?;
    let mut out = Vec::with_capacity(res.rows.len());
    for row in &res.rows {
        let organization_id = super::opt_text(row, TABLE, "organization_id")?;
        let table = if organization_id.is_some() {
            TABLE
        } else {
            PINS
        };
        out.push(VerifiedUserIdentity {
            identity_trust_domain: req_text(row, table, "identity_trust_domain")?,
            organization_id,
            user_id: req_text(row, table, "user_id")?,
            signing_public_key: req_text(row, table, "signing_public_key")?,
            encapsulation_public_key: req_text(row, table, "encapsulation_public_key")?,
            device_state_hash: req_text(row, CHAINS, "state_hash")?,
            provenance: req_provenance(row)?,
        });
    }
    Ok(out)
}
