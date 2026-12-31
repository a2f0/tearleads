//! Organization-scoped observed user identity pins
//! (`organization_observed_identity_pins`) and effective per-organization pin
//! resolution alongside global verified pins (`trusted_user_identity_pins`).

use crate::ports::{SqlValue, StoragePort, StorageRef};

pub use super::identity_pin_decisions::{
    GlobalPinCandidateMatch, OrgObservedPinUpsertDecision, OrgPinGlobalCheckState,
    decide_org_observed_pin_upsert, step_org_pin_global_check,
};
use super::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, decode_identity_pin_row,
    get_bound_user_id_for_signing_key_dyn, get_trusted_user_identity_pin_dyn, req_provenance,
};
use super::{RepoError, exec_sql, req_text, run_in_savepoint};

const TABLE: &str = "organization_observed_identity_pins";
const INSERT_ORG_PIN_SQL: &str = concat!(
    r#"INSERT INTO "organization_observed_identity_pins" "#,
    "(identity_trust_domain, user_id, format_version, ",
    "signing_suite, signing_public_key, signing_key_fingerprint, ",
    "encapsulation_suite, encapsulation_public_key, encapsulation_key_fingerprint, ",
    "first_seen_at, organization_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
);

pub(super) fn pin_insert_params(pin: &TrustedUserIdentityPin, tail: &str) -> Vec<SqlValue> {
    vec![
        SqlValue::Text(pin.identity_trust_domain.clone()),
        SqlValue::Text(pin.user_id.clone()),
        SqlValue::Integer(pin.format_version),
        SqlValue::Text(pin.signing_suite.clone()),
        SqlValue::Text(pin.signing_public_key.clone()),
        SqlValue::Text(pin.signing_key_fingerprint.clone()),
        SqlValue::Text(pin.encapsulation_suite.clone()),
        SqlValue::Text(pin.encapsulation_public_key.clone()),
        SqlValue::Text(pin.encapsulation_key_fingerprint.clone()),
        SqlValue::Text(pin.first_seen_at.clone()),
        SqlValue::Text(tail.to_owned()),
    ]
}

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

pub(super) fn text_bindings(values: &[&str]) -> Vec<SqlValue> {
    values
        .iter()
        .map(|v| SqlValue::Text((*v).to_owned()))
        .collect()
}

/// Reads an organization-scoped observed pin by
/// `(identity_trust_domain, organization_id, user_id)`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_org_observed_identity_pin<S: StoragePort + ?Sized>(
    storage: &mut S,
    identity_trust_domain: &str,
    organization_id: &str,
    user_id: &str,
) -> Result<Option<TrustedUserIdentityPin>, RepoError> {
    get_org_observed_identity_pin_dyn(
        &mut StorageRef(storage),
        identity_trust_domain,
        organization_id,
        user_id,
    )
}

