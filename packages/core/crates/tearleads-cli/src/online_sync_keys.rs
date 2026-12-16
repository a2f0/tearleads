//! Shared CLI sync session wrapping [`DefaultSyncLaneExecutor`] and
//! [`HeldProjectionCitations`] for `ls`, `backup`, `restore-*`, `export-*`,
//! `seed`, and `verify-seed`.

use std::collections::{BTreeMap, BTreeSet};

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, get_trusted_user_identity_pin,
    upsert_trusted_user_identity_pin,
};
use tearleads_core::canonical::{ArtifactSigner, StringMap, parse_artifact_signer};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_engine::admin::policy_types::{
    CurrentPrincipalPolicySnapshot, MemberEncryptionTarget,
};
use tearleads_engine::sync::auth::fetch_and_pin_user_identity;
use tearleads_engine::sync::crypto::derive_user_encryption_key_pair;
use tearleads_engine::sync::device_chain::{
    SyncUserDeviceChainParams, fetch_and_open_user_device_keys, sync_user_device_chain,
};
use tearleads_engine::sync::document_sync_wire::WriterKeyIdentity;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::mutations::{
    CallerUnwrapKeys, ContainerMutationAuthor, UserEncryptionTarget,
};
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::{SyncError, hex_lower};
use zeroize::Zeroizing;

use crate::error::CliError;
use crate::io_ctx::DerivedIdentity;

pub(crate) const DOCUMENTS_APP_KIND: &str = "documents";

/// Verified CLI sync session backed by the shared [`DefaultSyncLaneExecutor`].
pub(crate) struct CliSyncSession {
    pub(crate) executor: DefaultSyncLaneExecutor,
    pub(crate) held_citations: HeldProjectionCitations,
    pub(crate) own_epoch1_encryption_secret_key: Option<Zeroizing<Vec<u8>>>,
    pub(crate) own_latest_encryption_secret_key: Option<Zeroizing<Vec<u8>>>,
    pub(crate) principal_policy_snapshots:
        BTreeMap<(String, String), CurrentPrincipalPolicySnapshot>,
    refreshed_user_chains: BTreeSet<String>,
    pub(crate) recovered_kek_history_containers: BTreeSet<String>,
}

impl std::fmt::Debug for CliSyncSession {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CliSyncSession")
            .field("executor", &self.executor)
            .field("policy_snapshots", &self.principal_policy_snapshots.len())
            .finish_non_exhaustive()
    }
}

impl CliSyncSession {
    /// Empty session with no trusted signers or keys, for unit tests.
    #[cfg(test)]
    pub(crate) fn empty_for_test() -> Self {
        let author = ContainerMutationAuthor {
            organization_id: String::new(),
            signer_user_id: "00000000-0000-4000-8000-000000000000".to_owned(),
            signer_device_id: "root".to_owned(),
            signer_public_key: Vec::new(),
            signer_secret_key: Zeroizing::new(Vec::new()),
        };
        let executor = DefaultSyncLaneExecutor::new(
            author,
            CallerUnwrapKeys::default(),
            DOCUMENTS_APP_KIND,
            1,
        );
        Self {
            executor,
            held_citations: HeldProjectionCitations::default(),
            own_epoch1_encryption_secret_key: None,
            own_latest_encryption_secret_key: None,
            principal_policy_snapshots: BTreeMap::new(),
            refreshed_user_chains: BTreeSet::new(),
            recovered_kek_history_containers: BTreeSet::new(),
        }
    }

