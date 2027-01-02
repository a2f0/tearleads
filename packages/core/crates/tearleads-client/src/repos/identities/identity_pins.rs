//! Immutable user identity pins (`trusted_user_identity_pins`) and verified
//! user device-chain checkpoints (`user_device_chain_checkpoints`).

use crate::ports::{SqlRow, SqlValue, StoragePort, StorageRef};
use tearleads_core::canonical::StringSet;
use tearleads_core::encode_lower_hex;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;

use super::org_identity_pins::{clear_org_observed_pins_superseded_by, pin_keys_match};
use super::{
    RepoError, exec_sql, query_all, query_first, req_name, req_text, run_in_savepoint, run_sql,
    text_binds,
};

pub use super::device_chain_checkpoints::{
    UserDeviceChainCheckpoint, advance_user_device_chain_checkpoint, device_chain_scope,
    get_user_device_chain_checkpoint, is_device_chain_scope, list_user_device_chain_heads,
};
pub use super::identity_pin_decisions::{TrustedPinUpsertDecision, decide_trusted_pin_upsert};
pub use super::org_identity_pins::{
    VerifiedUserIdentity, get_effective_user_identity_pin, get_org_observed_identity_pin,
    list_verified_user_identities, upsert_org_observed_identity_pin,
};

tearleads_core::closed_names! {
    /// Monotonic provenance lattice for `trusted_user_identity_pins`
    /// (`Observed < Link < SelfPin`).
    #[derive(PartialOrd, Ord)]
    IdentityPinProvenance {
        /// First server observation for a user named by signed state.
        Observed => "observed",
        /// Independently exchanged identity link.
        Link => "link",
        /// User's own local identity keys.
        SelfPin => "self",
    }
}

/// Immutable user identity pin in `trusted_user_identity_pins`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrustedUserIdentityPin {
    /// Canonical API authority URL.
    pub identity_trust_domain: String,
    /// Pinned user id.
    pub user_id: String,
    /// Pin format version (always `1`).
    pub format_version: i64,
    /// Signing algorithm (`ML-DSA-87`).
    pub signing_suite: String,
    /// Base64 signing public key.
    pub signing_public_key: String,
    /// Hex SHA-256 signing key fingerprint.
    pub signing_key_fingerprint: String,
    /// Encapsulation algorithm (`ML-KEM-1024`).
    pub encapsulation_suite: String,
    /// Base64 encapsulation public key.
    pub encapsulation_public_key: String,
    /// Hex SHA-256 encapsulation key fingerprint.
    pub encapsulation_key_fingerprint: String,
    /// Immutable ISO-8601 first-seen timestamp.
    pub first_seen_at: String,
    /// Monotonically rising provenance (`observed < link < self`).
    pub provenance: IdentityPinProvenance,
}

impl TrustedUserIdentityPin {
    /// The pin of a user's root keys: an ML-DSA-87 signing key and an ML-KEM-1024 recovery
    /// key.
    #[must_use]
    pub fn of_root_keys(
        identity_trust_domain: &str,
        user_id: &str,
        signing_public_key: &[u8],
        recovery_public_key: &[u8],
        provenance: IdentityPinProvenance,
        first_seen_at: &str,
    ) -> Self {
        Self {
            identity_trust_domain: identity_trust_domain.to_owned(),
            user_id: user_id.to_owned(),
            format_version: 1,
            signing_suite: "ML-DSA-87".to_owned(),
            signing_public_key: encode_canonical_base64(signing_public_key),
            signing_key_fingerprint: encode_lower_hex(&sha256_bytes(signing_public_key)),
            encapsulation_suite: "ML-KEM-1024".to_owned(),
            encapsulation_public_key: encode_canonical_base64(recovery_public_key),
            encapsulation_key_fingerprint: encode_lower_hex(&sha256_bytes(recovery_public_key)),
            first_seen_at: first_seen_at.to_owned(),
            provenance,
        }
    }
}