#[inline(never)]
fn get_org_observed_identity_pin_dyn(
    storage: &mut dyn StoragePort,
    identity_trust_domain: &str,
    organization_id: &str,
    user_id: &str,
) -> Result<Option<TrustedUserIdentityPin>, RepoError> {
    const SQL: &str = concat!(
        "SELECT identity_trust_domain, user_id, format_version, ",
        "signing_suite, signing_public_key, signing_key_fingerprint, ",
        "encapsulation_suite, encapsulation_public_key, encapsulation_key_fingerprint, ",
        r#"first_seen_at FROM "organization_observed_identity_pins" "#,
        "WHERE identity_trust_domain = ?1 AND organization_id = ?2 AND user_id = ?3",
    );
    let res = exec_sql(
        storage,
        SQL,
        text_bindings(&[identity_trust_domain, organization_id, user_id]),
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
pub fn get_effective_user_identity_pin<S: StoragePort + ?Sized>(
    storage: &mut S,
    identity_trust_domain: &str,
    organization_id: Option<&str>,
    user_id: &str,
) -> Result<Option<TrustedUserIdentityPin>, RepoError> {
    let mut storage = StorageRef(storage);
    if let Some(global) =
        get_trusted_user_identity_pin_dyn(&mut storage, identity_trust_domain, user_id)?
    {
        return Ok(Some(global));
    }
    if let Some(org_id) = organization_id.filter(|id| !id.is_empty()) {
        return get_org_observed_identity_pin_dyn(
            &mut storage,
            identity_trust_domain,
            org_id,
            user_id,
        );
    }
    Ok(None)
}

const SELECT_ORG_BOUND_USER_SQL: &str = concat!(
    r#"SELECT user_id FROM "organization_observed_identity_pins" "#,
    "WHERE identity_trust_domain = ?1 AND organization_id = ?2 ",
    "AND signing_key_fingerprint = ?3 ORDER BY first_seen_at ASC, user_id ASC LIMIT 1",
);

/// Reads the `user_id` bound to `(identity_trust_domain, organization_id,
/// signing_key_fingerprint)` in `organization_observed_identity_pins`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_bound_user_id_for_org_signing_key<S: StoragePort + ?Sized>(
    storage: &mut S,
    identity_trust_domain: &str,
    organization_id: &str,
    signing_key_fingerprint: &str,
) -> Result<Option<String>, RepoError> {
    let mut s = StorageRef(storage);
    get_bound_user_id_for_org_signing_key_dyn(
        &mut s,
        identity_trust_domain,
        organization_id,
        signing_key_fingerprint,
    )
}

#[inline(never)]
fn get_bound_user_id_for_org_signing_key_dyn(
    storage: &mut dyn StoragePort,
    domain: &str,
    org_id: &str,
    key_fp: &str,
) -> Result<Option<String>, RepoError> {
    let bindings = text_bindings(&[domain, org_id, key_fp]);
    let res = exec_sql(storage, SELECT_ORG_BOUND_USER_SQL, bindings)?;
    res.rows
        .first()
        .map(|row| req_text(row, TABLE, "user_id"))
        .transpose()
}

struct OrgPinLookup {
    global: Option<TrustedUserIdentityPin>,
    global_bound: Option<String>,
    org_existing: Option<TrustedUserIdentityPin>,
    org_bound: Option<String>,
}

fn apply_org_observed_pin_decision(
    tx: &mut dyn StoragePort,
    organization_id: &str,
    pin: &TrustedUserIdentityPin,
    lookup: OrgPinLookup,
    decision: OrgObservedPinUpsertDecision,
) -> Result<TrustedUserIdentityPin, RepoError> {
    let equiv = |detail: String| {
        RepoError::equivocation_detected(
            format!(
                "org_observed_identity:{}/{organization_id}/{}",
                pin.identity_trust_domain, pin.user_id
            ),
            detail,
        )
    };
    match decision {
        OrgObservedPinUpsertDecision::InvalidOrganizationId => Err(RepoError::invalid_input(
            "organization_observed_identity_pins requires non-empty organization_id",
        )),
        OrgObservedPinUpsertDecision::InvalidFormatVersion => {
            Err(RepoError::InvalidInput(format!(
                "organization identity pin format_version must be 1, got {}",
                pin.format_version
            )))
        }
        OrgObservedPinUpsertDecision::InvalidProvenance => Err(RepoError::invalid_input(
            "organization_observed_identity_pins stores only observed provenance",
        )),
        OrgObservedPinUpsertDecision::ReuseGlobalPin => lookup.global.ok_or_else(|| {
            RepoError::corrupt_row(TABLE, "user_id", "missing global pin for reuse".to_owned())
        }),
        OrgObservedPinUpsertDecision::KeepExistingOrgPin => lookup.org_existing.ok_or_else(|| {
            RepoError::corrupt_row(TABLE, "user_id", "missing org pin for reuse".to_owned())
        }),
        OrgObservedPinUpsertDecision::EquivocationGlobalSameUser => Err(equiv(
            "identity pin keys or fingerprints conflict with stored pin".to_owned(),
        )),
        OrgObservedPinUpsertDecision::EquivocationGlobalSigningKey => Err(equiv(format!(
            "signing key fingerprint already bound to user {}",
            lookup.global_bound.unwrap_or_default()
        ))),
        OrgObservedPinUpsertDecision::EquivocationOrgSameUser => Err(equiv(
            "identity pin keys or fingerprints conflict with stored organization pin".to_owned(),
        )),
        OrgObservedPinUpsertDecision::EquivocationOrgSigningKey => Err(equiv(format!(
            "signing key fingerprint already bound to user {} in organization {organization_id}",
            lookup.org_bound.unwrap_or_default()
        ))),
        OrgObservedPinUpsertDecision::Insert => {
            let _ = exec_sql(
                tx,
                INSERT_ORG_PIN_SQL,
                pin_insert_params(pin, organization_id),
            )?;
            Ok(pin.clone())
        }
    }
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
pub fn upsert_org_observed_identity_pin<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    pin: &TrustedUserIdentityPin,
) -> Result<TrustedUserIdentityPin, RepoError> {
    upsert_org_observed_identity_pin_dyn(&mut StorageRef(storage), organization_id, pin)
}

#[inline(never)]
fn upsert_org_observed_identity_pin_dyn(
    storage: &mut dyn StoragePort,
    organization_id: &str,
    pin: &TrustedUserIdentityPin,
) -> Result<TrustedUserIdentityPin, RepoError> {
    let pre = decide_org_observed_pin_upsert(
        organization_id.is_empty(),
        pin.format_version,
        pin.provenance,
        None,
        false,
        None,
        false,
    );
    if pre != OrgObservedPinUpsertDecision::Insert {
        let empty = OrgPinLookup {
            global: None,
            global_bound: None,
            org_existing: None,
            org_bound: None,
        };
        return apply_org_observed_pin_decision(storage, organization_id, pin, empty, pre);
    }
    run_in_savepoint(storage, "upsert_org_identity_pin", |tx| {
        let global =
            get_trusted_user_identity_pin_dyn(tx, &pin.identity_trust_domain, &pin.user_id)?;
        let global_match = global.as_ref().map(|row| pin_keys_match(row, pin));
        let global_bound = if global_match.is_none() {
            get_bound_user_id_for_signing_key_dyn(
                tx,
                &pin.identity_trust_domain,
                &pin.signing_key_fingerprint,
            )?
            .filter(|uid| uid != &pin.user_id)
        } else {
            None
        };
        let org_existing = if global_match.is_none() && global_bound.is_none() {
            get_org_observed_identity_pin_dyn(
                tx,
                &pin.identity_trust_domain,
                organization_id,
                &pin.user_id,
            )?
        } else {
            None
        };
        let org_match = org_existing.as_ref().map(|row| pin_keys_match(row, pin));
        let org_bound = if global_match.is_none() && global_bound.is_none() && org_match.is_none() {
            get_bound_user_id_for_org_signing_key_dyn(
                tx,
                &pin.identity_trust_domain,
                organization_id,
                &pin.signing_key_fingerprint,
            )?
            .filter(|uid| uid != &pin.user_id)
        } else {
            None
        };
        let decision = decide_org_observed_pin_upsert(
            organization_id.is_empty(),
            pin.format_version,
            pin.provenance,
            global_match,
            global_bound.is_some(),
            org_match,
            org_bound.is_some(),
        );
        let lookup = OrgPinLookup {
            global,
            global_bound,
            org_existing,
            org_bound,
        };
        apply_org_observed_pin_decision(tx, organization_id, pin, lookup, decision)
    })
}

/// Removes organization-scoped observed rows superseded by a verified global
/// `Link` or `SelfPin` in `trusted_user_identity_pins`.
#[inline(never)]
pub(super) fn clear_org_observed_pins_superseded_by(
    tx: &mut dyn StoragePort,
    identity_trust_domain: &str,
    user_id: &str,
    signing_key_fingerprint: &str,
) -> Result<(), RepoError> {
    let _ = exec_sql(
        tx,
        r#"DELETE FROM "organization_observed_identity_pins"
           WHERE identity_trust_domain = ?1
             AND (user_id = ?2 OR signing_key_fingerprint = ?3)"#,
        text_bindings(&[identity_trust_domain, user_id, signing_key_fingerprint]),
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
    const SQL: &str = concat!(
        r#"SELECT p.identity_trust_domain, NULL AS organization_id, p.user_id, "#,
        r#"p.signing_public_key, p.encapsulation_public_key, p.provenance, c.state_hash "#,
        r#"FROM "trusted_user_identity_pins" p JOIN "user_device_chain_checkpoints" c "#,
        r#"ON c.identity_trust_domain = p.identity_trust_domain AND c.user_id = p.user_id "#,
        r#"AND c.root_signing_key_fingerprint = p.signing_key_fingerprint "#,
        r#"AND c.root_recovery_key_fingerprint = p.encapsulation_key_fingerprint "#,
        r#"UNION ALL "#,
        r#"SELECT o.identity_trust_domain, o.organization_id, o.user_id, "#,
        r#"o.signing_public_key, o.encapsulation_public_key, 'observed' AS provenance, c.state_hash "#,
        r#"FROM "organization_observed_identity_pins" o JOIN "user_device_chain_checkpoints" c "#,
        r#"ON c.identity_trust_domain = o.identity_trust_domain AND c.user_id = o.user_id "#,
        r#"AND c.root_signing_key_fingerprint = o.signing_key_fingerprint "#,
        r#"AND c.root_recovery_key_fingerprint = o.encapsulation_key_fingerprint "#,
        r#"WHERE NOT EXISTS (SELECT 1 FROM "trusted_user_identity_pins" g "#,
        r#"WHERE g.identity_trust_domain = o.identity_trust_domain AND g.user_id = o.user_id)"#,
    );
    let res = exec_sql(storage, SQL, Vec::new())?;
    let mut out = Vec::with_capacity(res.rows.len());
    for row in &res.rows {
        let provenance = req_provenance(row)?;
        let mut r = super::RowReader::new(row, PINS);
        let entry = VerifiedUserIdentity {
            identity_trust_domain: r.req_text("identity_trust_domain"),
            organization_id: r.opt_text("organization_id"),
            user_id: r.req_text("user_id"),
            signing_public_key: r.req_text("signing_public_key"),
            encapsulation_public_key: r.req_text("encapsulation_public_key"),
            device_state_hash: r.req_text("state_hash"),
            provenance,
        };
        out.push(r.finish(entry)?);
    }
    Ok(out)
}