    /// Pins the authenticated user's root keys, verifies their device chain,
    /// recovers every user key epoch (`1..=head`) via the root recovery envelope,
    /// and initializes [`DefaultSyncLaneExecutor`].
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn bootstrap<S, H, K, C>(
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        crypto: &C,
        derived: &DerivedIdentity,
        own_user_id: &str,
        organization_id: &str,
        own_peer_id: u64,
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
                encapsulation_key_fingerprint: root_enc_fp.clone(),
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

        let mut user_sk_map = StringMap::new();
        let mut own_epoch1_encryption_secret_key = None;
        let mut own_latest_encryption_secret_key = None;
        let mut own_latest_target: Option<UserEncryptionTarget> = None;
        if let Some(head_state) = synced.advance.head.as_ref() {
            let epochs = fetch_and_open_user_device_keys(
                client,
                crypto,
                &synced.chain,
                head_state,
                &derived.keys.encapsulation_secret_key,
            )?;
            let mut latest: Option<(u32, Vec<u8>, Zeroizing<Vec<u8>>)> = None;
            for (&epoch, secret) in &epochs.secrets_by_epoch {
                let pair = derive_user_encryption_key_pair(secret)?;
                let fp = hex_lower(&sha256_bytes(&pair.public_key));
                if epoch == 1 {
                    own_epoch1_encryption_secret_key = Some(pair.secret_key.clone());
                }
                let _ = user_sk_map.insert(fp, pair.secret_key.clone());
                if latest.as_ref().is_none_or(|(e, _, _)| epoch >= *e) {
                    latest = Some((epoch, pair.public_key, pair.secret_key));
                }
            }
            if let Some((epoch, pk, sk)) = latest {
                own_latest_encryption_secret_key = Some(sk);
                let key_fingerprint = hex_lower(&sha256_bytes(&pk));
                own_latest_target = Some(UserEncryptionTarget {
                    user_id: own_user_id.to_owned(),
                    user_device_state_hash: synced.checkpoint.state_hash.clone(),
                    user_key_epoch: epoch,
                    key_fingerprint,
                    public_key: pk,
                });
            }
        }
        let _ = user_sk_map.insert(root_enc_fp, derived.keys.encapsulation_secret_key.clone());

        let author = ContainerMutationAuthor {
            organization_id: organization_id.to_owned(),
            signer_user_id: own_user_id.to_owned(),
            signer_device_id: format!("signing-key:{}", derived.signing_fingerprint),
            signer_public_key: derived.keys.signing_public_key.clone(),
            signer_secret_key: derived.keys.signing_secret_key.clone(),
        };
        let caller_keys = CallerUnwrapKeys {
            user_secret_keys_by_fingerprint: user_sk_map,
            group_secret_keys_by_epoch_id: StringMap::new(),
        };
        let mut executor =
            DefaultSyncLaneExecutor::new(author, caller_keys, DOCUMENTS_APP_KIND, own_peer_id);
        executor.register_synced_user_chain(&derived.keys.signing_public_key, &synced)?;
        if let Some(target) = own_latest_target {
            executor.register_user_target(target);
        }

        Ok(Self {
            executor,
            held_citations: HeldProjectionCitations::default(),
            own_epoch1_encryption_secret_key,
            own_latest_encryption_secret_key,
            principal_policy_snapshots: BTreeMap::new(),
            refreshed_user_chains: BTreeSet::new(),
            recovered_kek_history_containers: BTreeSet::new(),
        })
    }

    /// Converts executor's verified [`UserEncryptionTarget`]s into
    /// [`MemberEncryptionTarget`]s for admin/roster provisioning.
    #[must_use]
    pub(crate) fn member_encryption_targets(&self) -> BTreeMap<String, MemberEncryptionTarget> {
        self.executor
            .user_targets()
            .iter()
            .map(|(uid, target)| {
                (
                    uid.clone(),
                    MemberEncryptionTarget {
                        user_id: target.user_id.clone(),
                        user_device_state_hash: target.user_device_state_hash.clone(),
                        user_key_epoch: u64::from(target.user_key_epoch),
                        public_key: target.public_key.clone(),
                    },
                )
            })
            .collect()
    }

    /// Fetches and pins `user_id`'s root identity, verifies their device chain,
    /// and registers their latest encryption target + trusted writer signers.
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
        if self.executor.trusted_user_chain(user_id).is_some() {
            return Ok(());
        }
        self.sync_and_record_user_chain(storage, client, user_id, now_iso)
    }

    /// Ensures `user_id`'s chain is resolved, refreshing at most once per
    /// session when a canonical `device:<uuid>:<state_hash>` cites an unseen
    /// state hash.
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
        if self.executor.trusted_user_chain(user_id).is_none() {
            return self.sync_and_record_user_chain(storage, client, user_id, now_iso);
        }
        if let ArtifactSigner::Device { state_hash, .. } = parse_artifact_signer(device_id)
            && !self
                .executor
                .has_trusted_chain_state_hash(user_id, state_hash)
            && !self.refreshed_user_chains.contains(user_id)
        {
            self.sync_and_record_user_chain(storage, client, user_id, now_iso)?;
            let _ = self.refreshed_user_chains.insert(user_id.to_owned());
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
        self.executor
            .register_synced_user_chain(&sign_pk, &synced)?;
        Ok(())
    }

    /// Resolves a signer's ML-DSA-87 public key strictly through pinned root
    /// identities and verified device chains.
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
        &self,
        user_id: &str,
        device_id: &str,
        key_fp: &str,
    ) -> Option<Vec<u8>> {
        let key_id = WriterKeyIdentity::new(user_id, device_id, key_fp);
        if let Some(pk) = self.executor.signer_public_keys().get(&key_id) {
            return Some(pk.clone());
        }
        if parse_artifact_signer(device_id) == ArtifactSigner::Root
            && let Some((root_fp, root_pk)) = self.executor.trusted_root_signer(user_id)
            && root_fp == key_fp
        {
            return Some(root_pk.to_vec());
        }
        None
    }
}
