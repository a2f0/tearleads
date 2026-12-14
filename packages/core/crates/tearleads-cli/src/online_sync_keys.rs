//! Cryptographic identity pinning, device-chain verification, signer key
//! resolution, and principal policy key unwrapping for [`crate::online_sync`].

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, get_trusted_user_identity_pin,
    upsert_trusted_user_identity_pin,
};
use tearleads_core::canonical::{ArtifactSigner, StringMap, parse_artifact_signer};
use tearleads_core::envelope::dek::{WrappedDekRef, unwrap_dek};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::pqc::ML_KEM1024_SECRET_KEY_BYTES;
use tearleads_engine::admin::policy_types::{
    CurrentPrincipalPolicySnapshot, MemberEncryptionTarget,
};
use tearleads_engine::sync::auth::fetch_and_pin_user_identity;
use tearleads_engine::sync::crypto::derive_user_encryption_key_pair;
use tearleads_engine::sync::device_chain::{
    SyncUserDeviceChainParams, SyncedUserDeviceChain, fetch_and_open_user_device_keys,
    sync_user_device_chain,
};
use tearleads_engine::sync::document_sync_wire::WriterKeyIdentity;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::{
    SyncError, TrustedUserChainHistory, WriterKeyMap, hex_lower, register_synced_chain_signers,
};
use zeroize::Zeroizing;

use crate::error::CliError;
use crate::io_ctx::DerivedIdentity;
pub(crate) use crate::online_sync_wire::{DecodedEnv, decode_envelope_refs, req_str, req_u32};

const ML_KEM1024_PUBLIC_KEY_OFFSET: usize = 1536;
const ML_KEM1024_PUBLIC_KEY_BYTES: usize = 1568;

/// Verified cryptographic state accumulated during one online CLI sync session.
#[derive(Default)]
pub(crate) struct SyncKeyContext {
    pub(crate) user_unwrap_keys: Vec<Zeroizing<Vec<u8>>>,
    pub(crate) own_epoch1_encryption_secret: Option<Zeroizing<[u8; 32]>>,
    pub(crate) own_latest_encryption_secret_key: Option<Zeroizing<Vec<u8>>>,
    pub(crate) user_encryption_targets: BTreeMap<String, MemberEncryptionTarget>,
    pub(crate) principal_unwrap_keys: BTreeMap<String, Zeroizing<Vec<u8>>>,
    pub(crate) principal_policy_snapshots:
        BTreeMap<(String, String), CurrentPrincipalPolicySnapshot>,
    pub(crate) container_keks_by_epoch_id: StringMap<(String, Zeroizing<[u8; 32]>)>,
    pub(crate) principal_policy_entries: BTreeMap<(String, String), Value>,
    pub(crate) device_chain_histories: StringMap<TrustedUserChainHistory>,
    pub(crate) writer_public_keys: WriterKeyMap,
    resolved_device_chains: BTreeSet<String>,
    refreshed_missing_states: BTreeSet<(String, String)>,
    pub(crate) held_citations: HeldProjectionCitations,
    pub(crate) rejected_served_bindings: BTreeSet<String>,
}

impl std::fmt::Debug for SyncKeyContext {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SyncKeyContext")
            .field("user_unwrap_key_count", &self.user_unwrap_keys.len())
            .field("principal_key_count", &self.principal_unwrap_keys.len())
            .field(
                "container_kek_count",
                &self.container_keks_by_epoch_id.len(),
            )
            .field("writer_key_count", &self.writer_public_keys.len())
            .finish_non_exhaustive()
    }
}

