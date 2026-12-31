//! Shared CLI sync session wrapping [`DefaultSyncLaneExecutor`] and
//! [`HeldProjectionCitations`] for `ls`, `backup`, `restore-*`, `export-*`,
//! `seed`, and `verify-seed`.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, get_trusted_user_identity_pin,
};
use tearleads_client::repos::org_identity_pins::get_org_observed_identity_pin;
use tearleads_core::canonical::{ArtifactSigner, StringMap, parse_artifact_signer};
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_engine::admin::policy_types::{
    CurrentPrincipalPolicySnapshot, MemberEncryptionTarget,
};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::auth::fetch_and_pin_user_identity_for_org;
use tearleads_engine::sync::device_chain::{
    SyncUserDeviceChainParams, sync_user_device_chain_for_org,
};
use tearleads_engine::sync::document_loro_isolation::LoroWindowPolicy;
use tearleads_engine::sync::document_sync_wire::WriterKeyIdentity;
use tearleads_engine::sync::executor::{DefaultSyncLaneExecutor, OrgTrustScope};
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::mutations::{
    CallerUnwrapKeys, ContainerMutationAuthor, ContainerMutationContext,
};
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use zeroize::Zeroizing;

use crate::error::CliError;
use crate::io_ctx::DerivedIdentity;
use crate::online_sync_policy::{open_own_device_keys, pin_self_identity, sync_own_device_chain};

pub(crate) const DOCUMENTS_APP_KIND: &str = "documents";

/// Builds a [`ContainerMutationContext`] backed by an organization's
/// effective [`OrgTrustScope`] (global verified pins over org-observed pins).
#[must_use]
pub(crate) fn mutation_context_for_scope<'a>(
    executor: &'a DefaultSyncLaneExecutor,
    scope: &'a OrgTrustScope<'a>,
    now_iso: &'a str,
) -> ContainerMutationContext<'a> {
    ContainerMutationContext {
        author: executor.author(),
        caller_keys: executor.caller_keys(),
        user_targets: scope.user_targets.as_ref(),
        user_chain_histories: Some(scope.trusted_chain_histories.as_ref()),
        group_policies: executor.group_policies(),
        unread_groups: None,
        signer_public_keys: scope.signer_public_keys.as_ref(),
        signed_access_sink: None,
        now_iso,
    }
}

/// Parameters for [`CliSyncSession::bootstrap`].
#[derive(Clone, Copy)]
pub(crate) struct BootstrapSessionParams<'a> {
    pub(crate) derived: &'a DerivedIdentity,
    pub(crate) own_user_id: &'a str,
    pub(crate) organization_id: &'a str,
    pub(crate) own_peer_id: u64,
    pub(crate) now_iso: &'a str,
}

/// Signer coordinates for [`CliSyncSession::resolve_signer_key`].
#[derive(Clone, Copy)]
pub(crate) struct SignerKeyQuery<'a> {
    pub(crate) organization_id: &'a str,
    pub(crate) user_id: &'a str,
    pub(crate) device_id: &'a str,
    pub(crate) key_fp: &'a str,
}

impl<'a> SignerKeyQuery<'a> {
    #[must_use]
    pub(crate) const fn new(
        organization_id: &'a str,
        user_id: &'a str,
        device_id: &'a str,
        key_fp: &'a str,
    ) -> Self {
        Self {
            organization_id,
            user_id,
            device_id,
            key_fp,
        }
    }
}

