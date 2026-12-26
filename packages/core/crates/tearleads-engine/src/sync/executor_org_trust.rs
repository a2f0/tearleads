//! Organization-scoped in-memory user identity trust (signing keys, device-chain
//! histories, verified chains, and encryption targets) for
//! [`super::DefaultSyncLaneExecutor`].
//!
//! Global verified identities (`SelfPin`, `Link`, or backup-restored global pins)
//! live directly on the executor and always take precedence across all
//! organizations. Unverified organization-observed identities live under
//! `org_user_trust[organization_id]` so a false identity in one organization can
//! neither block nor forge signatures inside any other organization.

use std::borrow::Cow;

use serde_json::Value;
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::device::progress::UserDeviceChain;
use zeroize::Zeroizing;

use super::DefaultSyncLaneExecutor;
use crate::sync::SyncError;
use crate::sync::device_chain::SyncedUserDeviceChain;
use crate::sync::document_sync_types::WriterKeyIdentity;
use crate::sync::executor_chains::{TrustedUserChainHistory, register_synced_chain_signers};
use crate::sync::mutations::author::{ContainerMutationAuthor, UserEncryptionTarget};
use crate::sync::mutations::workflows::ContainerMutationContext;
use crate::sync::people_with_newer_keys::AskedPeopleEvent;
use crate::sync::{WriterKeyMap, f64_to_u64, hex_lower};

#[derive(Clone, Default)]
pub(in crate::sync) struct ScopedUserTrust {
    pub(in crate::sync) signer_public_keys: WriterKeyMap,
    pub(in crate::sync) trusted_chain_histories: StringMap<TrustedUserChainHistory>,
    pub(in crate::sync) trusted_user_chains: StringMap<UserDeviceChain>,
    pub(in crate::sync) user_targets: StringMap<UserEncryptionTarget>,
}

/// Effective trust maps for one organization (global verified trust merged over
/// that organization's observed trust).
pub struct OrgTrustScope<'a> {
    /// Effective writer/policy signing keys for the organization.
    pub signer_public_keys: Cow<'a, WriterKeyMap>,
    /// Effective verified device-chain histories for the organization.
    pub trusted_chain_histories: Cow<'a, StringMap<TrustedUserChainHistory>>,
    /// Effective user encryption targets for the organization.
    pub user_targets: Cow<'a, StringMap<UserEncryptionTarget>>,
}

impl std::fmt::Debug for OrgTrustScope<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OrgTrustScope")
            .field("signers", &self.signer_public_keys.len())
            .field("histories", &self.trusted_chain_histories.len())
            .field("targets", &self.user_targets.len())
            .finish()
    }
}

/// Inserts a verified [`SyncedUserDeviceChain`] and its latest encryption target
/// into one trust scope (global or per-organization).
#[inline(never)]
pub(super) fn insert_synced_chain_into(
    histories: &mut StringMap<TrustedUserChainHistory>,
    signers: &mut WriterKeyMap,
    chains: &mut StringMap<UserDeviceChain>,
    targets: &mut StringMap<UserEncryptionTarget>,
    root_signing_public_key: &[u8],
    synced: &SyncedUserDeviceChain,
) -> Result<(), SyncError> {
    register_synced_chain_signers(histories, signers, root_signing_public_key, synced)?;
    let _ = chains.insert(synced.chain.user_id.clone(), synced.chain.clone());
    if let Some(head_hash) = synced.chain.head_state_hash.as_deref() {
        if let Some(latest_ep) = synced.advance.opened_key_epochs.last()
            && let Some(pk) = tearleads_core::keying::base64::decode_canonical_base64(
                &latest_ep.user_encryption_public_key,
            )
            && pk.len() == tearleads_core::pqc::ML_KEM1024_PUBLIC_KEY_BYTES
            && hex_lower(&sha256_bytes(&pk)) == latest_ep.user_encryption_key_fingerprint
        {
            let key_epoch = f64_to_u64(latest_ep.key_epoch)
                .ok()
                .and_then(|v| u32::try_from(v).ok())
                .unwrap_or(1);
            let _ = targets.insert(
                synced.chain.user_id.clone(),
                UserEncryptionTarget {
                    user_id: synced.chain.user_id.clone(),
                    user_device_state_hash: head_hash.to_owned(),
                    user_key_epoch: key_epoch,
                    public_key: pk,
                    key_fingerprint: latest_ep.user_encryption_key_fingerprint.clone(),
                },
            );
        } else if let Some(existing) = targets.get_mut(&synced.chain.user_id) {
            head_hash.clone_into(&mut existing.user_device_state_hash);
        }
    }
    Ok(())
}

