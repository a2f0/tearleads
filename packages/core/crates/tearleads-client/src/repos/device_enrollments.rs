//! Repositories for `user_device_enrollments` and `pending_personal_org_rotations`.

#[path = "device_enrollment_precommit.rs"]
mod precommit;

pub use precommit::{
    restore_pending_personal_org_rotation, restore_precommitted_user_device_enrollment,
};

use zeroize::Zeroize as _;

use crate::ports::{SqlValue, StoragePort};

use super::{RepoError, exec_sql, req_i64, req_text, run_in_savepoint};

/// Enrollment lifecycle state stored in `user_device_enrollments.status`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum DeviceEnrollmentStatus {
    /// Local device keys created, awaiting chain commit confirmation.
    Pending,
    /// Enrolled in the user's verified device chain.
    Enrolled,
    /// Permanently removed from the device chain (key material scrubbed).
    Removed,
}

impl DeviceEnrollmentStatus {
    /// Canonical SQL string representation.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Enrolled => "enrolled",
            Self::Removed => "removed",
        }
    }

    /// Parses canonical SQL status string.
    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "pending" => Some(Self::Pending),
            "enrolled" => Some(Self::Enrolled),
            "removed" => Some(Self::Removed),
            _ => None,
        }
    }
}

/// Persisted device enrollment record in `user_device_enrollments`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UserDeviceEnrollment {
    /// Canonical API authority URL.
    pub identity_trust_domain: String,
    /// Owning user id.
    pub user_id: String,
    /// Lifecycle status (`pending` | `enrolled` | `removed`).
    pub status: DeviceEnrollmentStatus,
    /// Device identifier.
    pub device_id: String,
    /// Base64 device signing public key (empty once `Removed`).
    pub signing_public_key: String,
    /// Base64 device signing private key (empty once `Removed`).
    pub signing_private_key: String,
    /// Base64 device encapsulation public key (empty once `Removed`).
    pub encapsulation_public_key: String,
    /// Base64 device encapsulation secret key (empty once `Removed`).
    pub encapsulation_secret_key: String,
    /// JSON array of base64 device key-epoch secrets (`"[]"` once `Removed`).
    pub key_epoch_secrets: String,
    /// Verified device-chain version (`0` only permitted while `Pending`).
    pub chain_version: i64,
    /// Verified device-chain state hash (empty only while `Pending` at version `0`).
    pub chain_state_hash: String,
    /// ISO-8601 timestamp when last updated.
    pub updated_at: String,
}

impl UserDeviceEnrollment {
    /// Overwrites the secret keys in memory.
    pub fn wipe_secrets(&mut self) {
        self.signing_private_key.zeroize();
        self.encapsulation_secret_key.zeroize();
        self.key_epoch_secrets.zeroize();
    }

    /// Says that the device was removed, and wipes its secret keys. The repository
    /// stores such a row without any key.
    pub fn mark_removed(&mut self, updated_at: &str) {
        self.wipe_secrets();
        self.status = DeviceEnrollmentStatus::Removed;
        updated_at.clone_into(&mut self.updated_at);
    }
}