/// Verified CLI sync session backed by the shared [`DefaultSyncLaneExecutor`].
pub(crate) struct CliSyncSession {
    pub(crate) executor: DefaultSyncLaneExecutor,
    pub(crate) held_citations: HeldProjectionCitations,
    pub(crate) own_epoch1_encryption_secret_key: Option<Zeroizing<Vec<u8>>>,
    pub(crate) own_latest_encryption_secret_key: Option<Zeroizing<Vec<u8>>>,
    pub(crate) principal_policy_snapshots:
        BTreeMap<(String, String), CurrentPrincipalPolicySnapshot>,
    pub(crate) verified_policy_bundles: BTreeMap<(String, String), Value>,
    refreshed_user_chains: BTreeSet<(String, String)>,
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

const UNTRUSTED_SIGNER_PREFIX: &str = "untrusted or unknown signer key for user ";

/// Extracts the user ID from a [`SyncError::Crypto`] returned by
/// [`CliSyncSession::resolve_signer_key`].
#[must_use]
pub(crate) fn untrusted_signer_user_id(err: &SyncError) -> Option<&str> {
    let SyncError::Crypto(message) = err else {
        return None;
    };
    message
        .strip_prefix(UNTRUSTED_SIGNER_PREFIX)?
        .split(" device ")
        .next()
        .filter(|s| !s.is_empty())
}

impl CliSyncSession {
    /// Empty session with no trusted signers or keys, for unit tests.
    #[cfg(test)]
    pub(crate) fn empty_for_test() -> Self {
        Self {
            executor: DefaultSyncLaneExecutor::new(
                ContainerMutationAuthor {
                    organization_id: String::new(),
                    signer_user_id: "00000000-0000-4000-8000-000000000000".to_owned(),
                    signer_device_id: "root".to_owned(),
                    signer_public_key: Vec::new(),
                    signer_secret_key: Zeroizing::new(Vec::new()),
                },
                CallerUnwrapKeys::default(),
                DOCUMENTS_APP_KIND,
                1,
            )
            .with_loro_window_policy(LoroWindowPolicy::Disabled),
            held_citations: HeldProjectionCitations::default(),
            own_epoch1_encryption_secret_key: None,
            own_latest_encryption_secret_key: None,
            principal_policy_snapshots: BTreeMap::new(),
            verified_policy_bundles: BTreeMap::new(),
            refreshed_user_chains: BTreeSet::new(),
            recovered_kek_history_containers: BTreeSet::new(),
        }
    }

    /// Pins the authenticated user's root keys, verifies their device chain,
    /// recovers every user key epoch (`1..=head`) via the root recovery envelope,
    /// and initializes [`DefaultSyncLaneExecutor`].
    pub(crate) fn bootstrap<S, H, K, C>(
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        crypto: &C,
        params: BootstrapSessionParams<'_>,
    ) -> Result<Self, CliError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        C: BulkCryptoPort + ?Sized,
    {
        let root_enc_fp = pin_self_identity(
            storage,
            client.api_origin(),
            params.own_user_id,
            params.derived,
            params.now_iso,
        )?;
        let synced = sync_own_device_chain(
            storage,
            client,
            params.derived,
            params.own_user_id,
            params.now_iso,
        )?;

        let mut user_sk_map = StringMap::new();
        let opened = open_own_device_keys(
            storage,
            client,
            crypto,
            params.derived,
            params.own_user_id,
            &synced,
            &mut user_sk_map,
        )?;
        let _ = user_sk_map.insert(
            root_enc_fp,
            params.derived.keys.encapsulation_secret_key.clone(),
        );

        let author = ContainerMutationAuthor {
            organization_id: params.organization_id.to_owned(),
            signer_user_id: params.own_user_id.to_owned(),
            signer_device_id: format!("signing-key:{}", params.derived.signing_fingerprint),
            signer_public_key: params.derived.keys.signing_public_key.clone(),
            signer_secret_key: params.derived.keys.signing_secret_key.clone(),
        };
        let mut executor = DefaultSyncLaneExecutor::new(
            author,
            CallerUnwrapKeys {
                user_secret_keys_by_fingerprint: user_sk_map,
                group_secret_keys_by_epoch_id: StringMap::new(),
            },
            DOCUMENTS_APP_KIND,
            params.own_peer_id,
        )
        .with_loro_window_policy(LoroWindowPolicy::Disabled);
        executor.set_transparency_manifest(client.transparency_manifest().cloned());
        executor.register_synced_user_chain(&params.derived.keys.signing_public_key, &synced)?;
        if let Some(target) = opened.latest_target {
            executor.register_user_target(target);
        }

        Ok(Self {
            executor,
            held_citations: HeldProjectionCitations::default(),
            own_epoch1_encryption_secret_key: opened.epoch1_secret_key,
            own_latest_encryption_secret_key: opened.latest_secret_key,
            principal_policy_snapshots: BTreeMap::new(),
            verified_policy_bundles: BTreeMap::new(),
            refreshed_user_chains: BTreeSet::new(),
            recovered_kek_history_containers: BTreeSet::new(),
        })
    }

