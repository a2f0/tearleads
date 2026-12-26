//! Immutable user identity pins (`trusted_user_identity_pins`) and verified
//! user device-chain checkpoints (`user_device_chain_checkpoints`).

use crate::ports::{SqlRow, SqlValue, StoragePort};
use tearleads_core::canonical::StringSet;

use super::org_identity_pins::{clear_org_observed_pins_superseded_by, pin_keys_match};
use super::{RepoError, exec_sql, req_text, run_in_savepoint};

pub use super::org_identity_pins::{
    VerifiedUserIdentity, get_bound_user_id_for_org_signing_key, get_effective_user_identity_pin,
    get_org_observed_identity_pin, list_verified_user_identities, upsert_org_observed_identity_pin,
};

/// Monotonic provenance lattice for `trusted_user_identity_pins`
/// (`Observed < Link < SelfPin`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum IdentityPinProvenance {
    /// First server observation for a user named by signed state.
    Observed = 1,
    /// Independently exchanged identity link.
    Link = 2,
    /// User's own local identity keys.
    SelfPin = 3,
}

impl IdentityPinProvenance {
    /// Canonical SQL string representation.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Observed => "observed",
            Self::Link => "link",
            Self::SelfPin => "self",
        }
    }

    /// Parses canonical SQL provenance value.
    #[must_use]
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "observed" => Some(Self::Observed),
            "link" => Some(Self::Link),
            "self" => Some(Self::SelfPin),
            _ => None,
        }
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

/// Reads a `trusted_user_identity_pins` row by `(identity_trust_domain, user_id)`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_trusted_user_identity_pin<S: StoragePort + ?Sized>(
    storage: &mut S,
    identity_trust_domain: &str,
    user_id: &str,
) -> Result<Option<TrustedUserIdentityPin>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT identity_trust_domain, user_id, format_version, signing_suite, signing_public_key, signing_key_fingerprint, encapsulation_suite, encapsulation_public_key, encapsulation_key_fingerprint, first_seen_at, provenance FROM "trusted_user_identity_pins" WHERE identity_trust_domain = ?1 AND user_id = ?2"#,
        vec![
            SqlValue::Text(identity_trust_domain.to_owned()),
            SqlValue::Text(user_id.to_owned()),
        ],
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
    let (table, column) = ("trusted_user_identity_pins", "provenance");
    let raw = req_text(row, table, column)?;
    IdentityPinProvenance::parse(&raw).ok_or_else(|| RepoError::CorruptRow {
        table,
        column,
        detail: format!("unknown provenance {raw}"),
    })
}

/// Lists the users whose identity this install did not just take from the server.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_verified_user_ids<S: StoragePort + ?Sized>(
    storage: &mut S,
    identity_trust_domain: &str,
) -> Result<StringSet, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT user_id FROM "trusted_user_identity_pins"
           WHERE identity_trust_domain = ?1 AND provenance IN ('link', 'self')"#,
        vec![SqlValue::Text(identity_trust_domain.to_owned())],
    )?;
    res.rows
        .iter()
        .map(|row| req_text(row, "trusted_user_identity_pins", "user_id"))
        .collect()
}

/// Reads the pinned `user_id` bound to `(identity_trust_domain, signing_key_fingerprint)`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_bound_user_id_for_signing_key<S: StoragePort + ?Sized>(
    storage: &mut S,
    identity_trust_domain: &str,
    signing_key_fingerprint: &str,
) -> Result<Option<String>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT user_id FROM "trusted_user_identity_pins" WHERE identity_trust_domain = ?1 AND signing_key_fingerprint = ?2 ORDER BY first_seen_at ASC, user_id ASC LIMIT 1"#,
        vec![
            SqlValue::Text(identity_trust_domain.to_owned()),
            SqlValue::Text(signing_key_fingerprint.to_owned()),
        ],
    )?;
    res.rows
        .first()
        .map(|row| req_text(row, "trusted_user_identity_pins", "user_id"))
        .transpose()
}