/// Injective map/set key scoping `user_id` to `organization_id` (or global `_`).
#[inline(never)]
pub(crate) fn scoped_user_key(organization_id: Option<&str>, user_id: &str) -> String {
    match organization_id.filter(|id| !id.is_empty()) {
        Some(org_id) => format!("{}:{org_id}:{user_id}", org_id.len()),
        None => format!("_:{user_id}"),
    }
}

/// Extracts the raw `user_id` from a key built by [`scoped_user_key`].
pub(crate) fn scoped_user_id(key: &str) -> &str {
    if let Some(uid) = key.strip_prefix("_:") {
        return uid;
    }
    if let Some((len_str, rest)) = key.split_once(':')
        && let Ok(org_len) = len_str.parse::<usize>()
        && let Some(uid) = rest.get(org_len..).and_then(|tail| tail.strip_prefix(':'))
    {
        return uid;
    }
    key
}

/// Extracts the owning `organizationId` from a container or deleted-container
/// projection strictly from its folder path / container fields (never `documentManifest`).
#[inline(never)]
pub(crate) fn container_projection_org_id(projection: &Value) -> Option<&str> {
    projection
        .get("path")
        .and_then(Value::as_array)
        .and_then(|path| path.last())
        .and_then(|entry| entry.pointer("/state/organizationId"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            projection
                .get("organizationId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
        })
        .or_else(|| {
            projection
                .pointer("/event/organizationId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
        })
}

/// Extracts the owning `organizationId` from a served container, document, or
/// deleted-container projection.
#[inline(never)]
pub(crate) fn projection_org_id(projection: &Value) -> Option<&str> {
    projection
        .pointer("/documentManifest/state/organizationId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| container_projection_org_id(projection))
}

impl DefaultSyncLaneExecutor {
    /// Removes any organization-scoped observed trust and refusal memory for
    /// `user_id` across every organization (e.g. after checking an identity link).
    #[inline(never)]
    pub fn clear_org_observed_user(&mut self, user_id: &str) {
        let mut evicted_any = false;
        for scope in self.org_user_trust.values_mut_unordered() {
            let before = scope.signer_public_keys.len();
            scope
                .signer_public_keys
                .retain(|id, _| id.writer_user_id != user_id);
            evicted_any |= scope.signer_public_keys.len() != before;
            evicted_any |= scope.trusted_chain_histories.remove(user_id).is_some();
            evicted_any |= scope.trusted_user_chains.remove(user_id).is_some();
            evicted_any |= scope.user_targets.remove(user_id).is_some();
        }
        if evicted_any || self.asked_people.has_any_refusal(user_id) {
            self.change_asked_people(AskedPeopleEvent::ClearUser(user_id.to_owned()));
        }
    }

    /// Evicts org-scoped observed trust and any global cached trust for `user_id`
    /// whose root key disagrees with `verified_root_signing_fp` (e.g. when a checked
    /// identity link replaces a legacy or backup-restored global `Observed` pin).
    #[inline(never)]
    pub fn clear_superseded_observed_user(
        &mut self,
        user_id: &str,
        verified_root_signing_fp: &str,
    ) {
        self.clear_org_observed_user(user_id);
        let global_mismatches = self.signer_public_keys.iter().any(|(id, _)| {
            id.writer_user_id == user_id
                && id.writer_device_id == "root"
                && id.writer_key_fingerprint != verified_root_signing_fp
        });
        if global_mismatches {
            self.signer_public_keys
                .retain(|id, _| id.writer_user_id != user_id);
            let _ = self.trusted_chain_histories.remove(user_id);
            let _ = self.trusted_user_chains.remove(user_id);
            let _ = self.user_targets.remove(user_id);
            self.change_asked_people(AskedPeopleEvent::ClearUser(user_id.to_owned()));
        }
    }

    /// Registers an organization-scoped observed signer key that stays isolated
    /// to `organization_id` unless superseded by a global pin.
    ///
    /// # Errors
    /// Returns [`SyncError::Crypto`] if `public_key` disagrees with `identity.writer_key_fingerprint`.
    #[inline(never)]
    pub fn register_org_trusted_signer_key(
        &mut self,
        organization_id: &str,
        identity: WriterKeyIdentity,
        public_key: Vec<u8>,
    ) -> Result<(), SyncError> {
        let actual_fp = hex_lower(&sha256_bytes(&public_key));
        if actual_fp != identity.writer_key_fingerprint {
            return Err(SyncError::Crypto(format!(
                "trusted signer public key fingerprint mismatch for {}/{}",
                identity.writer_user_id, identity.writer_device_id
            )));
        }
        if organization_id.is_empty() {
            let _ = self.signer_public_keys.insert(identity, public_key);
            return Ok(());
        }
        if let Some(scope) = self.org_user_trust.get_or_insert_default(organization_id) {
            let _ = scope.signer_public_keys.insert(identity, public_key);
        }
        Ok(())
    }

    /// Registers a verified device chain for an organization-scoped observed pin,
    /// isolating its signing keys, history, and encryption target to `organization_id`.
    ///
    /// # Errors
    /// Returns [`SyncError`] if keys mismatch or the chain rolls back / equivocates.
    #[inline(never)]
    pub fn register_org_synced_user_chain(
        &mut self,
        organization_id: &str,
        root_signing_public_key: &[u8],
        synced: &SyncedUserDeviceChain,
    ) -> Result<(), SyncError> {
        if organization_id.is_empty() {
            return self.register_synced_user_chain(root_signing_public_key, synced);
        }
        let Some(scope) = self.org_user_trust.get_or_insert_default(organization_id) else {
            return Ok(());
        };
        insert_synced_chain_into(
            &mut scope.trusted_chain_histories,
            &mut scope.signer_public_keys,
            &mut scope.trusted_user_chains,
            &mut scope.user_targets,
            root_signing_public_key,
            synced,
        )
    }

    /// Effective writer/policy signing keys for `organization_id`, with global
    /// verified keys taking precedence over organization-observed keys per user.
    #[inline(never)]
    #[must_use]
    pub fn signers_for_org(&self, organization_id: Option<&str>) -> Cow<'_, WriterKeyMap> {
        let Some(org_trust) = self
            .org_scope(organization_id)
            .filter(|scope| !scope.signer_public_keys.is_empty())
        else {
            return Cow::Borrowed(&self.signer_public_keys);
        };
        let mut global_users = StringSet::new();
        for (id, _) in &self.signer_public_keys {
            let _ = global_users.insert(id.writer_user_id.clone());
        }
        for uid in self.trusted_chain_histories.keys() {
            let _ = global_users.insert(uid.clone());
        }
        let mut merged = self.signer_public_keys.clone();
        for (id, pk) in &org_trust.signer_public_keys {
            if !global_users.contains(id.writer_user_id.as_str()) {
                let _ = merged.insert(id.clone(), pk.clone());
            }
        }
        Cow::Owned(merged)
    }

    fn org_scope(&self, organization_id: Option<&str>) -> Option<&ScopedUserTrust> {
        organization_id
            .filter(|id| !id.is_empty())
            .and_then(|id| self.org_user_trust.get(id))
    }

    #[inline(never)]
    fn merge_org_map<'a, V: Clone>(
        global: &'a StringMap<V>,
        org: Option<&StringMap<V>>,
    ) -> Cow<'a, StringMap<V>> {
        let Some(org_map) = org.filter(|m| !m.is_empty()) else {
            return Cow::Borrowed(global);
        };
        let mut merged = org_map.clone();
        for (uid, val) in global {
            let _ = merged.insert(uid.clone(), val.clone());
        }
        Cow::Owned(merged)
    }

    fn lookup_org_map<'a, V>(
        &'a self,
        organization_id: Option<&str>,
        global: &'a StringMap<V>,
        org_field: fn(&ScopedUserTrust) -> &StringMap<V>,
        user_id: &str,
    ) -> Option<&'a V> {
        global.get(user_id).or_else(|| {
            self.org_scope(organization_id)
                .and_then(|s| org_field(s).get(user_id))
        })
    }

    /// Effective verified device-chain histories for `organization_id`, with
    /// global verified histories taking precedence per user.
    #[must_use]
    pub fn chain_histories_for_org(
        &self,
        organization_id: Option<&str>,
    ) -> Cow<'_, StringMap<TrustedUserChainHistory>> {
        let org = self
            .org_scope(organization_id)
            .map(|s| &s.trusted_chain_histories);
        Self::merge_org_map(&self.trusted_chain_histories, org)
    }

    /// Effective verified device-chain snapshot for `user_id` inside `organization_id`.
    #[must_use]
    pub fn trusted_user_chain_for_org(
        &self,
        organization_id: Option<&str>,
        user_id: &str,
    ) -> Option<&UserDeviceChain> {
        self.lookup_org_map(
            organization_id,
            &self.trusted_user_chains,
            |s| &s.trusted_user_chains,
            user_id,
        )
    }

    /// Effective verified device-chain snapshots for `organization_id`.
    #[must_use]
    pub fn trusted_user_chains_for_org(
        &self,
        organization_id: Option<&str>,
    ) -> Cow<'_, StringMap<UserDeviceChain>> {
        let org = self
            .org_scope(organization_id)
            .map(|s| &s.trusted_user_chains);
        Self::merge_org_map(&self.trusted_user_chains, org)
    }

    /// Effective user encryption target for `user_id` inside `organization_id`.
    #[must_use]
    pub fn user_target_for_org(
        &self,
        organization_id: Option<&str>,
        user_id: &str,
    ) -> Option<&UserEncryptionTarget> {
        self.lookup_org_map(
            organization_id,
            &self.user_targets,
            |s| &s.user_targets,
            user_id,
        )
    }

    /// Effective user encryption targets for `organization_id`.
    #[must_use]
    pub fn user_targets_for_org(
        &self,
        organization_id: Option<&str>,
    ) -> Cow<'_, StringMap<UserEncryptionTarget>> {
        let org = self.org_scope(organization_id).map(|s| &s.user_targets);
        Self::merge_org_map(&self.user_targets, org)
    }

    /// Snapshots all effective user trust maps for `organization_id`.
    #[inline(never)]
    #[must_use]
    pub fn trust_scope_for_org(&self, organization_id: Option<&str>) -> OrgTrustScope<'_> {
        OrgTrustScope {
            signer_public_keys: self.signers_for_org(organization_id),
            trusted_chain_histories: self.chain_histories_for_org(organization_id),
            user_targets: self.user_targets_for_org(organization_id),
        }
    }

    /// Runs `f` with an organization-scoped [`ContainerMutationContext`] and
    /// mutable access to `known_container_keks` without cloning cached keys.
    pub(in crate::sync) fn with_org_mutation_context<T>(
        &mut self,
        author: &ContainerMutationAuthor,
        now_iso: &str,
        f: impl FnOnce(&ContainerMutationContext<'_>, &mut StringMap<Zeroizing<[u8; 32]>>) -> T,
    ) -> T {
        let mut known_keks = std::mem::take(&mut self.known_container_keks);
        let result = {
            let scope = self.trust_scope_for_org(Some(&author.organization_id));
            let ctx = ContainerMutationContext {
                author,
                caller_keys: &self.caller_keys,
                user_targets: scope.user_targets.as_ref(),
                user_chain_histories: Some(scope.trusted_chain_histories.as_ref()),
                group_policies: &self.group_policies,
                unread_groups: None,
                signer_public_keys: scope.signer_public_keys.as_ref(),
                now_iso,
            };
            f(&ctx, &mut known_keks)
        };
        self.known_container_keks = known_keks;
        result
    }

    /// Drops any kept key-look chains behind `reasons` or this session's
    /// effective chains for `organization_id`.
    #[inline(never)]
    pub fn evict_stale_key_look_chains_for_org(
        &mut self,
        organization_id: &str,
        reasons: &StringSet,
    ) {
        let chains = self
            .trusted_user_chains_for_org(Some(organization_id))
            .into_owned();
        self.unfinished_key_look.drop_older_chains(reasons, &chains);
    }

    #[inline(never)]
    pub(in crate::sync) fn carry_over_org_user_trust_from(&mut self, prev: &Self) {
        for (org_id, prev_scope) in &prev.org_user_trust {
            let Some(cur_scope) = self.org_user_trust.get_or_insert_default(org_id) else {
                continue;
            };
            for (uid, hist) in &prev_scope.trusted_chain_histories {
                if self.trusted_chain_histories.contains_key(uid) {
                    continue;
                }
                if let Some(prev_chain) = prev_scope.trusted_user_chains.get(uid) {
                    let keep_newer = cur_scope
                        .trusted_chain_histories
                        .get(uid)
                        .is_some_and(|cur| cur.head_version() > hist.head_version());
                    if !keep_newer {
                        let _ = cur_scope
                            .trusted_chain_histories
                            .insert(uid.clone(), hist.clone());
                        let _ = cur_scope
                            .trusted_user_chains
                            .insert(uid.clone(), prev_chain.clone());
                        if let Some(key) = prev_scope.user_targets.get(uid)
                            && cur_scope
                                .user_targets
                                .get(uid)
                                .is_none_or(|own| own.user_key_epoch < key.user_key_epoch)
                        {
                            let _ = cur_scope.user_targets.insert(uid.clone(), key.clone());
                        }
                    }
                } else if !cur_scope.trusted_chain_histories.contains_key(uid) {
                    let _ = cur_scope
                        .trusted_chain_histories
                        .insert(uid.clone(), hist.clone());
                }
            }
            for (id, pk) in &prev_scope.signer_public_keys {
                if !self
                    .trusted_chain_histories
                    .contains_key(&id.writer_user_id)
                    && !cur_scope.signer_public_keys.contains_key(id)
                {
                    let _ = cur_scope.signer_public_keys.insert(id.clone(), pk.clone());
                }
            }
        }
    }
}
