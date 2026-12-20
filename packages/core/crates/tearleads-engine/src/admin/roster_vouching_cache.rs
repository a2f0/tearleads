//! In-memory staged identity-pin and verified device-chain cache for
//! [`super::roster_vouching`]. Never writes to SQLite until vouching succeeds.

use std::collections::BTreeMap;
use std::sync::Arc;

use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, get_trusted_user_identity_pin,
    upsert_trusted_user_identity_pin,
};
use tearleads_client::repos::run_in_savepoint;
use tearleads_core::identity::user_identity_bundle_fingerprint;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::pqc::{ML_DSA87_PUBLIC_KEY_BYTES, ML_KEM1024_PUBLIC_KEY_BYTES};

use super::http::AdminHttpClient;
use crate::sync::SyncError;
use crate::sync::auth::ExpectedUserIdentityFingerprints;
use crate::sync::device_chain_history::{
    StagedVerifiedDeviceChain, fetch_and_verify_staged_device_chain_history,
    fetch_user_identity_unpinned,
};

/// In-memory staged pin and verified device-chain cache. Never writes to SQLite
/// until [`Self::commit_staged_pins`] is explicitly called after vouching succeeds.
#[derive(Debug, Clone)]
pub(super) struct StagedAdmissionCache {
    api_origin: String,
    now_iso: String,
    durable_pins: BTreeMap<String, Option<TrustedUserIdentityPin>>,
    staged_pins: BTreeMap<String, TrustedUserIdentityPin>,
    chains: BTreeMap<String, Option<Arc<StagedVerifiedDeviceChain>>>,
}

impl StagedAdmissionCache {
    pub(super) fn new(api_origin: String, now_iso: String) -> Self {
        Self {
            api_origin,
            now_iso,
            durable_pins: BTreeMap::new(),
            staged_pins: BTreeMap::new(),
            chains: BTreeMap::new(),
        }
    }

    pub(super) fn api_origin(&self) -> &str {
        &self.api_origin
    }

    /// Loads `user_id`'s durable pin if present; otherwise fetches & stages it
    /// in memory (without writing `trusted_user_identity_pins`).
    pub(super) fn load_pin<S, H, K>(
        &mut self,
        storage: &mut S,
        client: &mut AdminHttpClient<'_, H, K>,
        user_id: &str,
    ) -> Result<Option<TrustedUserIdentityPin>, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
    {
        if let Some(cached) = self.durable_pins.get(user_id) {
            if let Some(pin) = cached {
                return Ok(Some(pin.clone()));
            }
        } else {
            let durable = get_trusted_user_identity_pin(storage, &self.api_origin, user_id)?;
            let _ = self
                .durable_pins
                .insert(user_id.to_owned(), durable.clone());
            if let Some(pin) = durable {
                return Ok(Some(pin));
            }
        }
        if let Some(staged) = self.staged_pins.get(user_id) {
            return Ok(Some(staged.clone()));
        }
        let fetched = fetch_user_identity_unpinned(
            client.as_sync_client_mut(),
            user_id,
            IdentityPinProvenance::Observed,
            &self.now_iso,
            ExpectedUserIdentityFingerprints::default(),
        )?;
        if let Some(ref pin) = fetched {
            let _ = self.staged_pins.insert(user_id.to_owned(), pin.clone());
        }
        Ok(fetched)
    }

    /// Loads or fetches-and-verifies `user_id`'s genesis-to-head device chain
    /// in memory against `pin`'s root keys without mutating SQLite checkpoints.
    pub(super) fn load_chain<S, H, K>(
        &mut self,
        storage: &mut S,
        client: &mut AdminHttpClient<'_, H, K>,
        user_id: &str,
        pin: &TrustedUserIdentityPin,
    ) -> Result<Option<&StagedVerifiedDeviceChain>, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
    {
        if !self.chains.contains_key(user_id) {
            let (root_sig, root_rec) = decode_pin_root_keys(pin)?;
            let fetched = fetch_and_verify_staged_device_chain_history(
                storage,
                client.as_sync_client_mut(),
                user_id,
                &root_sig,
                &root_rec,
                &self.now_iso,
            )?;
            let _ = self
                .chains
                .insert(user_id.to_owned(), fetched.map(Arc::new));
        }
        Ok(self.chains.get(user_id).and_then(Option::as_deref))
    }

    /// Spares the read of a chain that the caller verified against the durable pin.
    pub(super) fn know_chain(&mut self, user_id: &str, chain: StagedVerifiedDeviceChain) {
        let _ = self
            .chains
            .insert(user_id.to_owned(), Some(Arc::new(chain)));
    }

    /// Forgets identities that nobody vouched for, so that a later recipient's
    /// success does not pin them.
    pub(super) fn forget_staged(&mut self) {
        for user_id in std::mem::take(&mut self.staged_pins).keys() {
            let _ = self.chains.remove(user_id);
        }
    }

    /// Persists all staged `Observed` pins atomically after vouching succeeds.
    pub(super) fn commit_staged_pins<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
    ) -> Result<(), SyncError> {
        if self.staged_pins.is_empty() {
            return Ok(());
        }
        run_in_savepoint(storage, "commit_vouched_pins", |tx| {
            for pin in self.staged_pins.values() {
                let _ = upsert_trusted_user_identity_pin(tx, pin)?;
            }
            Ok(())
        })?;
        for (user_id, pin) in std::mem::take(&mut self.staged_pins) {
            let _ = self.durable_pins.insert(user_id, Some(pin));
        }
        Ok(())
    }
}

pub(super) fn decode_pin_root_keys(
    pin: &TrustedUserIdentityPin,
) -> Result<(Vec<u8>, Vec<u8>), SyncError> {
    let signing_pk = decode_canonical_base64(&pin.signing_public_key)
        .ok_or_else(|| SyncError::crypto("pinned signing_public_key is not canonical base64"))?;
    let recovery_pk = decode_canonical_base64(&pin.encapsulation_public_key).ok_or_else(|| {
        SyncError::crypto("pinned encapsulation_public_key is not canonical base64")
    })?;
    if signing_pk.len() != ML_DSA87_PUBLIC_KEY_BYTES
        || recovery_pk.len() != ML_KEM1024_PUBLIC_KEY_BYTES
    {
        return Err(SyncError::crypto(
            "pinned user identity keys have invalid lengths",
        ));
    }
    Ok((signing_pk, recovery_pk))
}

pub(super) fn pin_bundle_fingerprint(
    api_origin: &str,
    pin: &TrustedUserIdentityPin,
) -> Result<String, SyncError> {
    let (signing_pk, recovery_pk) = decode_pin_root_keys(pin)?;
    Ok(user_identity_bundle_fingerprint(
        api_origin,
        &pin.user_id,
        &signing_pk,
        &recovery_pk,
    ))
}