/// Reads the `user_device_enrollments` row for `(identity_trust_domain, user_id)`,
/// or the most recent enrollment on `identity_trust_domain` (preferring `enrolled`)
/// when `user_id` is empty.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`] if status is
/// unknown or an `enrolled` row has `chain_version <= 0`.
pub fn get_user_device_enrollment<S: StoragePort + ?Sized>(
    storage: &mut S,
    identity_trust_domain: &str,
    user_id: &str,
) -> Result<Option<UserDeviceEnrollment>, RepoError> {
    let res = if user_id.is_empty() {
        exec_sql(
            storage,
            r#"SELECT identity_trust_domain, user_id, status, device_id,
                      signing_public_key, signing_private_key,
                      encapsulation_public_key, encapsulation_secret_key,
                      key_epoch_secrets, chain_version, chain_state_hash, updated_at
               FROM "user_device_enrollments"
               WHERE identity_trust_domain = ?1
               ORDER BY CASE status WHEN 'enrolled' THEN 0 ELSE 1 END ASC, updated_at DESC
               LIMIT 1"#,
            vec![SqlValue::Text(identity_trust_domain.to_owned())],
        )?
    } else {
        exec_sql(
            storage,
            r#"SELECT identity_trust_domain, user_id, status, device_id,
                      signing_public_key, signing_private_key,
                      encapsulation_public_key, encapsulation_secret_key,
                      key_epoch_secrets, chain_version, chain_state_hash, updated_at
               FROM "user_device_enrollments"
               WHERE identity_trust_domain = ?1 AND user_id = ?2"#,
            vec![
                SqlValue::Text(identity_trust_domain.to_owned()),
                SqlValue::Text(user_id.to_owned()),
            ],
        )?
    };
    let Some(row) = res.rows.first() else {
        return Ok(None);
    };
    let table = "user_device_enrollments";
    let raw_status = req_text(row, table, "status")?;
    let status =
        DeviceEnrollmentStatus::parse(&raw_status).ok_or_else(|| RepoError::CorruptRow {
            table,
            column: "status",
            detail: format!("unknown device enrollment status {raw_status}"),
        })?;
    let chain_version = req_i64(row, table, "chain_version")?;
    if status == DeviceEnrollmentStatus::Enrolled && chain_version <= 0 {
        return Err(RepoError::CorruptRow {
            table,
            column: "chain_version",
            detail: format!("enrolled device has invalid chain_version {chain_version}"),
        });
    }
    let mut r = super::RowReader::new(row, table);
    let rec = UserDeviceEnrollment {
        identity_trust_domain: r.req_text("identity_trust_domain"),
        user_id: r.req_text("user_id"),
        status,
        device_id: r.req_text("device_id"),
        signing_public_key: r.req_text("signing_public_key"),
        signing_private_key: r.req_text("signing_private_key"),
        encapsulation_public_key: r.req_text("encapsulation_public_key"),
        encapsulation_secret_key: r.req_text("encapsulation_secret_key"),
        key_epoch_secrets: r.req_text("key_epoch_secrets"),
        chain_version,
        chain_state_hash: r.req_text("chain_state_hash"),
        updated_at: r.req_text("updated_at"),
    };
    r.finish(rec).map(Some)
}

fn check_monotonic_chain(
    scope: &str,
    existing: &UserDeviceEnrollment,
    next: &UserDeviceEnrollment,
) -> Result<(i64, String), RepoError> {
    if existing.chain_version > next.chain_version {
        return Err(RepoError::RollbackDetected {
            scope: scope.to_owned(),
            stored_version: existing.chain_version,
            candidate_version: next.chain_version,
        });
    }
    if existing.chain_version == next.chain_version
        && existing.chain_version != 0
        && existing.chain_state_hash != next.chain_state_hash
    {
        return Err(RepoError::EquivocationDetected {
            scope: scope.to_owned(),
            detail: format!(
                "conflicting chain_state_hash at version {}",
                next.chain_version
            ),
        });
    }
    Ok((next.chain_version, next.chain_state_hash.clone()))
}

fn validate_enrollment_transition(
    stored: Option<&UserDeviceEnrollment>,
    next: &UserDeviceEnrollment,
    allow_recovery_replacement: bool,
) -> Result<(i64, String), RepoError> {
    if next.chain_version < 0 {
        return Err(RepoError::invalid_input(
            "device enrollment chain_version must be non-negative",
        ));
    }
    if next.status == DeviceEnrollmentStatus::Enrolled && next.chain_version <= 0 {
        return Err(RepoError::invalid_input(
            "enrolled device enrollment requires positive chain_version",
        ));
    }
    let scope = format!(
        "user_device_enrollments:{}:{}",
        next.identity_trust_domain, next.user_id
    );
    match (stored, next.status) {
        (None, DeviceEnrollmentStatus::Pending | DeviceEnrollmentStatus::Enrolled) => {
            Ok((next.chain_version, next.chain_state_hash.clone()))
        }
        (None, DeviceEnrollmentStatus::Removed) => Err(RepoError::Conflict(format!(
            "cannot insert removed enrollment without prior state for {scope}"
        ))),
        (Some(existing), next_status) if existing.status == DeviceEnrollmentStatus::Removed => {
            // A pending row without a state stands for a first enrollment.
            let valid_recovery = allow_recovery_replacement
                && next.device_id != existing.device_id
                && ((next_status == DeviceEnrollmentStatus::Enrolled
                    && next.chain_version > existing.chain_version)
                    || (next_status == DeviceEnrollmentStatus::Pending
                        && next.chain_version >= existing.chain_version.max(1)));
            if valid_recovery {
                Ok((next.chain_version, next.chain_state_hash.clone()))
            } else {
                Err(RepoError::Conflict(format!(
                    "cannot replace removed device enrollment for {scope}"
                )))
            }
        }
        (Some(existing), _) if existing.device_id != next.device_id => Err(RepoError::Conflict(
            format!("cannot replace active device enrollment with different device_id for {scope}"),
        )),
        (Some(existing), DeviceEnrollmentStatus::Removed) => {
            Ok((existing.chain_version, existing.chain_state_hash.clone()))
        }
        (Some(existing), DeviceEnrollmentStatus::Pending)
            if existing.status == DeviceEnrollmentStatus::Enrolled =>
        {
            Err(RepoError::Conflict(format!(
                "cannot downgrade enrolled device for {scope}"
            )))
        }
        (Some(existing), DeviceEnrollmentStatus::Pending | DeviceEnrollmentStatus::Enrolled) => {
            check_monotonic_chain(&scope, existing, next)
        }
    }
}

