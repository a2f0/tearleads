//! Cryptographic identity pinning, device-chain verification, signer key
//! resolution, and principal policy key unwrapping for [`crate::online_sync`].

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, upsert_trusted_user_identity_pin,
};
use tearleads_core::envelope::dek::{WrappedDekRef, unwrap_dek};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::keying::device::progress::HeldSigningKey;
use tearleads_core::pqc::ML_KEM1024_SECRET_KEY_BYTES;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::auth::fetch_and_pin_user_identity;
use tearleads_engine::sync::crypto::derive_user_encryption_key_pair;
use tearleads_engine::sync::device_chain::{
    SyncUserDeviceChainParams, fetch_and_open_user_device_keys, sync_user_device_chain,
};
use tearleads_engine::sync::document_sync_wire::WriterKeyIdentity;
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::principal_sync::PrincipalPolicySignerKey;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use zeroize::Zeroizing;

use crate::error::CliError;
use crate::io_ctx::DerivedIdentity;

const ML_KEM1024_PUBLIC_KEY_OFFSET: usize = 1536;
const ML_KEM1024_PUBLIC_KEY_BYTES: usize = 1568;

/// Verified cryptographic state accumulated during one online CLI sync session.
pub(crate) struct SyncKeyContext {
    pub(crate) user_unwrap_keys: Vec<Zeroizing<Vec<u8>>>,
    pub(crate) principal_unwrap_keys: BTreeMap<String, Zeroizing<Vec<u8>>>,
    pub(crate) container_keks_by_epoch_id: BTreeMap<String, (String, Zeroizing<[u8; 32]>)>,
    principal_policy_entries: BTreeMap<(String, String), Value>,
    user_root_signers: BTreeMap<String, (String, Vec<u8>)>,
    pub(crate) writer_public_keys: BTreeMap<WriterKeyIdentity, Vec<u8>>,
    resolved_device_chains: BTreeSet<String>,
    pub(crate) held_citations: HeldProjectionCitations,
    pub(crate) rejected_served_bindings: BTreeSet<(String, String, String)>,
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
        if let Some(head_state) = synced.advance.head.as_ref() {
            let epochs = fetch_and_open_user_device_keys(
                client,
                crypto,
                &synced.chain,
                head_state,
                &derived.keys.encapsulation_secret_key,
            )?;
            for secret in epochs.secrets_by_epoch.values() {
                let pair = derive_user_encryption_key_pair(secret)?;
                user_unwrap_keys.push(pair.secret_key);
            }
        }
        user_unwrap_keys.push(derived.keys.encapsulation_secret_key.clone());