    /// Converts executor's verified [`UserEncryptionTarget`]s for
    /// `organization_id` into [`MemberEncryptionTarget`]s for admin/roster provisioning.
    #[must_use]
    pub(crate) fn member_encryption_targets(
        &self,
        organization_id: &str,
    ) -> StringMap<MemberEncryptionTarget> {
        let org_opt = (!organization_id.is_empty()).then_some(organization_id);
        StringMap::from_pairs(self.executor.user_targets_for_org(org_opt).iter().map(
            |(uid, target)| {
                (
                    uid.clone(),
                    MemberEncryptionTarget {
                        user_id: target.user_id.clone(),
                        user_device_state_hash: target.user_device_state_hash.clone(),
                        user_key_epoch: u64::from(target.user_key_epoch),
                        public_key: target.public_key.clone(),
                    },
                )
            },
        ))
    }

    /// Unconditionally refreshes `user_id`'s verified device chain from the API
    /// (for example after another device pairs concurrently during a long CLI run),
    /// clearing the automatic signer-refresh gate for `(organization_id, user_id)`
    /// when the verified chain head advances so later devices in the same run can
    /// also refresh cleanly.
    pub(crate) fn refresh_user_chain<S, H, K>(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        organization_id: &str,
        user_id: &str,
        now_iso: &str,
    ) -> Result<(), CliError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
    {
        let org_opt = (!organization_id.is_empty()).then_some(organization_id);
        let before = self
            .executor
            .user_target_for_org(org_opt, user_id)
            .map(|t| t.user_device_state_hash.clone());
        self.sync_and_record_user_chain(storage, client, organization_id, user_id, now_iso)?;
        let after = self
            .executor
            .user_target_for_org(org_opt, user_id)
            .map(|t| t.user_device_state_hash.clone());
        if after != before {
            self.clear_signer_refresh_gate(organization_id, user_id);
        }
        Ok(())
    }

    /// Clears the automatic signer-chain refresh gate for `(organization_id, user_id)`
    /// after an explicit verified chain refresh advanced the user's device chain.
    pub(crate) fn clear_signer_refresh_gate(&mut self, organization_id: &str, user_id: &str) {
        let _ = self
            .refreshed_user_chains
            .remove(&(organization_id.to_owned(), user_id.to_owned()));
    }

    /// Fetches and pins `user_id`'s root identity (org-scoped when unverified),
    /// verifies their device chain, and registers their latest encryption target
    /// + trusted writer signers for `organization_id`.
    pub(crate) fn ensure_user_chain_resolved<S, H, K>(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        organization_id: &str,
        user_id: &str,
        now_iso: &str,
    ) -> Result<(), CliError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
    {
        let org_opt = (!organization_id.is_empty()).then_some(organization_id);
        if self
            .executor
            .trusted_user_chain_for_org(org_opt, user_id)
            .is_some()
        {
            return Ok(());
        }
        self.sync_and_record_user_chain(storage, client, organization_id, user_id, now_iso)
    }

    /// Ensures `user_id`'s chain is resolved for `organization_id`, refreshing
    /// at most once per `(organization_id, user_id)` in this session when a
    /// canonical `device:<uuid>:<state_hash>` cites an unseen state hash.
    pub(crate) fn ensure_signer_chain_current<S, H, K>(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        organization_id: &str,
        user_id: &str,
        device_id: &str,
        now_iso: &str,
    ) -> Result<(), CliError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
    {
        let org_opt = (!organization_id.is_empty()).then_some(organization_id);
        if self
            .executor
            .trusted_user_chain_for_org(org_opt, user_id)
            .is_none()
        {
            return self.sync_and_record_user_chain(
                storage,
                client,
                organization_id,
                user_id,
                now_iso,
            );
        }
        let refresh_key = (organization_id.to_owned(), user_id.to_owned());
        if let ArtifactSigner::Device { state_hash, .. } = parse_artifact_signer(device_id)
            && !self
                .executor
                .chain_histories_for_org(org_opt)
                .get(user_id)
                .is_some_and(|hist| hist.has_state_hash(state_hash))
            && !self.refreshed_user_chains.contains(&refresh_key)
        {
            self.sync_and_record_user_chain(storage, client, organization_id, user_id, now_iso)?;
            let _ = self.refreshed_user_chains.insert(refresh_key);
        }
        Ok(())
    }

