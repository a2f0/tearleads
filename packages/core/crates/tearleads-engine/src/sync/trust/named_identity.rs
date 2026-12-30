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
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, advance_user_device_chain_checkpoint,
    upsert_org_observed_identity_pin, upsert_trusted_user_identity_pin,
};
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::identity::user_identity_bundle_fingerprint;

use crate::sync::documents::document_sync_types::WriterKeyIdentity;
use crate::sync::mutations::projection_signers::Named;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::runner::executor_chains::{
    TrustedUserChainHistory, register_synced_chain_signers,
};
use crate::sync::runner::executor_peer_warmup::decode_pin_public_keys;
use crate::sync::trust::auth::{
    ExpectedUserIdentityFingerprints, verify_user_identity_response_unpinned,
};
use crate::sync::trust::device_chain::{
    FetchedDeviceChainPages, PreparedDeviceChainSync, SyncUserDeviceChainParams,
    SyncedUserDeviceChain, verify_device_chain_pages,
};
use crate::sync::trust::principal_sync::PrincipalPolicySignerKey;
use crate::sync::trust::vouched_users::VouchedUsers;
use crate::sync::{SyncError, WriterKeyMap, hex_lower};

/// An identity as the server gave it, with its devices if they are read.
pub(crate) struct UnstoredIdentity {
    organization_id: Option<String>,
    pin: TrustedUserIdentityPin,
    bundle_fingerprint: String,
    root_signing_pk: Vec<u8>,
    root_recovery_pk: Vec<u8>,
    devices: Option<SyncedUserDeviceChain>,
    /// The keys that it signs with.
    pub(in crate::sync) signers: WriterKeyMap,
    /// The states that its devices have had.
    pub(in crate::sync) histories: StringMap<TrustedUserChainHistory>,
}

impl UnstoredIdentity {
    /// The identity in `response`, which the server gave for `user_id` inside
    /// `organization_id` (or globally when `None`).
    ///
    /// # Errors
    /// Returns [`SyncError`] if it is not an identity of that user.
    pub(crate) fn served_for_org(
        api_origin: &str,
        organization_id: Option<String>,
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
        Self::from_verified_pin(organization_id, pin)
    }

    /// Wraps an already-verified (including root-PoP and transparency-checked)
    /// [`TrustedUserIdentityPin`] into an in-memory [`UnstoredIdentity`].
    ///
    /// # Errors
    /// Returns [`SyncError`] if the pinned public keys are invalid.
    pub(crate) fn from_verified_pin(
        organization_id: Option<String>,
        pin: TrustedUserIdentityPin,
    ) -> Result<Self, SyncError> {
        let (root_signing_pk, root_recovery_pk) = decode_pin_public_keys(&pin)?;
        let signers = root_signers(&pin.user_id, &root_signing_pk);
        Ok(Self {
            organization_id: organization_id.filter(|id| !id.is_empty()),
            signers,
            histories: StringMap::new(),
            bundle_fingerprint: user_identity_bundle_fingerprint(
                &pin.identity_trust_domain,
                &pin.user_id,
                &root_signing_pk,
                &root_recovery_pk,
            ),
            pin,
            root_signing_pk,
            root_recovery_pk,
            devices: None,
        })
    }

    pub(crate) fn organization_id(&self) -> Option<&str> {
        self.organization_id.as_deref()
    }

    pub(crate) fn belongs_to(&self, organization_id: Option<&str>) -> bool {
        self.organization_id
            .as_deref()
            .is_none_or(|org| Some(org) == organization_id.filter(|id| !id.is_empty()))
    }

    pub(crate) fn user_id(&self) -> &str {
        &self.pin.user_id
    }

    pub(crate) fn root_signing_key_fingerprint(&self) -> &str {
        &self.pin.signing_key_fingerprint
    }

    pub(crate) fn root_signer_key(&self) -> PrincipalPolicySignerKey {
        PrincipalPolicySignerKey {
            user_id: self.pin.user_id.clone(),
            signing_key_fingerprint: self.pin.signing_key_fingerprint.clone(),
            signing_public_key: self.root_signing_pk.clone(),
        }
    }

    pub(crate) const fn has_devices(&self) -> bool {
        self.devices.is_some()
    }

    pub(crate) const fn synced_devices(&self) -> Option<&SyncedUserDeviceChain> {
        self.devices.as_ref()
    }

    /// Whether `fingerprint` matches this identity's bundle fingerprint.
    pub(crate) fn matches_identity(&self, fingerprint: &str) -> bool {
        self.matches(Named::Identity(fingerprint))
    }