        let mut ctx = Self {
            user_unwrap_keys,
            principal_unwrap_keys: BTreeMap::new(),
            container_keks_by_epoch_id: BTreeMap::new(),
            principal_policy_entries: BTreeMap::new(),
            user_root_signers: BTreeMap::new(),
            writer_public_keys: BTreeMap::new(),
            resolved_device_chains: BTreeSet::new(),
            held_citations: HeldProjectionCitations::default(),
            rejected_served_bindings: BTreeSet::new(),
        };
        ctx.record_user_chain(
            own_user_id,
            &derived.signing_fingerprint,
            &derived.keys.signing_public_key,
            &synced.chain.devices,
        );
        Ok(ctx)
    }

    fn record_user_chain(
        &mut self,
        user_id: &str,
        root_fp: &str,
        root_pk: &[u8],
        devices: &[tearleads_core::keying::device::progress::ChainDevice],
    ) {
        let _ = self
            .user_root_signers
            .insert(user_id.to_owned(), (root_fp.to_owned(), root_pk.to_vec()));
        let _ = self.writer_public_keys.insert(
            WriterKeyIdentity::new(user_id, "root", root_fp),
            root_pk.to_vec(),
        );
        // Recovery-key CLI writers (restore-keepass, restore-matrix-secrets, and
        // @tearleads/client-sdk author.ts) sign containers and documents using
        // device ID `signing-key:<root_fp>` with the user's pinned root signing key.
        // Registering it here ensures ls, backup, export-*, and fs verify those
        // items through the same pinned root identity without trusting wire keys.
        let _ = self.writer_public_keys.insert(
            WriterKeyIdentity::new(user_id, &format!("signing-key:{root_fp}"), root_fp),
            root_pk.to_vec(),
        );
        for dev in devices {
            let HeldSigningKey::Bytes(ref pk) = dev.signing_public_key else {
                continue;
            };
            let _ = self.writer_public_keys.insert(
                WriterKeyIdentity::new(user_id, &dev.device_id, &dev.signing_key_fingerprint),
                pk.clone(),
            );
        }
        let _ = self.resolved_device_chains.insert(user_id.to_owned());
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
        if !self.resolved_device_chains.contains(user_id) {
            let pin = fetch_and_pin_user_identity(
                storage,
                client,
                user_id,
                IdentityPinProvenance::Observed,
                now_iso,
            )?;
            let sign_pk = decode_canonical_base64(&pin.signing_public_key).ok_or_else(|| {
                SyncError::Crypto("pinned user signing public key invalid base64".to_owned())
            })?;
            let enc_pk =
                decode_canonical_base64(&pin.encapsulation_public_key).ok_or_else(|| {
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
            self.record_user_chain(
                user_id,
                &pin.signing_key_fingerprint,
                &sign_pk,
                &synced.chain.devices,
            );
        }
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
        if let Some((root_fp, root_pk)) = self.user_root_signers.get(user_id)
            && root_fp == key_fp
        {
            let pk = root_pk.clone();
            let _ = self.writer_public_keys.insert(key_id, pk.clone());
            return Some(pk);
        }
        None
    }

    pub(crate) fn collect_policy_signers(&self) -> Vec<PrincipalPolicySignerKey> {
        let mut seen = BTreeSet::new();
        let mut out = Vec::new();
        for (uid, (fp, pk)) in &self.user_root_signers {
            if seen.insert((uid.clone(), fp.clone())) {
                out.push(PrincipalPolicySignerKey {
                    user_id: uid.clone(),
                    signing_key_fingerprint: fp.clone(),
                    signing_public_key: pk.clone(),
                });
            }
        }
        for (id, pk) in &self.writer_public_keys {
            if seen.insert((id.writer_user_id.clone(), id.writer_key_fingerprint.clone())) {
                out.push(PrincipalPolicySignerKey {
                    user_id: id.writer_user_id.clone(),
                    signing_key_fingerprint: id.writer_key_fingerprint.clone(),
                    signing_public_key: pk.clone(),
                });
            }
        }
        out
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
    pub(crate) fn flat_container_keks(&self) -> BTreeMap<String, Zeroizing<[u8; 32]>> {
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

    /// Returns inline `principalPolicies` directory evidence when any policies are loaded.
    pub(crate) fn principal_policies_value(&self) -> Option<Value> {
        if self.principal_policy_entries.is_empty() {
            return None;
        }
        Some(json!({
            "membershipAt": "current",
            "policies": self.principal_policy_entries.values().cloned().collect::<Vec<_>>(),
        }))
    }
}

/// Decoded ML-KEM-1024 envelope bytes ready for [`unwrap_dek`].
pub(crate) struct DecodedEnv {
    fp: String,
    kem: Vec<u8>,
    wrapped: Vec<u8>,
}

impl DecodedEnv {
    pub(crate) fn as_ref(&self) -> WrappedDekRef<'_> {
        WrappedDekRef {
            key_fingerprint: &self.fp,
            kem_ciphertext: &self.kem,
            wrapped_key: &self.wrapped,
        }
    }
}

/// Extracts base64-decoded ML-KEM-1024 recipient envelopes from wire JSON.
pub(crate) fn decode_envelope_refs(envs: &[Value], fp_field: &str) -> Vec<DecodedEnv> {
    let mut out = Vec::with_capacity(envs.len());
    for env in envs {
        let (Some(fp), Some(kem_b64), Some(wrapped_b64)) = (
            env.get(fp_field).and_then(Value::as_str),
            env.get("kemCipherText").and_then(Value::as_str),
            env.get("wrappedKey").and_then(Value::as_str),
        ) else {
            continue;
        };
        if let (Some(kem), Some(wrapped)) = (
            decode_canonical_base64(kem_b64),
            decode_canonical_base64(wrapped_b64),
        ) {
            out.push(DecodedEnv {
                fp: fp.to_owned(),
                kem,
                wrapped,
            });
        }
    }
    out
}

/// Extracts a required non-empty string field from a wire JSON object.
pub(crate) fn req_str<'a>(obj: &'a Value, field: &str, label: &str) -> Result<&'a str, SyncError> {
    obj.get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::Protocol(format!("{label} missing {field}")))
}

/// Extracts a required positive `u32` integer field from a wire JSON object.
pub(crate) fn req_u32(obj: &Value, field: &str, label: &str) -> Result<u32, SyncError> {
    let raw = obj
        .get(field)
        .and_then(Value::as_u64)
        .ok_or_else(|| SyncError::Protocol(format!("{label} missing {field}")))?;
    u32::try_from(raw).map_err(|_| SyncError::Protocol(format!("{label} {field} exceeds u32")))
}