fn upgrade_matching_trusted_pin<S: StoragePort + ?Sized>(
    tx: &mut S,
    existing: TrustedUserIdentityPin,
    pin: &TrustedUserIdentityPin,
) -> Result<TrustedUserIdentityPin, RepoError> {
    let effective = if pin.provenance > existing.provenance {
        let _ = exec_sql(
            tx,
            r#"UPDATE "trusted_user_identity_pins" SET provenance = ?3 WHERE identity_trust_domain = ?1 AND user_id = ?2"#,
            vec![
                SqlValue::Text(pin.identity_trust_domain.clone()),
                SqlValue::Text(pin.user_id.clone()),
                SqlValue::Text(pin.provenance.as_str().to_owned()),
            ],
        )?;
        TrustedUserIdentityPin {
            provenance: pin.provenance,
            ..existing
        }
    } else {
        existing
    };
    if effective.provenance >= IdentityPinProvenance::Link {
        clear_org_observed_pins_superseded_by(
            tx,
            &pin.identity_trust_domain,
            &pin.user_id,
            &pin.signing_key_fingerprint,
        )?;
    }
    Ok(effective)
}

fn ensure_or_evict_signing_key_holders<S: StoragePort + ?Sized>(
    tx: &mut S,
    pin: &TrustedUserIdentityPin,
) -> Result<(), RepoError> {
    let holders = exec_sql(
        tx,
        r#"SELECT user_id, provenance FROM "trusted_user_identity_pins" WHERE identity_trust_domain = ?1 AND signing_key_fingerprint = ?2 AND user_id != ?3 ORDER BY first_seen_at ASC, user_id ASC"#,
        vec![
            SqlValue::Text(pin.identity_trust_domain.clone()),
            SqlValue::Text(pin.signing_key_fingerprint.clone()),
            SqlValue::Text(pin.user_id.clone()),
        ],
    )?;
    let mut evict_observed = false;
    for row in &holders.rows {
        let bound_user_id = req_text(row, "trusted_user_identity_pins", "user_id")?;
        if req_provenance(row)? == IdentityPinProvenance::Observed
            && pin.provenance >= IdentityPinProvenance::Link
        {
            evict_observed = true;
        } else {
            return Err(RepoError::EquivocationDetected {
                scope: format!(
                    "trusted_identity:{}/{}",
                    pin.identity_trust_domain, pin.user_id
                ),
                detail: format!("signing key fingerprint already bound to user {bound_user_id}"),
            });
        }
    }
    if evict_observed {
        let _ = exec_sql(
            tx,
            r#"DELETE FROM "trusted_user_identity_pins" WHERE identity_trust_domain = ?1 AND signing_key_fingerprint = ?2 AND user_id != ?3 AND provenance = 'observed'"#,
            vec![
                SqlValue::Text(pin.identity_trust_domain.clone()),
                SqlValue::Text(pin.signing_key_fingerprint.clone()),
                SqlValue::Text(pin.user_id.clone()),
            ],
        )?;
    }
    Ok(())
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
    if pin.format_version != 1 {
        return Err(RepoError::InvalidInput(format!(
            "trusted identity pin format_version must be 1, got {}",
            pin.format_version
        )));
    }
    run_in_savepoint(storage, "upsert_identity_pin", |tx| {
        let mut replaced_observed = false;
        if let Some(existing) =
            get_trusted_user_identity_pin(tx, &pin.identity_trust_domain, &pin.user_id)?
        {
            if pin_keys_match(&existing, pin) {
                return upgrade_matching_trusted_pin(tx, existing, pin);
            }
            if existing.provenance == IdentityPinProvenance::Observed
                && pin.provenance >= IdentityPinProvenance::Link
            {
                replaced_observed = true;
            } else {
                return Err(RepoError::EquivocationDetected {
                    scope: format!(
                        "trusted_identity:{}/{}",
                        pin.identity_trust_domain, pin.user_id
                    ),
                    detail: "identity pin keys or fingerprints conflict with stored pin".to_owned(),
                });
            }
        }
        ensure_or_evict_signing_key_holders(tx, pin)?;
        if replaced_observed {
            let _ = exec_sql(
                tx,
                r#"DELETE FROM "trusted_user_identity_pins" WHERE identity_trust_domain = ?1 AND user_id = ?2"#,
                vec![
                    SqlValue::Text(pin.identity_trust_domain.clone()),
                    SqlValue::Text(pin.user_id.clone()),
                ],
            )?;
        }
        let _ = exec_sql(
            tx,
            r#"INSERT INTO "trusted_user_identity_pins" (identity_trust_domain, user_id, format_version, signing_suite, signing_public_key, signing_key_fingerprint, encapsulation_suite, encapsulation_public_key, encapsulation_key_fingerprint, first_seen_at, provenance) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)"#,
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
                SqlValue::Text(pin.provenance.as_str().to_owned()),
            ],
        )?;
        if pin.provenance >= IdentityPinProvenance::Link {
            clear_org_observed_pins_superseded_by(
                tx,
                &pin.identity_trust_domain,
                &pin.user_id,
                &pin.signing_key_fingerprint,
            )?;
        }
        Ok(pin.clone())
    })
}

