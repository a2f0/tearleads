//! Pre-commit restoration helpers for `user_device_enrollments` and
//! `pending_personal_org_rotations` used by tape-replayed device enrollment and
//! seed-phrase recovery workflows.

use crate::ports::{SqlValue, StoragePort};

use super::{
    DeviceEnrollmentStatus, PendingPersonalOrgRotation, UserDeviceEnrollment,
    get_user_device_enrollment, mark_pending_personal_org_rotation, scrubbed_removed_row,
    write_enrollment_row,
};
use crate::repos::{RepoError, exec_sql, run_in_savepoint};

/// Restores `user_device_enrollments` from a pre-committed `Pending` row for
/// `expected_pending_device_id` back to `prior` (or deletes the row when
/// `prior` is `None`), leaving any `Enrolled`, `Removed`, or unrelated-device
/// row untouched. With `found_removal`, the caller itself has marked that device
/// as `Removed` in the meantime, so such a row is replaced as well.
///
/// # Errors
/// Returns [`RepoError::InvalidInput`] or [`RepoError::Storage`].
pub fn restore_precommitted_user_device_enrollment<S: StoragePort + ?Sized>(
    storage: &mut S,
    identity_trust_domain: &str,
    user_id: &str,
    expected_pending_device_id: &str,
    prior: Option<&UserDeviceEnrollment>,
    found_removal: bool,
) -> Result<bool, RepoError> {
    if identity_trust_domain.is_empty()
        || user_id.is_empty()
        || expected_pending_device_id.is_empty()
    {
        return Err(RepoError::invalid_input(
            "precommitted enrollment restore requires non-empty trust domain, user_id, and device_id",
        ));
    }
    if let Some(prev) = prior {
        if prev.identity_trust_domain != identity_trust_domain
            || prev.user_id != user_id
            || prev.device_id.is_empty()
        {
            return Err(RepoError::invalid_input(
                "prior device enrollment scope does not match target trust domain and user_id",
            ));
        }
        if prev.chain_version < 0 {
            return Err(RepoError::invalid_input(
                "device enrollment chain_version must be non-negative",
            ));
        }
        if prev.status == DeviceEnrollmentStatus::Enrolled && prev.chain_version <= 0 {
            return Err(RepoError::invalid_input(
                "enrolled device enrollment requires positive chain_version",
            ));
        }
    }
    run_in_savepoint(storage, "restore_precommitted_device_enrollment", |tx| {
        let Some(current) = get_user_device_enrollment(tx, identity_trust_domain, user_id)? else {
            return Ok(false);
        };
        let is_own = current.status == DeviceEnrollmentStatus::Pending
            || found_removal && current.status == DeviceEnrollmentStatus::Removed;
        if !is_own || current.device_id != expected_pending_device_id {
            return Ok(false);
        }
        match prior {
            None => {
                let res = exec_sql(
                    tx,
                    r#"DELETE FROM "user_device_enrollments"
                       WHERE identity_trust_domain = ?1
                         AND user_id = ?2
                         AND status = 'pending'
                         AND device_id = ?3"#,
                    vec![
                        SqlValue::Text(identity_trust_domain.to_owned()),
                        SqlValue::Text(user_id.to_owned()),
                        SqlValue::Text(expected_pending_device_id.to_owned()),
                    ],
                )?;
                Ok(res.rows_affected > 0)
            }
            Some(prev) => {
                let restored = if prev.status == DeviceEnrollmentStatus::Removed {
                    scrubbed_removed_row(prev, prev.chain_version, prev.chain_state_hash.clone())
                } else {
                    prev.clone()
                };
                write_enrollment_row(tx, &restored)?;
                Ok(true)
            }
        }
    })
}

/// Restores `pending_personal_org_rotations` for `(identity_trust_domain, user_id)`
/// to `prior` (or removes it when `prior` is `None`).
///
/// # Errors
/// Returns [`RepoError::InvalidInput`] or [`RepoError::Storage`].
pub fn restore_pending_personal_org_rotation<S: StoragePort + ?Sized>(
    storage: &mut S,
    identity_trust_domain: &str,
    user_id: &str,
    prior: Option<&PendingPersonalOrgRotation>,
) -> Result<(), RepoError> {
    if identity_trust_domain.is_empty() || user_id.is_empty() {
        return Err(RepoError::invalid_input(
            "pending personal org rotation restore requires non-empty trust domain and user_id",
        ));
    }
    run_in_savepoint(storage, "restore_pending_personal_org_rotation", |tx| {
        let _ = exec_sql(
            tx,
            r#"DELETE FROM "pending_personal_org_rotations"
               WHERE identity_trust_domain = ?1 AND user_id = ?2"#,
            vec![
                SqlValue::Text(identity_trust_domain.to_owned()),
                SqlValue::Text(user_id.to_owned()),
            ],
        )?;
        if let Some(prev) = prior {
            mark_pending_personal_org_rotation(
                tx,
                identity_trust_domain,
                user_id,
                prev.target_key_epoch,
                &prev.updated_at,
            )?;
        }
        Ok(())
    })
}