/// Reads a `trusted_user_identity_pins` row by `(identity_trust_domain, user_id)`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_trusted_user_identity_pin<S: StoragePort + ?Sized>(
    storage: &mut S,
    identity_trust_domain: &str,
    user_id: &str,
) -> Result<Option<TrustedUserIdentityPin>, RepoError> {
    get_trusted_user_identity_pin_dyn(&mut StorageRef(storage), identity_trust_domain, user_id)
}

#[inline(never)]
pub(super) fn get_trusted_user_identity_pin_dyn(
    storage: &mut dyn StoragePort,
    identity_trust_domain: &str,
    user_id: &str,
) -> Result<Option<TrustedUserIdentityPin>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT identity_trust_domain, user_id, format_version, signing_suite, signing_public_key, signing_key_fingerprint, encapsulation_suite, encapsulation_public_key, encapsulation_key_fingerprint, first_seen_at, provenance FROM "trusted_user_identity_pins" WHERE identity_trust_domain = ?1 AND user_id = ?2"#,
        text_binds(&[identity_trust_domain, user_id]),
    )?;
    let Some(row) = res.rows.first() else {
        return Ok(None);
    };
    let provenance = req_provenance(row)?;
    decode_identity_pin_row(row, "trusted_user_identity_pins", provenance).map(Some)
}

#[inline(never)]
pub(super) fn decode_identity_pin_row(
    row: &SqlRow,
    table: &'static str,
    provenance: IdentityPinProvenance,
) -> Result<TrustedUserIdentityPin, RepoError> {
    let mut r = super::RowReader::new(row, table);
    let rec = TrustedUserIdentityPin {
        identity_trust_domain: r.req_text("identity_trust_domain"),
        user_id: r.req_text("user_id"),
        format_version: r.req_i64("format_version"),
        signing_suite: r.req_text("signing_suite"),
        signing_public_key: r.req_text("signing_public_key"),
        signing_key_fingerprint: r.req_text("signing_key_fingerprint"),
        encapsulation_suite: r.req_text("encapsulation_suite"),
        encapsulation_public_key: r.req_text("encapsulation_public_key"),
        encapsulation_key_fingerprint: r.req_text("encapsulation_key_fingerprint"),
        first_seen_at: r.req_text("first_seen_at"),
        provenance,
    };
    r.finish(rec)
}

pub(super) fn req_provenance(row: &SqlRow) -> Result<IdentityPinProvenance, RepoError> {
    req_name(
        row,
        "trusted_user_identity_pins",
        "provenance",
        IdentityPinProvenance::parse,
    )
}

/// Lists the users whose identity this install did not just take from the server.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_verified_user_ids<S: StoragePort + ?Sized>(
    storage: &mut S,
    identity_trust_domain: &str,
) -> Result<StringSet, RepoError> {
    query_all(
        storage,
        r#"SELECT user_id FROM "trusted_user_identity_pins"
           WHERE identity_trust_domain = ?1 AND provenance IN ('link', 'self')"#,
        text_binds(&[identity_trust_domain]),
        |row| req_text(row, "trusted_user_identity_pins", "user_id"),
    )
    .map(StringSet::from_iter)
}

const SELECT_BOUND_USER_SQL: &str = concat!(
    r#"SELECT user_id FROM "trusted_user_identity_pins" "#,
    "WHERE identity_trust_domain = ?1 AND signing_key_fingerprint = ?2 ",
    "ORDER BY first_seen_at ASC, user_id ASC LIMIT 1",
);

/// Reads the pinned `user_id` bound to `(identity_trust_domain, signing_key_fingerprint)`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_bound_user_id_for_signing_key<S: StoragePort + ?Sized>(
    storage: &mut S,
    identity_trust_domain: &str,
    signing_key_fingerprint: &str,
) -> Result<Option<String>, RepoError> {
    let mut s = StorageRef(storage);
    get_bound_user_id_for_signing_key_dyn(&mut s, identity_trust_domain, signing_key_fingerprint)
}