fn scrubbed_removed_row(
    next: &UserDeviceEnrollment,
    chain_version: i64,
    chain_state_hash: String,
) -> UserDeviceEnrollment {
    UserDeviceEnrollment {
        identity_trust_domain: next.identity_trust_domain.clone(),
        user_id: next.user_id.clone(),
        status: DeviceEnrollmentStatus::Removed,
        device_id: next.device_id.clone(),
        signing_public_key: String::new(),
        signing_private_key: String::new(),
        encapsulation_public_key: String::new(),
        encapsulation_secret_key: String::new(),
        key_epoch_secrets: "[]".to_owned(),
        chain_version,
        chain_state_hash,
        updated_at: next.updated_at.clone(),
    }
}

fn write_enrollment_row<S: StoragePort + ?Sized>(
    tx: &mut S,
    persisted: &UserDeviceEnrollment,
) -> Result<(), RepoError> {
    let _ = exec_sql(
        tx,
        r#"INSERT INTO "user_device_enrollments"
             (identity_trust_domain, user_id, status, device_id,
              signing_public_key, signing_private_key,
              encapsulation_public_key, encapsulation_secret_key,
              key_epoch_secrets, chain_version, chain_state_hash, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
           ON CONFLICT (identity_trust_domain, user_id) DO UPDATE SET
             status = excluded.status,
             device_id = excluded.device_id,
             signing_public_key = excluded.signing_public_key,
             signing_private_key = excluded.signing_private_key,
             encapsulation_public_key = excluded.encapsulation_public_key,
             encapsulation_secret_key = excluded.encapsulation_secret_key,
             key_epoch_secrets = excluded.key_epoch_secrets,
             chain_version = excluded.chain_version,
             chain_state_hash = excluded.chain_state_hash,
             updated_at = excluded.updated_at"#,
        vec![
            SqlValue::Text(persisted.identity_trust_domain.clone()),
            SqlValue::Text(persisted.user_id.clone()),
            SqlValue::Text(persisted.status.as_str().to_owned()),
            SqlValue::Text(persisted.device_id.clone()),
            SqlValue::Text(persisted.signing_public_key.clone()),
            SqlValue::Text(persisted.signing_private_key.clone()),
            SqlValue::Text(persisted.encapsulation_public_key.clone()),
            SqlValue::Text(persisted.encapsulation_secret_key.clone()),
            SqlValue::Text(persisted.key_epoch_secrets.clone()),
            SqlValue::Integer(persisted.chain_version),
            SqlValue::Text(persisted.chain_state_hash.clone()),
            SqlValue::Text(persisted.updated_at.clone()),
        ],
    )?;
    Ok(())
}

/// Saves or transitions a `user_device_enrollments` row inside a `SAVEPOINT`,
/// enforcing the monotonic device-chain and removal-scrubbing invariants.
///
/// When `next.status == DeviceEnrollmentStatus::Removed`, all four key columns
/// are scrubbed to `""` and `key_epoch_secrets` to `"[]"`, while preserving
/// the stored `chain_version` and `chain_state_hash`.
///
/// # Errors
/// Returns [`RepoError::Conflict`], [`RepoError::RollbackDetected`],
/// [`RepoError::EquivocationDetected`], [`RepoError::InvalidInput`], or
/// [`RepoError::Storage`].
pub fn save_user_device_enrollment<S: StoragePort + ?Sized>(
    storage: &mut S,
    next: &UserDeviceEnrollment,
    allow_recovery_replacement: bool,
) -> Result<UserDeviceEnrollment, RepoError> {
    if next.identity_trust_domain.is_empty() || next.user_id.is_empty() || next.device_id.is_empty()
    {
        return Err(RepoError::invalid_input(
            "device enrollment requires non-empty trust domain, user_id, and device_id",
        ));
    }
    run_in_savepoint(storage, "save_device_enrollment", |tx| {
        let existing = get_user_device_enrollment(tx, &next.identity_trust_domain, &next.user_id)?;
        let (final_version, final_hash) =
            validate_enrollment_transition(existing.as_ref(), next, allow_recovery_replacement)?;
        let persisted = if next.status == DeviceEnrollmentStatus::Removed {
            scrubbed_removed_row(next, final_version, final_hash)
        } else {
            UserDeviceEnrollment {
                chain_version: final_version,
                chain_state_hash: final_hash,
                ..next.clone()
            }
        };
        write_enrollment_row(tx, &persisted)?;
        Ok(persisted)
    })
}

/// Records or advances a pending personal-organization key-epoch rotation in
/// `pending_personal_org_rotations`, keeping `MAX(stored, target_key_epoch)`.
///
/// # Errors
/// Returns [`RepoError::InvalidInput`] if `target_key_epoch <= 0` or
/// [`RepoError::Storage`].
pub fn mark_pending_personal_org_rotation<S: StoragePort + ?Sized>(
    storage: &mut S,
    identity_trust_domain: &str,
    user_id: &str,
    target_key_epoch: i64,
    updated_at: &str,
) -> Result<(), RepoError> {
    if identity_trust_domain.is_empty() || user_id.is_empty() || target_key_epoch <= 0 {
        return Err(RepoError::InvalidInput(
            "pending personal org rotation requires trust domain, user_id, and positive target_key_epoch"
                .to_owned(),
        ));
    }
    let _ = exec_sql(
        storage,
        r#"INSERT INTO "pending_personal_org_rotations"
             (identity_trust_domain, user_id, target_key_epoch, updated_at)
           VALUES (?1, ?2, ?3, ?4)
           ON CONFLICT (identity_trust_domain, user_id) DO UPDATE SET
             target_key_epoch = MAX(
               pending_personal_org_rotations.target_key_epoch,
               excluded.target_key_epoch
             ),
             updated_at = excluded.updated_at"#,
        vec![
            SqlValue::Text(identity_trust_domain.to_owned()),
            SqlValue::Text(user_id.to_owned()),
            SqlValue::Integer(target_key_epoch),
            SqlValue::Text(updated_at.to_owned()),
        ],
    )?;
    Ok(())
}

/// The marker of a key rotation that still has to reach the personal organization.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingPersonalOrgRotation {
    /// Highest user key epoch that was asked for.
    pub target_key_epoch: i64,
    /// When it was last asked for.
    pub updated_at: String,
}