impl SyncKeyContext {
    /// Pins the authenticated user's root keys, verifies their device chain,
    /// and recovers every user key epoch (`1..=head`) via the root recovery envelope.
    pub(crate) fn bootstrap<S, H, K, C>(
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        crypto: &C,
        derived: &DerivedIdentity,
        own_user_id: &str,
        now_iso: &str,
    ) -> Result<Self, CliError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        C: BulkCryptoPort + ?Sized,
    {
        let root_enc_fp = hex_lower(&sha256_bytes(&derived.keys.encapsulation_public_key));
        let _ = upsert_trusted_user_identity_pin(
            storage,
            &TrustedUserIdentityPin {
                identity_trust_domain: client.api_origin().to_owned(),
                user_id: own_user_id.to_owned(),
                format_version: 1,
                signing_suite: "ML-DSA-87".to_owned(),
                signing_public_key: encode_canonical_base64(&derived.keys.signing_public_key),
                signing_key_fingerprint: derived.signing_fingerprint.clone(),
                encapsulation_suite: "ML-KEM-1024".to_owned(),
                encapsulation_public_key: encode_canonical_base64(
                    &derived.keys.encapsulation_public_key,
                ),
                encapsulation_key_fingerprint: root_enc_fp,
                first_seen_at: now_iso.to_owned(),
                provenance: IdentityPinProvenance::SelfPin,
            },
        )?;

        let synced = sync_user_device_chain(
            storage,
            client,
            SyncUserDeviceChainParams {
                user_id: own_user_id,
                root_signing_public_key: &derived.keys.signing_public_key,
                root_recovery_public_key: &derived.keys.encapsulation_public_key,
                starting_chain: None,
                now_iso,
            },
        )?;

        let mut user_unwrap_keys = Vec::new();
        let mut own_epoch1_encryption_secret = None;
        let mut own_latest_encryption_secret_key = None;
        let mut user_encryption_targets = BTreeMap::new();
        if let Some(head_state) = synced.advance.head.as_ref() {
            let epochs = fetch_and_open_user_device_keys(
                client,
                crypto,
                &synced.chain,
                head_state,
                &derived.keys.encapsulation_secret_key,
            )?;
            own_epoch1_encryption_secret = epochs.secrets_by_epoch.get(&1).cloned();
            let mut latest_pair: Option<(u64, Vec<u8>, Zeroizing<Vec<u8>>)> = None;
            for (&epoch, secret) in &epochs.secrets_by_epoch {
                let pair = derive_user_encryption_key_pair(secret)?;
                user_unwrap_keys.push(pair.secret_key.clone());
                let epoch_u64 = u64::from(epoch);
                if latest_pair.as_ref().is_none_or(|(e, _, _)| epoch_u64 >= *e) {
                    latest_pair = Some((epoch_u64, pair.public_key, pair.secret_key));
                }
            }
            if let Some((epoch, pk, sk)) = latest_pair {
                own_latest_encryption_secret_key = Some(sk);
                let _ = user_encryption_targets.insert(
                    own_user_id.to_owned(),
                    MemberEncryptionTarget {
                        user_id: own_user_id.to_owned(),
                        user_device_state_hash: synced.checkpoint.state_hash.clone(),
                        user_key_epoch: epoch,
                        public_key: pk,
                    },
                );
            }
        }
        user_unwrap_keys.push(derived.keys.encapsulation_secret_key.clone());

        let mut ctx = Self {
            user_unwrap_keys,
            own_epoch1_encryption_secret,
            own_latest_encryption_secret_key,
            user_encryption_targets,
            principal_unwrap_keys: BTreeMap::new(),
            principal_policy_snapshots: BTreeMap::new(),
            container_keks_by_epoch_id: StringMap::new(),
            principal_policy_entries: BTreeMap::new(),
            device_chain_histories: StringMap::new(),
            writer_public_keys: WriterKeyMap::new(),
            resolved_device_chains: BTreeSet::new(),
            refreshed_missing_states: BTreeSet::new(),
            held_citations: HeldProjectionCitations::default(),
            rejected_served_bindings: BTreeSet::new(),
        };
        ctx.record_synced_user_chain(&derived.keys.signing_public_key, &synced)?;
        Ok(ctx)
    }

    /// Registers a verified [`SyncedUserDeviceChain`] (preserving every verified
    /// historical `(version -> stateHash)` head and each device's `[added, removed)`
    /// activity window) into `device_chain_histories` and `writer_public_keys`.
    pub(crate) fn record_synced_user_chain(
        &mut self,
        root_signing_public_key: &[u8],
        synced: &SyncedUserDeviceChain,
    ) -> Result<(), CliError> {
        let user_id = synced.chain.user_id.clone();
        register_synced_chain_signers(
            &mut self.device_chain_histories,
            &mut self.writer_public_keys,
            root_signing_public_key,
            synced,
        )?;
        let _ = self.resolved_device_chains.insert(user_id);
        Ok(())
    }

    /// Fetches and pins `user_id`'s root identity, verifies their device chain,
    /// and caches their latest encryption target + all trusted writer signing keys.
    pub(crate) fn ensure_user_chain_resolved<S, H, K>(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        user_id: &str,
        now_iso: &str,
    ) -> Result<(), CliError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
    {
        if self.resolved_device_chains.contains(user_id) {
            return Ok(());
        }
        self.sync_and_record_user_chain(storage, client, user_id, now_iso)
    }

