//! The key that an install signs in with. The page offers its root key whenever it holds it. What
//! is stored here decides whether that key may be used.

use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_user_device_enrollment,
};
use tearleads_client::repos::identity_pins::get_bound_user_id_for_signing_key;
use tearleads_core::hash::sha256_bytes;
use tearleads_engine::auth::device_enrollment::decode_enrollment_keys;
use tearleads_engine::sync::{OwnDeviceFault, SyncError, hex_lower};
use zeroize::Zeroizing;

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};

/// What the page knows and offers. An account that it does not name is looked up by the root key.
pub(crate) struct SignInOffer {
    pub(crate) user_id: Option<String>,
    /// The public and the secret root key.
    pub(crate) root_key: Option<(Vec<u8>, Zeroizing<Vec<u8>>)>,
    /// Names the root key to an install that does not hold it.
    pub(crate) root_fingerprint: Option<String>,
    /// A person asked to use this install with the account.
    pub(crate) add_device: bool,
}

pub(crate) struct SignInKey {
    pub(crate) public: Vec<u8>,
    pub(crate) secret: Zeroizing<Vec<u8>>,
    pub(crate) user_id: Option<String>,
    /// `None` for the root key.
    pub(crate) device_id: Option<String>,
}

impl SignInOffer {
    pub(crate) fn root_key(&self, user_id: Option<String>) -> Result<SignInKey, SyncError> {
        let (public, secret) = self.root_key.clone().ok_or(OwnDeviceFault::NotEnrolled)?;
        Ok(SignInKey {
            public,
            secret,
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
        let held = self.root_key.as_ref();
        let held = held.map(|(public, _)| hex_lower(&sha256_bytes(public)));
        match held.as_ref().or(self.root_fingerprint.as_ref()) {
            Some(root) => Ok(get_bound_user_id_for_signing_key(
                storage, api_origin, root,
            )?),
            None => Ok(None),
        }
    }

    /// Picks the root key for a challenge sign-in, while still refusing a removed or unreadable
    /// device enrollment for the account.
    #[inline(never)]
    pub(crate) fn pick_for_challenge<H: EngineHostCallbacks>(
        &self,
        storage: &mut HostStoragePort<'_, H>,
        api_origin: &str,
    ) -> Result<SignInKey, SyncError> {
        let unreadable =
            |err: SyncError| SyncError::from(OwnDeviceFault::Unreadable(err.to_string()));
        if let Some(user_id) = self.account(storage, api_origin)?
            && let Some(row) = get_user_device_enrollment(storage, api_origin, &user_id)
                .map_err(|err| unreadable(err.into()))?
        {
            match row.status {
                DeviceEnrollmentStatus::Removed => {
                    return Err(OwnDeviceFault::Removed {
                        user_id: row.user_id,
                    }
                    .into());
                }
                DeviceEnrollmentStatus::Enrolled => {
                    let _ = decode_enrollment_keys(&row).map_err(unreadable)?;
                }
                DeviceEnrollmentStatus::Pending => {}
            }
        }
        self.root_key(self.user_id.clone())
    }

    /// Picks the key to sign in with, or refuses.
    ///
    /// An install that has a device of the account signs in as that device. One whose device
    /// was removed does not sign in at all. Without any device, it may be one that was removed
    /// as well, so the root key adds it only if a person asked for that.
    ///
    /// The root key also finishes an enrollment that got no answer: it takes a session to
    /// confirm its keys or to send them again, and it ends as removed if that device was
    /// removed meanwhile. And it opens an account that is not known here: that one is being
    /// created, its recovery phrase was entered, or this install lost both its session and its
    /// database. The last cannot be told from a new install, so nobody is asked.
    #[inline(never)]
    pub(crate) fn pick<H: EngineHostCallbacks>(
        &self,
        storage: &mut HostStoragePort<'_, H>,
        api_origin: &str,
    ) -> Result<SignInKey, SyncError> {
        let unreadable =
            |err: SyncError| SyncError::from(OwnDeviceFault::Unreadable(err.to_string()));
        let account = self.account(storage, api_origin)?;
        if account.is_none() && self.root_key.is_some() {
            return self.root_key(None);
        }
        let user_id = account.as_deref().unwrap_or_default();
        let Some(row) = get_user_device_enrollment(storage, api_origin, user_id)
            .map_err(|err| unreadable(err.into()))?
        else {
            return if self.root_key.is_some() && !self.add_device {
                Err(OwnDeviceFault::Unknown.into())
            } else {
                self.root_key(account)
            };
        };
        match row.status {
            DeviceEnrollmentStatus::Enrolled => {
                let keys = decode_enrollment_keys(&row).map_err(unreadable)?;
                Ok(SignInKey {
                    public: keys.signing_public_key,
                    secret: keys.signing_secret_key,
                    user_id: Some(row.user_id),
                    device_id: Some(keys.device_id),
                })
            }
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
