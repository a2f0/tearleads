//! The key that an install signs in with. The page offers its root key whenever it holds it. What
//! is stored here decides whether that key may be used.

use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, get_user_device_enrollment,
};
use tearleads_client::repos::identity_pins::get_bound_user_id_for_signing_key;
use tearleads_core::hash::sha256_bytes;
use tearleads_engine::auth::device_enrollment::{RootKeyMaterial, decode_enrollment_keys};
use tearleads_engine::auth::device_keys::UserDeviceDescriptor;
use tearleads_engine::sync::{OwnDeviceFault, SyncError, hex_lower};
use zeroize::Zeroizing;

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};

/// What the page knows and offers. An account that it does not name is looked up by the root key.
pub(crate) struct SignInOffer {
    pub(crate) user_id: Option<String>,
    pub(crate) root_keys: Option<RootKeyMaterial>,
    /// Names the root key to an install that does not hold it.
    pub(crate) root_fingerprint: Option<String>,
    /// A person asked to use this install with the account.
    pub(crate) add_device: bool,
    /// The root key only opens a session. Nobody keeps this install.
    pub(crate) sign_in_only: bool,
    /// What the list of devices says of this install once it is added.
    pub(crate) descriptor: Option<UserDeviceDescriptor>,
}

pub(crate) struct SignInKey {
    pub(crate) public: Vec<u8>,
    pub(crate) secret: Zeroizing<Vec<u8>>,
    pub(crate) user_id: Option<String>,
    /// `None` for the root key.
    pub(crate) device_id: Option<String>,
}

impl SignInKey {
    pub(crate) fn of_device(row: &UserDeviceEnrollment) -> Result<Self, SyncError> {
        let keys = decode_enrollment_keys(row)
            .map_err(|err| SyncError::from(OwnDeviceFault::Unreadable(err.to_string())))?;
        Ok(Self {
            public: keys.signing_public_key,
            secret: keys.signing_secret_key,
            user_id: Some(row.user_id.clone()),
            device_id: Some(keys.device_id),
        })
    }
}

impl SignInOffer {
    pub(crate) fn root_key(&self, user_id: Option<String>) -> Result<SignInKey, SyncError> {
        let keys = self.root_keys.as_ref();
        let keys = keys.ok_or(OwnDeviceFault::NotEnrolled)?;
        Ok(SignInKey {
            public: keys.signing_public_key.clone(),
            secret: keys.signing_secret_key.clone(),
            user_id,
            device_id: None,
        })
    }

    fn account<H: EngineHostCallbacks>(
        &self,
        storage: &mut HostStoragePort<'_, H>,
        api_origin: &str,
    ) -> Result<Option<String>, SyncError> {
        if self.user_id.is_some() {
            return Ok(self.user_id.clone());
        }
        let held = self.root_keys.as_ref();
        let held = held.map(|keys| hex_lower(&sha256_bytes(&keys.signing_public_key)));
        match held.as_ref().or(self.root_fingerprint.as_ref()) {
            Some(root) => Ok(get_bound_user_id_for_signing_key(
                storage, api_origin, root,
            )?),
            None => Ok(None),
        }
    }

    /// Picks the key to sign in with, or refuses.
    ///
    /// An install that has a device of the account signs in as that device. One whose device
    /// was removed does not sign in at all. Without any device — whether this install remembers
    /// its account or lost both its session and its database — it may be one that was removed as
    /// well, so the root key adds it only if a person asked for that (`add_device`), or if the
    /// caller is opening a session without enrolling this install (`sign_in_only`).
    ///
    /// The root key also finishes an enrollment that got no answer: it takes a session to
    /// confirm its keys or to send them again, and it ends as removed if that device was
    /// removed meanwhile.
    #[inline(never)]
    pub(crate) fn pick<H: EngineHostCallbacks>(
        &self,
        storage: &mut HostStoragePort<'_, H>,
        api_origin: &str,
    ) -> Result<SignInKey, SyncError> {
        let unreadable =
            |err: SyncError| SyncError::from(OwnDeviceFault::Unreadable(err.to_string()));
        let account = self.account(storage, api_origin)?;
        if account.is_none() && self.root_keys.is_some() {
            return if self.add_device || self.sign_in_only {
                self.root_key(None)
            } else {
                Err(OwnDeviceFault::Unknown.into())
            };
        }
        let user_id = account.as_deref().unwrap_or_default();
        let Some(row) = get_user_device_enrollment(storage, api_origin, user_id)
            .map_err(|err| unreadable(err.into()))?
        else {
            return if self.root_keys.is_some() && !self.add_device && !self.sign_in_only {
                Err(OwnDeviceFault::Unknown.into())
            } else {
                self.root_key(account)
            };
        };
        match row.status {
            DeviceEnrollmentStatus::Enrolled => SignInKey::of_device(&row),
            DeviceEnrollmentStatus::Pending => self.root_key(account),
            DeviceEnrollmentStatus::Removed => Err(OwnDeviceFault::Removed {
                user_id: row.user_id,
            }
            .into()),
        }
    }
}

#[cfg(test)]
#[path = "tests_sign_in_key.rs"]
mod tests;