/// Anti-rollback pin for verified user device chains in
/// `user_device_chain_checkpoints`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UserDeviceChainCheckpoint {
    /// Canonical API trust domain URL.
    pub identity_trust_domain: String,
    /// User id whose device chain was verified.
    pub user_id: String,
    /// Root signing key fingerprint (hex SHA-256).
    pub root_signing_key_fingerprint: String,
    /// Root recovery/encapsulation key fingerprint (hex SHA-256).
    pub root_recovery_key_fingerprint: String,
    /// Highest verified chain version (`>= 1`).
    pub version: i64,
    /// Hex SHA-256 state hash pinned at `version`.
    pub state_hash: String,
    /// ISO-8601 timestamp when written.
    pub updated_at: String,
}

/// Reads one `user_device_chain_checkpoints` row by full root identity key.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_user_device_chain_checkpoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    identity_trust_domain: &str,
    user_id: &str,
    root_signing_key_fingerprint: &str,
    root_recovery_key_fingerprint: &str,
) -> Result<Option<UserDeviceChainCheckpoint>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT identity_trust_domain, user_id, root_signing_key_fingerprint, root_recovery_key_fingerprint, version, state_hash, updated_at FROM "user_device_chain_checkpoints" WHERE identity_trust_domain = ?1 AND user_id = ?2 AND root_signing_key_fingerprint = ?3 AND root_recovery_key_fingerprint = ?4"#,
        vec![
            SqlValue::Text(identity_trust_domain.to_owned()),
            SqlValue::Text(user_id.to_owned()),
            SqlValue::Text(root_signing_key_fingerprint.to_owned()),
            SqlValue::Text(root_recovery_key_fingerprint.to_owned()),
        ],
    )?;
    let Some(row) = res.rows.first() else {
        return Ok(None);
    };
    let mut r = super::RowReader::new(row, "user_device_chain_checkpoints");
    let rec = UserDeviceChainCheckpoint {
        identity_trust_domain: r.req_text("identity_trust_domain"),
        user_id: r.req_text("user_id"),
        root_signing_key_fingerprint: r.req_text("root_signing_key_fingerprint"),
        root_recovery_key_fingerprint: r.req_text("root_recovery_key_fingerprint"),
        version: r.req_i64("version"),
        state_hash: r.req_text("state_hash"),
        updated_at: r.req_text("updated_at"),
    };
    r.finish(rec).map(Some)
}