    /// Whether this identity's verified device chain authorizes `(device_id, fingerprint)`
    /// at `state_hash`.
    pub(crate) fn resolves_device_signer(
        &self,
        state_hash: &str,
        device_id: &str,
        fingerprint: &str,
    ) -> bool {
        self.histories.get(self.user_id()).is_some_and(|history| {
            history
                .resolve_device_citation(device_id, state_hash, fingerprint)
                .is_some()
        })
    }

    /// Whether `named` is this identity.
    pub(in crate::sync) fn matches(&self, named: Named<'_>) -> bool {
        match named {
            Named::Devices(state) => {
                let history = self.histories.get(self.user_id());
                history.is_some_and(|history| history.has_state_hash(state))
            }
            Named::Identity(fingerprint) => self.bundle_fingerprint == fingerprint,
        }
    }

    /// Takes the devices in `pages`, if there are any and the identity has signed them.
    ///
    /// # Errors
    /// Returns [`SyncError`] if they are not valid.
    pub(crate) fn add_devices(&mut self, pages: FetchedDeviceChainPages) -> Result<(), SyncError> {
        if pages.links.is_empty() {
            return Ok(());
        }
        let pin_scope = match self.organization_id.as_ref() {
            Some(org) => crate::sync::trust::device_chain_step::PinScope::Org(org.clone()),
            None => crate::sync::trust::device_chain_step::PinScope::Global,
        };
        let prep = PreparedDeviceChainSync {
            root_signing_fp: self.pin.signing_key_fingerprint.clone(),
            root_recovery_fp: self.pin.encapsulation_key_fingerprint.clone(),
            pin_scope,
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

    /// Stores this verified identity and its devices inside a caller savepoint.
    ///
    /// # Errors
    /// Returns [`RepoError`] if this device has stored another identity meanwhile.
    pub(crate) fn store_verified_in<S: StoragePort + ?Sized>(
        &self,
        tx: &mut S,
    ) -> Result<(), RepoError> {
        if let Some(org_id) = self.organization_id.as_deref()
            && self.pin.provenance == IdentityPinProvenance::Observed
        {
            let _ = upsert_org_observed_identity_pin(tx, org_id, &self.pin)?;
        } else {
            let _ = upsert_trusted_user_identity_pin(tx, &self.pin)?;
        }
        let Some(devices) = &self.devices else {
            return Ok(());
        };
        match advance_user_device_chain_checkpoint(tx, &devices.checkpoint) {
            // The app has read them further meanwhile.
            Ok(_) | Err(RepoError::RollbackDetected(_)) => Ok(()),
            Err(err) => Err(err),
        }
    }

    /// Stores the identity with its devices, inside a transaction of the caller. Returns
    /// `false` and stores nothing if `vouched` does not name them.
    ///
    /// # Errors
    /// Returns [`SyncError`] if this device has stored another identity meanwhile.
    pub(in crate::sync) fn store_in<S: StoragePort + ?Sized>(
        &self,
        tx: &mut S,
        vouched: &VouchedUsers,
    ) -> Result<bool, SyncError> {
        if !vouched.contains_in(self.organization_id.as_deref(), self.user_id()) {
            return Ok(false);
        }
        self.store_verified_in(tx)?;
        Ok(true)
    }

    /// Hands the stored identity and its devices to the executor.
    ///
    /// # Errors
    /// Returns [`SyncError`] if the executor has other ones.
    pub(in crate::sync) fn register(
        &self,
        exec: &mut DefaultSyncLaneExecutor,
    ) -> Result<(), SyncError> {
        let org_id = self.organization_id.as_deref();
        if let Some(devices) = &self.devices {
            let histories = exec.chain_histories_for_org(org_id);
            let read = histories.get(self.user_id());
            if read.is_some_and(|read| read.has_state_hash(&devices.checkpoint.state_hash)) {
                // The executor has read them as far meanwhile, or further.
                return Ok(());
            }
            if let Some(org_id) = org_id {
                return exec.register_org_synced_user_chain(org_id, &self.root_signing_pk, devices);
            }
            return exec.register_synced_user_chain(&self.root_signing_pk, devices);
        }
        for (id, key) in &self.signers {
            if let Some(org_id) = org_id {
                exec.register_org_trusted_signer_key(org_id, id.clone(), key.clone())?;
            } else {
                exec.register_trusted_signer_key(id.clone(), key.clone())?;
            }
        }
        Ok(())
    }
}

/// The names under which the root key of `user_id` signs.
pub(in crate::sync) fn root_signers(user_id: &str, root_signing_pk: &[u8]) -> WriterKeyMap {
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
pub(in crate::sync) fn named_devices<'p>(projection: &'p Value, user_id: &str) -> Option<&'p str> {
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
pub(in crate::sync) fn have_had(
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
