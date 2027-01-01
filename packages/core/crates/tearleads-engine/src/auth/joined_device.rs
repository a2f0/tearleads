//! How a device that joined an account, by pairing or by recovery, is stored.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, get_user_device_enrollment,
    save_user_device_enrollment,
};
use tearleads_client::repos::identity_pins::{
    UserDeviceChainCheckpoint, advance_user_device_chain_checkpoint,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};

use super::device_enrollment::self_pin_root_identity;
use crate::sync::SyncError;

/// A device that has just joined an account, as this install stores it.
pub(super) struct JoinedDevice<'a> {
    pub(super) root_signing_public_key: &'a [u8],
    pub(super) root_recovery_public_key: &'a [u8],
    pub(super) checkpoint: &'a UserDeviceChainCheckpoint,
    pub(super) row: &'a UserDeviceEnrollment,
}

impl JoinedDevice<'_> {
    /// Pins the root, moves the device chain checkpoint and saves the row, all in
    /// the savepoint `name`. `before_row` runs just before the row is saved.
    pub(super) fn persist<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        name: &str,
        before_row: impl FnOnce(&mut S) -> Result<(), RepoError>,
    ) -> Result<UserDeviceEnrollment, SyncError> {
        let mut pin_refusal: Option<SyncError> = None;
        let saved = run_in_savepoint(storage, name, |tx| {
            if let Err(err) = self_pin_root_identity(
                tx,
                &self.row.identity_trust_domain,
                &self.row.user_id,
                self.root_signing_public_key,
                self.root_recovery_public_key,
                &self.row.updated_at,
            ) {
                pin_refusal = Some(err);
                return Err(RepoError::Conflict(format!("{name} pin failed")));
            }
            let _ = advance_user_device_chain_checkpoint(tx, self.checkpoint)?;
            before_row(tx)?;
            save_user_device_enrollment(tx, self.row, true)
        });
        match pin_refusal {
            Some(err) => Err(err),
            None => Ok(saved?),
        }
    }

    /// Marks another device that this install stored for the account as removed.
    /// The caller has made sure that it is not listed any more.
    pub(super) fn retire_previous<S: StoragePort + ?Sized>(
        &self,
        tx: &mut S,
    ) -> Result<(), RepoError> {
        if let Some(mut prev) =
            get_user_device_enrollment(tx, &self.row.identity_trust_domain, &self.row.user_id)?
            && prev.device_id != self.row.device_id
            && prev.status != DeviceEnrollmentStatus::Removed
        {
            prev.mark_removed(&self.row.updated_at);
            let _ = save_user_device_enrollment(tx, &prev, false)?;
        }
        Ok(())
    }
}