    fn sync_and_record_user_chain<S, H, K>(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        organization_id: &str,
        user_id: &str,
        now_iso: &str,
    ) -> Result<(), CliError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
    {
        let org_opt = (!organization_id.is_empty()).then_some(organization_id);
        let (pin, is_global) =
            match get_trusted_user_identity_pin(storage, client.api_origin(), user_id)? {
                Some(existing) => (existing, true),
                None => match org_opt
                    .map(|org| {
                        get_org_observed_identity_pin(storage, client.api_origin(), org, user_id)
                    })
                    .transpose()?
                    .flatten()
                {
                    Some(existing) => (existing, false),
                    None => (
                        fetch_and_pin_user_identity_for_org(
                            storage,
                            client,
                            org_opt,
                            user_id,
                            IdentityPinProvenance::Observed,
                            now_iso,
                        )?,
                        org_opt.is_none(),
                    ),
                },
            };
        let sign_pk = decode_canonical_base64(&pin.signing_public_key).ok_or_else(|| {
            SyncError::Crypto("pinned user signing public key invalid base64".to_owned())
        })?;
        let enc_pk = decode_canonical_base64(&pin.encapsulation_public_key).ok_or_else(|| {
            SyncError::Crypto("pinned user encapsulation key invalid base64".to_owned())
        })?;
        let synced = sync_user_device_chain_for_org(
            storage,
            client,
            if is_global { None } else { org_opt },
            SyncUserDeviceChainParams {
                user_id,
                root_signing_public_key: &sign_pk,
                root_recovery_public_key: &enc_pk,
                starting_chain: None,
                now_iso,
            },
        )?;
        if is_global {
            self.executor.clear_org_observed_user(user_id);
            self.executor
                .register_synced_user_chain(&sign_pk, &synced)?;
        } else {
            self.executor
                .register_org_synced_user_chain(organization_id, &sign_pk, &synced)?;
        }
        Ok(())
    }

    /// Resolves a signer's ML-DSA-87 public key for `organization_id` strictly
    /// through pinned root identities and verified device chains.
    pub(crate) fn resolve_signer_key<S, H, K>(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        query: SignerKeyQuery<'_>,
        now_iso: &str,
    ) -> Result<Vec<u8>, CliError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
    {
        if let Some(pk) = self.lookup_cached_signer(query) {
            return Ok(pk);
        }
        self.ensure_signer_chain_current(
            storage,
            client,
            query.organization_id,
            query.user_id,
            query.device_id,
            now_iso,
        )?;
        self.lookup_cached_signer(query).ok_or_else(|| {
            CliError::Sync(SyncError::Crypto(format!(
                "{UNTRUSTED_SIGNER_PREFIX}{} device {}",
                query.user_id, query.device_id
            )))
        })
    }

    fn lookup_cached_signer(&self, query: SignerKeyQuery<'_>) -> Option<Vec<u8>> {
        let org_opt = (!query.organization_id.is_empty()).then_some(query.organization_id);
        let key_id = WriterKeyIdentity::new(query.user_id, query.device_id, query.key_fp);
        if let Some(pk) = self.executor.signers_for_org(org_opt).get(&key_id) {
            return Some(pk.clone());
        }
        if parse_artifact_signer(query.device_id) == ArtifactSigner::Root
            && let Some(hist) = self
                .executor
                .chain_histories_for_org(org_opt)
                .get(query.user_id)
        {
            let (root_fp, root_pk) = hist.root_signer();
            if root_fp == query.key_fp {
                return Some(root_pk.to_vec());
            }
        }
        None
    }
}