#[inline(never)]
pub(super) fn get_bound_user_id_for_signing_key_dyn(
    storage: &mut dyn StoragePort,
    identity_trust_domain: &str,
    signing_key_fingerprint: &str,
) -> Result<Option<String>, RepoError> {
    let bindings = text_binds(&[identity_trust_domain, signing_key_fingerprint]);
    query_first(storage, SELECT_BOUND_USER_SQL, bindings, |row| {
        req_text(row, "trusted_user_identity_pins", "user_id")
    })
}

fn read_other_signing_key_holders(
    tx: &mut dyn StoragePort,
    pin: &TrustedUserIdentityPin,
) -> Result<(Option<IdentityPinProvenance>, Option<String>), RepoError> {
    let holders = exec_sql(
        tx,
        r#"SELECT user_id, provenance FROM "trusted_user_identity_pins" WHERE identity_trust_domain = ?1 AND signing_key_fingerprint = ?2 AND user_id != ?3 ORDER BY first_seen_at ASC, user_id ASC"#,
        text_binds(&[
            &pin.identity_trust_domain,
            &pin.signing_key_fingerprint,
            &pin.user_id,
        ]),
    )?;
    let mut max_prov: Option<IdentityPinProvenance> = None;
    let mut conflict_user_id: Option<String> = None;
    for row in &holders.rows {
        let bound_user_id = req_text(row, "trusted_user_identity_pins", "user_id")?;
        let prov = req_provenance(row)?;
        max_prov = Some(max_prov.map_or(prov, |prev| prev.max(prov)));
        if conflict_user_id.is_none()
            && !(prov == IdentityPinProvenance::Observed
                && pin.provenance >= IdentityPinProvenance::Link)
        {
            conflict_user_id = Some(bound_user_id);
        }
    }
    Ok((max_prov, conflict_user_id))
}

fn apply_trusted_pin_upsert_decision(
    tx: &mut dyn StoragePort,
    pin: &TrustedUserIdentityPin,
    existing: Option<TrustedUserIdentityPin>,
    conflict_user_id: Option<String>,
    decision: TrustedPinUpsertDecision,
) -> Result<TrustedUserIdentityPin, RepoError> {
    let scope = || {
        format!(
            "trusted_identity:{}/{}",
            pin.identity_trust_domain, pin.user_id
        )
    };
    let domain_user = || text_binds(&[&pin.identity_trust_domain, &pin.user_id]);
    let clear_org = |tx: &mut dyn StoragePort, clear: bool| -> Result<(), RepoError> {
        if clear {
            clear_org_observed_pins_superseded_by(
                tx,
                &pin.identity_trust_domain,
                &pin.user_id,
                &pin.signing_key_fingerprint,
            )?;
        }
        Ok(())
    };
    match decision {
        TrustedPinUpsertDecision::InvalidFormatVersion => Err(RepoError::InvalidInput(format!(
            "trusted identity pin format_version must be 1, got {}",
            pin.format_version
        ))),
        TrustedPinUpsertDecision::KeepOrUpgradeExisting {
            upgrade_provenance,
            effective_provenance,
            clear_org_observed,
        } => {
            let stored = existing.ok_or_else(|| {
                RepoError::corrupt_row(
                    "trusted_user_identity_pins",
                    "user_id",
                    "missing stored row for matching pin".to_owned(),
                )
            })?;
            if upgrade_provenance {
                let mut params = domain_user();
                params.push(SqlValue::Text(effective_provenance.as_str().to_owned()));
                run_sql(
                    tx,
                    r#"UPDATE "trusted_user_identity_pins" SET provenance = ?3 WHERE identity_trust_domain = ?1 AND user_id = ?2"#,
                    params,
                )?;
            }
            clear_org(tx, clear_org_observed)?;
            Ok(TrustedUserIdentityPin {
                provenance: effective_provenance,
                ..stored
            })
        }
        TrustedPinUpsertDecision::EquivocationSameUser => Err(RepoError::equivocation_detected(
            scope(),
            "identity pin keys or fingerprints conflict with stored pin".to_owned(),
        )),
        TrustedPinUpsertDecision::EquivocationSigningKeyHolder => {
            Err(RepoError::equivocation_detected(
                scope(),
                format!(
                    "signing key fingerprint already bound to user {}",
                    conflict_user_id.unwrap_or_default()
                ),
            ))
        }
        TrustedPinUpsertDecision::Insert {
            replace_same_user_observed,
            evict_other_observed_key_holders,
            clear_org_observed,
        } => {
            if evict_other_observed_key_holders {
                run_sql(
                    tx,
                    r#"DELETE FROM "trusted_user_identity_pins" WHERE identity_trust_domain = ?1 AND signing_key_fingerprint = ?2 AND user_id != ?3 AND provenance = 'observed'"#,
                    text_binds(&[
                        &pin.identity_trust_domain,
                        &pin.signing_key_fingerprint,
                        &pin.user_id,
                    ]),
                )?;
            }
            if replace_same_user_observed {
                run_sql(
                    tx,
                    r#"DELETE FROM "trusted_user_identity_pins" WHERE identity_trust_domain = ?1 AND user_id = ?2"#,
                    domain_user(),
                )?;
            }
            run_sql(
                tx,
                r#"INSERT INTO "trusted_user_identity_pins" (identity_trust_domain, user_id, format_version, signing_suite, signing_public_key, signing_key_fingerprint, encapsulation_suite, encapsulation_public_key, encapsulation_key_fingerprint, first_seen_at, provenance) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)"#,
                super::org_identity_pins::pin_insert_params(pin, pin.provenance.as_str()),
            )?;
            clear_org(tx, clear_org_observed)?;
            Ok(pin.clone())
        }
    }
}

