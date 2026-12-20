//! The first read of someone whom a verified folder names.
//!
//! The server answers for a person's identity and can make one up, with devices of its
//! own. A folder that is shared with the person names a state of their devices, which
//! whoever shared it has signed. Only a chain that has this state is the person's. So
//! identity and devices are stored together after that comparison, or not at all: an
//! identity once stored is never replaced, and a wrong one would lock the person out.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::identity_pins::{
    TrustedUserIdentityPin, upsert_trusted_user_identity_pin,
};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::device_chain::{
    SyncUserDeviceChainParams, SyncedUserDeviceChain, finalize_device_chain_sync,
    prepare_device_chain_sync,
};
use super::device_chain_step::DeviceChainPager;
use super::remote_reset::run_sync_savepoint;
use super::{SyncError, hex_lower};

/// An identity as the server gave it, with its devices as far as they are read.
pub(super) struct UnstoredIdentity {
    pin: TrustedUserIdentityPin,
    pub(super) root_signing_pk: Vec<u8>,
    root_recovery_pk: Vec<u8>,
    named_states: Vec<String>,
    pub(super) devices: DeviceChainPager,
}

impl UnstoredIdentity {
    pub(super) fn new(
        pin: TrustedUserIdentityPin,
        (root_signing_pk, root_recovery_pk): (Vec<u8>, Vec<u8>),
        named_states: Vec<String>,
    ) -> Self {
        Self {
            devices: DeviceChainPager::new(&pin.user_id, 0),
            pin,
            root_signing_pk,
            root_recovery_pk,
            named_states,
        }
    }

    pub(super) fn user_id(&self) -> &str {
        &self.pin.user_id
    }

    /// Stores the identity and its devices if they have every state that the folders
    /// name.
    ///
    /// # Errors
    /// Returns [`SyncError`] if the devices are not valid or not the named ones. Nothing
    /// is stored then.
    pub(super) fn store<S: StoragePort + ?Sized>(
        self,
        storage: &mut S,
        now_iso: &str,
    ) -> Result<SyncedUserDeviceChain, SyncError> {
        let api_origin = &self.pin.identity_trust_domain;
        let user_id = &self.pin.user_id;
        run_sync_savepoint(storage, "store_named_identity", |tx| {
            let _ = upsert_trusted_user_identity_pin(tx, &self.pin)?;
            let prep = prepare_device_chain_sync(
                tx,
                api_origin,
                user_id,
                &self.root_signing_pk,
                &self.root_recovery_pk,
                None,
            )?;
            let params = SyncUserDeviceChainParams {
                user_id,
                root_signing_public_key: &self.root_signing_pk,
                root_recovery_public_key: &self.root_recovery_pk,
                starting_chain: None,
                now_iso,
            };
            let synced =
                finalize_device_chain_sync(tx, api_origin, params, prep, self.devices.fetched)?;
            let states = &synced.advance.state_hashes;
            let is_theirs = |named: &String| states.iter().any(|state| hex_lower(state) == *named);
            if self.named_states.is_empty() || !self.named_states.iter().all(is_theirs) {
                return Err(SyncError::Keying(KeyingRefusal::verification(
                    KeyingVerificationCode::HashMismatch,
                    format!(
                        "the identity served for user {user_id} does not have the devices that a \
                         folder is shared with, so it was not stored"
                    ),
                )));
            }
            Ok(synced)
        })
    }
}

/// The state of `user_id`'s devices that the folder of `projection` names. A verified
/// folder names one for everybody it is shared with directly.
pub(super) fn named_devices<'p>(projection: &'p Value, user_id: &str) -> Option<&'p str> {
    let folder = projection.get("path")?.as_array()?.last()?;
    let heads = folder
        .pointer("/state/referencedUserDeviceHeads")?
        .as_array()?;
    let is_theirs = |head: &&Value| head.get("userId").and_then(Value::as_str) == Some(user_id);
    let head = heads.iter().find(is_theirs)?;
    head.get("userDeviceStateHash")?.as_str()
}