    /// Ensures `user_id`'s chain is resolved, and if `device_id` is a canonical
    /// `device:<uuid>:<state_hash>` citing a state hash not yet present in the
    /// cached chain history, refreshes that user's verified device chain once.
    pub(crate) fn ensure_signer_chain_current<S, H, K>(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        user_id: &str,
        device_id: &str,
        now_iso: &str,
    ) -> Result<(), CliError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
    {
        if !self.resolved_device_chains.contains(user_id) {
            return self.sync_and_record_user_chain(storage, client, user_id, now_iso);
        }
        if let ArtifactSigner::Device { state_hash, .. } = parse_artifact_signer(device_id)
            && !self
                .device_chain_histories
                .get(user_id)
                .is_some_and(|hist| hist.has_state_hash(state_hash))
            && self
                .refreshed_missing_states
                .insert((user_id.to_owned(), state_hash.to_owned()))
        {
            self.sync_and_record_user_chain(storage, client, user_id, now_iso)?;
        }
        Ok(())
    }

    fn sync_and_record_user_chain<S, H, K>(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        user_id: &str,
        now_iso: &str,
    ) -> Result<(), CliError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
    {
        let pin = match get_trusted_user_identity_pin(storage, client.api_origin(), user_id)? {
            Some(existing) => existing,
            None => fetch_and_pin_user_identity(
                storage,
                client,
                user_id,
                IdentityPinProvenance::Observed,
                now_iso,
            )?,
        };
        let sign_pk = decode_canonical_base64(&pin.signing_public_key).ok_or_else(|| {
            SyncError::Crypto("pinned user signing public key invalid base64".to_owned())
        })?;
        let enc_pk = decode_canonical_base64(&pin.encapsulation_public_key).ok_or_else(|| {
            SyncError::Crypto("pinned user encapsulation key invalid base64".to_owned())
        })?;
        let synced = sync_user_device_chain(
            storage,
            client,
            SyncUserDeviceChainParams {
                user_id,
                root_signing_public_key: &sign_pk,
                root_recovery_public_key: &enc_pk,
                starting_chain: None,
                now_iso,
            },
        )?;
        if let Some(last_epoch) = synced.advance.opened_key_epochs.last()
            && let Some(enc_pk) = decode_canonical_base64(&last_epoch.user_encryption_public_key)
            && last_epoch.key_epoch.is_finite()
            && last_epoch.key_epoch >= 1.0
        {
            let epoch = tearleads_engine::sync::f64_to_u64(last_epoch.key_epoch)?;
            let _ = self.user_encryption_targets.insert(
                user_id.to_owned(),
                MemberEncryptionTarget {
                    user_id: user_id.to_owned(),
                    user_device_state_hash: synced.checkpoint.state_hash.clone(),
                    user_key_epoch: epoch,
                    public_key: enc_pk,
                },
            );
        }
        self.record_synced_user_chain(&sign_pk, &synced)?;
        Ok(())
    }

    /// Resolves a signer's ML-DSA-87 public key strictly through pinned root
    /// identities and verified device chains (never trusting wire keys).
    pub(crate) fn resolve_signer_key<S, H, K>(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        user_id: &str,
        device_id: &str,
        key_fp: &str,
        now_iso: &str,
    ) -> Result<Vec<u8>, CliError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
    {
        if let Some(pk) = self.lookup_cached_signer(user_id, device_id, key_fp) {
            return Ok(pk);
        }
        self.ensure_signer_chain_current(storage, client, user_id, device_id, now_iso)?;
        self.lookup_cached_signer(user_id, device_id, key_fp)
            .ok_or_else(|| {
                CliError::Sync(SyncError::Crypto(format!(
                    "untrusted or unknown signer key for user {user_id} device {device_id}"
                )))
            })
    }

    fn lookup_cached_signer(
        &mut self,
        user_id: &str,
        device_id: &str,
        key_fp: &str,
    ) -> Option<Vec<u8>> {
        let key_id = WriterKeyIdentity::new(user_id, device_id, key_fp);
        if let Some(pk) = self.writer_public_keys.get(&key_id) {
            return Some(pk.clone());
        }
        // Only free-form root-designated signer names may fall back to the
        // user's pinned root key; a canonical `device:<uuid>:<state_hash>`
        // citation MUST match an active device key at that verified chain state.
        if parse_artifact_signer(device_id) == ArtifactSigner::Root
            && let Some(hist) = self.device_chain_histories.get(user_id)
        {
            let (root_fp, root_pk) = hist.root_signer();
            if root_fp == key_fp {
                let pk = root_pk.to_vec();
                let _ = self.writer_public_keys.insert(key_id, pk.clone());
                return Some(pk);
            }
        }
        None
    }