/// Reads the user and the state hash of every `user_device_chain_checkpoints` row.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_user_device_chain_heads<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<(String, String)>, RepoError> {
    const TABLE: &str = "user_device_chain_checkpoints";
    let sql = r#"SELECT user_id, state_hash FROM "user_device_chain_checkpoints""#;
    let res = exec_sql(storage, sql, Vec::new())?;
    let head = |row| {
        Ok((
            req_text(row, TABLE, "user_id")?,
            req_text(row, TABLE, "state_hash")?,
        ))
    };
    res.rows.iter().map(head).collect()
}

/// What starts the scope of every refusal about somebody's device chain.
const DEVICE_CHAIN_SCOPE: &str = "user_device_chain:";

/// The scope of a refusal about the device chain of `user_id`.
#[must_use]
pub fn device_chain_scope(origin: &str, user_id: &str) -> String {
    format!("{DEVICE_CHAIN_SCOPE}{origin}/{user_id}")
}

/// Whether a refusal with this `scope` is about somebody's device chain.
#[must_use]
pub fn is_device_chain_scope(scope: &str) -> bool {
    scope.starts_with(DEVICE_CHAIN_SCOPE)
}

/// Monotonically advances a `user_device_chain_checkpoints` pin, rejecting
/// rollbacks and same-version equivocation.
///
/// An advance clears `verified_progress`, the chain the TypeScript resolver
/// stores for the checkpoint it replaces: a stored chain must be the chain of
/// the checkpoint beside it, and this writer holds none to store.
///
/// # Errors
/// Returns [`RepoError::RollbackDetected`], [`RepoError::EquivocationDetected`],
/// [`RepoError::InvalidInput`], or [`RepoError::Storage`].
pub fn advance_user_device_chain_checkpoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    candidate: &UserDeviceChainCheckpoint,
) -> Result<UserDeviceChainCheckpoint, RepoError> {
    if candidate.version < 1 {
        return Err(RepoError::invalid_input(
            "user device chain checkpoint version must be >= 1",
        ));
    }
    let scope = device_chain_scope(&candidate.identity_trust_domain, &candidate.user_id);
    run_in_savepoint(storage, "advance_device_chain_cp", |tx| {
        if let Some(existing) = get_user_device_chain_checkpoint(
            tx,
            &candidate.identity_trust_domain,
            &candidate.user_id,
            &candidate.root_signing_key_fingerprint,
            &candidate.root_recovery_key_fingerprint,
        )? {
            if candidate.version < existing.version {
                return Err(RepoError::RollbackDetected {
                    scope,
                    stored_version: existing.version,
                    candidate_version: candidate.version,
                });
            }
            if candidate.version == existing.version {
                if candidate.state_hash != existing.state_hash {
                    return Err(RepoError::EquivocationDetected {
                        scope,
                        detail: format!("version {} state hash mismatch", existing.version),
                    });
                }
                return Ok(existing);
            }
        }
        let _ = exec_sql(
            tx,
            r#"INSERT INTO "user_device_chain_checkpoints" (identity_trust_domain, user_id, root_signing_key_fingerprint, root_recovery_key_fingerprint, version, state_hash, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) ON CONFLICT (identity_trust_domain, user_id, root_signing_key_fingerprint, root_recovery_key_fingerprint) DO UPDATE SET version = excluded.version, state_hash = excluded.state_hash, updated_at = excluded.updated_at, verified_progress = NULL"#,
            vec![
                SqlValue::Text(candidate.identity_trust_domain.clone()),
                SqlValue::Text(candidate.user_id.clone()),
                SqlValue::Text(candidate.root_signing_key_fingerprint.clone()),
                SqlValue::Text(candidate.root_recovery_key_fingerprint.clone()),
                SqlValue::Integer(candidate.version),
                SqlValue::Text(candidate.state_hash.clone()),
                SqlValue::Text(candidate.updated_at.clone()),
            ],
        )?;
        Ok(candidate.clone())
    })
}