/// Reads the highest pending personal-org rotation `target_key_epoch`, if any.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_pending_personal_org_rotation<S: StoragePort + ?Sized>(
    storage: &mut S,
    identity_trust_domain: &str,
    user_id: &str,
) -> Result<Option<i64>, RepoError> {
    let marker = read_pending_personal_org_rotation(storage, identity_trust_domain, user_id)?;
    Ok(marker.map(|marker| marker.target_key_epoch))
}

/// Reads the marker of a pending personal-org rotation, if any.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn read_pending_personal_org_rotation<S: StoragePort + ?Sized>(
    storage: &mut S,
    identity_trust_domain: &str,
    user_id: &str,
) -> Result<Option<PendingPersonalOrgRotation>, RepoError> {
    let table = "pending_personal_org_rotations";
    let res = exec_sql(
        storage,
        r#"SELECT target_key_epoch, updated_at
           FROM "pending_personal_org_rotations"
           WHERE identity_trust_domain = ?1 AND user_id = ?2"#,
        vec![
            SqlValue::Text(identity_trust_domain.to_owned()),
            SqlValue::Text(user_id.to_owned()),
        ],
    )?;
    let Some(row) = res.rows.first() else {
        return Ok(None);
    };
    Ok(Some(PendingPersonalOrgRotation {
        target_key_epoch: req_i64(row, table, "target_key_epoch")?,
        updated_at: req_text(row, table, "updated_at")?,
    }))
}

/// Clears a pending personal-org rotation only when `target_key_epoch <= rotated_key_epoch`,
/// preserving any newer higher epoch queued concurrently.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn clear_pending_personal_org_rotation<S: StoragePort + ?Sized>(
    storage: &mut S,
    identity_trust_domain: &str,
    user_id: &str,
    rotated_key_epoch: i64,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"DELETE FROM "pending_personal_org_rotations"
           WHERE identity_trust_domain = ?1
             AND user_id = ?2
             AND target_key_epoch <= ?3"#,
        vec![
            SqlValue::Text(identity_trust_domain.to_owned()),
            SqlValue::Text(user_id.to_owned()),
            SqlValue::Integer(rotated_key_epoch),
        ],
    )?;
    Ok(res.rows_affected > 0)
}
