//! Identities of people whom this device does not know yet, as the server gave them.
//!
//! The server answers for a person's identity and can make one up, with devices of its
//! own. An identity once stored is never replaced, and a wrong one would lock the person
//! out. So it stays in memory until something signed speaks for it. Then identity and
//! devices are stored together, or not at all.
//!
//! A folder that is shared with a person names a state of their devices, which whoever
//! shared it has signed. Only devices that have had this state are the person's. That
//! holds for an identity that was stored earlier as well.

use serde_json::Value;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, advance_user_device_chain_checkpoint,
    upsert_trusted_user_identity_pin,
};
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::auth::{ExpectedUserIdentityFingerprints, verify_user_identity_response_unpinned};
use super::device_chain::{
    FetchedDeviceChainPages, PreparedDeviceChainSync, SyncUserDeviceChainParams,
    SyncedUserDeviceChain, verify_device_chain_pages,
};
use super::document_sync_types::WriterKeyIdentity;
use super::executor_chains::{TrustedUserChainHistory, register_synced_chain_signers};
use super::executor_peer_warmup::decode_pin_public_keys;
use super::recipient_checkpoints::Recipient;
use super::remote_reset::run_sync_savepoint;
use super::step_http::{StepPorts, StepRuntimeDeps};
use super::{SyncError, WriterKeyMap, hex_lower};

/// An identity as the server gave it, with its devices if they are read.
pub(super) struct UnstoredIdentity {
    pin: TrustedUserIdentityPin,
    root_signing_pk: Vec<u8>,
    root_recovery_pk: Vec<u8>,
    devices: Option<SyncedUserDeviceChain>,
    /// The keys that it signs with.
    pub(super) signers: WriterKeyMap,
    /// The states that its devices have had.
    pub(super) histories: StringMap<TrustedUserChainHistory>,
}

impl UnstoredIdentity {
    /// The identity in `response`, which the server gave for `user_id`.
    ///
    /// # Errors
    /// Returns [`SyncError`] if it is not an identity of that user.
    pub(super) fn served(
        api_origin: &str,
        user_id: &str,
        response: &Value,
        now_iso: &str,
    ) -> Result<Self, SyncError> {
        let pin = verify_user_identity_response_unpinned(
            api_origin,
            user_id,
            response,
            IdentityPinProvenance::Observed,
            now_iso,
            ExpectedUserIdentityFingerprints::default(),
        )?;
        let (root_signing_pk, root_recovery_pk) = decode_pin_public_keys(&pin)?;
        Ok(Self {
            signers: root_signers(user_id, &root_signing_pk),
            histories: StringMap::new(),
            pin,
            root_signing_pk,
            root_recovery_pk,
            devices: None,
        })
    }

    pub(super) fn user_id(&self) -> &str {
        &self.pin.user_id
    }

    /// Takes the devices in `pages`, if there are any and the identity has signed them.
    ///
    /// # Errors
    /// Returns [`SyncError`] if they are not valid.
    pub(super) fn add_devices(&mut self, pages: FetchedDeviceChainPages) -> Result<(), SyncError> {
        if pages.links.is_empty() {
            return Ok(());
        }
        let prep = PreparedDeviceChainSync {
            root_signing_fp: self.pin.signing_key_fingerprint.clone(),
            root_recovery_fp: self.pin.encapsulation_key_fingerprint.clone(),
            stored_cp: None,
            start_version: 0,
            starting_head_hash: None,
        };
        let params = SyncUserDeviceChainParams {
            user_id: &self.pin.user_id,
            root_signing_public_key: &self.root_signing_pk,
            root_recovery_public_key: &self.root_recovery_pk,
            starting_chain: None,
            now_iso: &self.pin.first_seen_at,
        };
        let api_origin = &self.pin.identity_trust_domain;
        let devices = verify_device_chain_pages(api_origin, params, prep, pages)?;
        register_synced_chain_signers(
            &mut self.histories,
            &mut self.signers,
            &self.root_signing_pk,
            &devices,
        )?;
        self.devices = Some(devices);
        Ok(())
    }

    /// Stores the identity with its devices, and hands them to the executor.
    ///
    /// # Errors
    /// Returns [`SyncError`] if this device has stored another identity meanwhile.
    pub(super) fn store<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<(), SyncError> {
        run_sync_savepoint(deps.storage, "store_identity", |tx| {
            let _ = upsert_trusted_user_identity_pin(tx, &self.pin)?;
            let Some(devices) = &self.devices else {
                return Ok(());
            };
            match advance_user_device_chain_checkpoint(tx, &devices.checkpoint) {
                // The app has read them further meanwhile.
                Ok(_) | Err(RepoError::RollbackDetected { .. }) => Ok(()),
                Err(err) => Err(err.into()),
            }
        })?;
        deps.exec.note_trust_commit();
        if let Some(devices) = &self.devices {
            return deps
                .exec
                .register_synced_user_chain(&self.root_signing_pk, devices);
        }
        for (id, key) in &self.signers {
            deps.exec
                .register_trusted_signer_key(id.clone(), key.clone())?;
        }
        Ok(())
    }
}

/// The names under which the root key of `user_id` signs.
pub(super) fn root_signers(user_id: &str, root_signing_pk: &[u8]) -> WriterKeyMap {
    let fingerprint = hex_lower(&sha256_bytes(root_signing_pk));
    ["root", &format!("signing-key:{fingerprint}")]
        .into_iter()
        .map(|name| {
            let id = WriterKeyIdentity::new(user_id, name, &fingerprint);
            (id, root_signing_pk.to_vec())
        })
        .collect()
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

/// Whether `histories` has the devices of `user_id` and they have had every state that
/// folders name.
pub(super) fn have_had(
    histories: &StringMap<TrustedUserChainHistory>,
    user_id: &str,
    named_states: &[String],
) -> bool {
    !named_states.is_empty()
        && histories.get(user_id).is_some_and(|history| {
            let mut named = named_states.iter();
            named.all(|state| history.has_state_hash(state))
        })
}

/// # Errors
/// Returns [`SyncError::Keying`] if the devices of `user_id` in `histories` have not had
/// every state that folders name, and [`SyncError::RecipientBehind`] if there are none.
pub(super) fn check_named_devices(
    histories: &StringMap<TrustedUserChainHistory>,
    user_id: &str,
    named_states: &[String],
) -> Result<(), SyncError> {
    if have_had(histories, user_id, named_states) {
        return Ok(());
    }
    if !histories.contains_key(user_id) {
        return Err(SyncError::RecipientBehind(Recipient::User(
            user_id.to_owned(),
        )));
    }
    Err(SyncError::Keying(KeyingRefusal::verification(
        KeyingVerificationCode::HashMismatch,
        format!(
            "the devices served for user {user_id} are not the ones that a folder is shared with"
        ),
    )))
}