    pub(crate) fn try_unwrap_principal_envelopes(&mut self, expected_key_fp: &str, envs: &[Value]) {
        let decoded = decode_envelope_refs(envs, "memberKeyFingerprint");
        let refs: Vec<WrappedDekRef<'_>> = decoded.iter().map(DecodedEnv::as_ref).collect();
        for user_sk in &self.user_unwrap_keys {
            if let Ok(secret) = unwrap_dek(refs.iter().copied(), user_sk)
                && secret.len() == ML_KEM1024_SECRET_KEY_BYTES
                && let Some(pk) = secret
                    .get(ML_KEM1024_PUBLIC_KEY_OFFSET..)
                    .and_then(|t| t.get(..ML_KEM1024_PUBLIC_KEY_BYTES))
                && hex_lower(&sha256_bytes(pk)) == expected_key_fp
            {
                let _ = self
                    .principal_unwrap_keys
                    .insert(expected_key_fp.to_owned(), secret);
                return;
            }
        }
    }

    /// Flat map `containerKeyEpochId -> kek` expected by document/attachment APIs.
    #[must_use]
    pub(crate) fn flat_container_keks(
        &self,
    ) -> tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>> {
        self.container_keks_by_epoch_id
            .iter()
            .map(|(k, (_, v))| (k.clone(), v.clone()))
            .collect()
    }

    /// Resolves the ML-DSA-87 signer public key for a manifest bundle's `event.event`.
    pub(crate) fn resolve_event_signer<S, H, K>(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        bundle: &Value,
        now_iso: &str,
    ) -> Result<Vec<u8>, CliError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
    {
        let ev = bundle
            .get("event")
            .and_then(|e| e.get("event"))
            .ok_or_else(|| SyncError::Protocol("manifest bundle missing event.event".to_owned()))?;
        let uid = req_str(ev, "signerUserId", "access event")?;
        let did = req_str(ev, "signerDeviceId", "access event")?;
        let fp = req_str(ev, "signerKeyFingerprint", "access event")?;
        self.resolve_signer_key(storage, client, uid, did, fp, now_iso)
    }

    /// Resolves the ML-DSA-87 signer public key for a `contentKeyBundle.signedBundle`.
    pub(crate) fn resolve_signed_bundle_signer<S, H, K>(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        ckb: &Value,
        now_iso: &str,
    ) -> Result<Vec<u8>, CliError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
    {
        let sb = ckb.get("signedBundle").ok_or_else(|| {
            SyncError::Protocol("contentKeyBundle missing signedBundle".to_owned())
        })?;
        let uid = req_str(sb, "signerUserId", "contentKeyBundle.signedBundle")?;
        let did = req_str(sb, "signerDeviceId", "contentKeyBundle.signedBundle")?;
        let fp = req_str(sb, "signerKeyFingerprint", "contentKeyBundle.signedBundle")?;
        self.resolve_signer_key(storage, client, uid, did, fp, now_iso)
    }

    /// Resolves and caches a `writeHeader` signer's ML-DSA-87 public key.
    pub(crate) fn resolve_write_header_signer<S, H, K>(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        header: &Value,
        now_iso: &str,
    ) -> Result<(), CliError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
    {
        let uid = req_str(header, "writerUserId", "writeHeader")?;
        let did = req_str(header, "writerDeviceId", "writeHeader")?;
        let fp = req_str(header, "writerKeyFingerprint", "writeHeader")?;
        let _ = self.resolve_signer_key(storage, client, uid, did, fp, now_iso)?;
        Ok(())
    }

    /// Records a verified principal policy directory entry for authorization checks.
    pub(crate) fn record_principal_policy(
        &mut self,
        principal_type: &str,
        principal_id: &str,
        entry: Value,
    ) {
        let _ = self
            .principal_policy_entries
            .insert((principal_type.to_owned(), principal_id.to_owned()), entry);
    }

    /// Returns inline `principalPolicies` directory evidence evaluated at
    /// `membership_at` (`"current"` or `"referenced"`) when any policies are loaded.
    pub(crate) fn principal_policies_value_at(&self, membership_at: &str) -> Option<Value> {
        if self.principal_policy_entries.is_empty() {
            return None;
        }
        Some(json!({
            "membershipAt": membership_at,
            "policies": self.principal_policy_entries.values().cloned().collect::<Vec<_>>(),
        }))
    }

    /// Returns inline `principalPolicies` directory evidence when any policies are loaded.
    pub(crate) fn principal_policies_value(&self) -> Option<Value> {
        self.principal_policies_value_at("current")
    }
}