/// Inserts a new `trusted_user_identity_pins` row or raises `provenance`
/// monotonically (`observed -> link -> self`) while preserving `first_seen_at`
/// and rejecting any change to suites, public keys, or fingerprints as
/// [`RepoError::EquivocationDetected`], except that a verified `link` or `self`
/// pin may supersede an unverified global `observed` row.
///
/// # Errors
/// Returns [`RepoError::InvalidInput`], [`RepoError::EquivocationDetected`], or
/// [`RepoError::Storage`].
pub fn upsert_trusted_user_identity_pin<S: StoragePort + ?Sized>(
    storage: &mut S,
    pin: &TrustedUserIdentityPin,
) -> Result<TrustedUserIdentityPin, RepoError> {
    upsert_trusted_user_identity_pin_dyn(&mut StorageRef(storage), pin)
}

#[inline(never)]
fn upsert_trusted_user_identity_pin_dyn(
    storage: &mut dyn StoragePort,
    pin: &TrustedUserIdentityPin,
) -> Result<TrustedUserIdentityPin, RepoError> {
    if pin.format_version != 1 {
        return apply_trusted_pin_upsert_decision(
            storage,
            pin,
            None,
            None,
            TrustedPinUpsertDecision::InvalidFormatVersion,
        );
    }
    run_in_savepoint(storage, "upsert_identity_pin", |tx| {
        let existing =
            get_trusted_user_identity_pin_dyn(tx, &pin.identity_trust_domain, &pin.user_id)?;
        let existing_summary = existing
            .as_ref()
            .map(|row| (row.provenance, pin_keys_match(row, pin)));
        let (max_other_holder, conflict_user_id) =
            if existing_summary.is_some_and(|(_, matched)| matched) {
                (None, None)
            } else {
                read_other_signing_key_holders(tx, pin)?
            };
        let decision = decide_trusted_pin_upsert(
            pin.format_version,
            pin.provenance,
            existing_summary,
            max_other_holder,
        );
        apply_trusted_pin_upsert_decision(tx, pin, existing, conflict_user_id, decision)
    })
}
