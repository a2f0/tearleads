//! Per-organization observed user trust for [`super::DefaultSyncLaneExecutor`].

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
use crate::sync::executor_types::SignedAccessSideEffects;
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

/// Effective trust maps for one organization.
#[derive(Debug)]
pub struct OrgTrustScope<'a> {
    /// Effective writer/policy signing keys for the organization.
    pub signer_public_keys: Cow<'a, WriterKeyMap>,
    /// Effective verified device-chain histories for the organization.
    pub trusted_chain_histories: Cow<'a, StringMap<TrustedUserChainHistory>>,
    /// Effective user encryption targets for the organization.
    pub user_targets: Cow<'a, StringMap<UserEncryptionTarget>>,
}

/// Inserts a verified [`SyncedUserDeviceChain`] and its latest encryption target.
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

fn non_empty_str(v: &Value) -> Option<&str> {
    v.as_str().filter(|s| !s.is_empty())
}

/// Extracts `organizationId` strictly from container path/fields (never `documentManifest`).
#[inline(never)]
pub(crate) fn container_projection_org_id(projection: &Value) -> Option<&str> {
    projection
        .get("path")
        .and_then(Value::as_array)
        .and_then(|path| path.last())
        .and_then(|entry| entry.pointer("/state/organizationId"))
        .and_then(non_empty_str)
        .or_else(|| projection.get("organizationId").and_then(non_empty_str))
        .or_else(|| {
            projection
                .pointer("/event/organizationId")
                .and_then(non_empty_str)
        })
}

/// Extracts `organizationId` from a served container, document, or deletion projection.
#[inline(never)]
pub(crate) fn projection_org_id(projection: &Value) -> Option<&str> {
    projection
        .pointer("/documentManifest/state/organizationId")
        .and_then(non_empty_str)
        .or_else(|| container_projection_org_id(projection))
}

fn evict_user_from_maps(
    signers: &mut WriterKeyMap,
    histories: &mut StringMap<TrustedUserChainHistory>,
    chains: &mut StringMap<UserDeviceChain>,
    targets: &mut StringMap<UserEncryptionTarget>,
    user_id: &str,
) -> bool {
    let before = signers.len();
    signers.retain(|id, _| id.writer_user_id != user_id);
    (signers.len() != before)
        | histories.remove(user_id).is_some()
        | chains.remove(user_id).is_some()
        | targets.remove(user_id).is_some()
}

type KekCache = StringMap<Zeroizing<[u8; 32]>>;

impl ScopedUserTrust {
    fn evict_user(&mut self, user_id: &str) -> bool {
        evict_user_from_maps(
            &mut self.signer_public_keys,
            &mut self.trusted_chain_histories,
            &mut self.trusted_user_chains,
            &mut self.user_targets,
            user_id,
        )
    }
}

impl DefaultSyncLaneExecutor {
    /// Removes org-scoped observed trust and refusal memory for `user_id` across all orgs.
    #[inline(never)]
    pub fn clear_org_observed_user(&mut self, user_id: &str) {
        let _ = self.evict_org_observed_user(user_id);
    }

    fn evict_org_observed_user(&mut self, user_id: &str) -> bool {
        let mut evicted_any = self.unfinished_key_look.evict_user(user_id, None);
        for s in self.org_user_trust.values_mut_unordered() {
            evicted_any |= s.evict_user(user_id);
        }
        if evicted_any || self.asked_people.has_any_refusal(user_id) {
            self.change_asked_people(AskedPeopleEvent::ClearUser(user_id.to_owned()));
        }
        evicted_any
    }

    /// Evicts org-scoped observed trust, cached key-look chains, and conflicting
    /// global observed trust for `user_id` (and any user bound to
    /// `verified_root_signing_fp`), clearing cached projections when anything is evicted.
    #[inline(never)]
    pub fn clear_superseded_observed_user(
        &mut self,
        user_id: &str,
        verified_root_signing_fp: &str,
    ) {
        let mut evicted_any = self
            .unfinished_key_look
            .evict_user(user_id, Some(verified_root_signing_fp));
        evicted_any |= self.evict_org_observed_user(user_id);
        let mut aliased = Vec::new();
        for s in self.org_user_trust.values_mut_unordered() {
            for (id, _) in &s.signer_public_keys {
                if id.writer_user_id != user_id
                    && id.writer_key_fingerprint == verified_root_signing_fp
                {
                    aliased.push(id.writer_user_id.clone());
                }
            }
        }
        for other in aliased {
            evicted_any |= self.evict_org_observed_user(&other);
        }
        let mut global_evict = Vec::new();
        for (id, _) in &self.signer_public_keys {
            if id.writer_device_id == "root"
                && (id.writer_user_id == user_id)
                    != (id.writer_key_fingerprint == verified_root_signing_fp)
            {
                global_evict.push(id.writer_user_id.clone());
            }
        }
        for uid in global_evict {
            if evict_user_from_maps(
                &mut self.signer_public_keys,
                &mut self.trusted_chain_histories,
                &mut self.trusted_user_chains,
                &mut self.user_targets,
                &uid,
            ) {
                evicted_any = true;
                self.change_asked_people(AskedPeopleEvent::ClearUser(uid));
            }
        }
        if evicted_any {
            self.clear_prefetched_doc_caches();
        }
    }

    /// Registers an org-scoped observed signer key (overridden by global pins).
    ///
    /// # Errors
    /// Returns [`SyncError::Crypto`] on fingerprint mismatch.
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

    /// Registers a verified device chain for an org-scoped observed pin.
    ///
    /// # Errors
    /// Returns [`SyncError`] on key mismatch, rollback, or equivocation.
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

    /// Effective writer/policy signing keys for `organization_id` (global wins).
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

    /// Effective verified device-chain histories for `organization_id` (global wins).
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
        self.trusted_user_chains.get(user_id).or_else(|| {
            self.org_scope(organization_id)
                .and_then(|s| s.trusted_user_chains.get(user_id))
        })
    }

    /// Device-chain snapshot strictly within `scope_org`, only if its history is held there too.
    #[must_use]
    pub fn trusted_user_chain_in_exact_scope(
        &self,
        scope_org: Option<&str>,
        user_id: &str,
    ) -> Option<&UserDeviceChain> {
        let (h, c) = if scope_org.is_some_and(|id| !id.is_empty()) {
            let s = self.org_scope(scope_org)?;
            (&s.trusted_chain_histories, &s.trusted_user_chains)
        } else {
            (&self.trusted_chain_histories, &self.trusted_user_chains)
        };
        c.get(user_id).filter(|_| h.contains_key(user_id))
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
        self.user_targets.get(user_id).or_else(|| {
            self.org_scope(organization_id)
                .and_then(|s| s.user_targets.get(user_id))
        })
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

    #[inline(never)]
    fn run_org_mutation_context(
        &mut self,
        author: &ContainerMutationAuthor,
        now_iso: &str,
        run: &mut dyn FnMut(&ContainerMutationContext<'_>, &mut KekCache),
    ) {
        let mut known_keks = std::mem::take(&mut self.known_container_keks);
        let sink = std::cell::RefCell::new(SignedAccessSideEffects::default());
        let scope = self.trust_scope_for_org(Some(&author.organization_id));
        let ctx = ContainerMutationContext {
            author,
            caller_keys: &self.caller_keys,
            user_targets: scope.user_targets.as_ref(),
            user_chain_histories: Some(scope.trusted_chain_histories.as_ref()),
            group_policies: &self.group_policies,
            unread_groups: None,
            signer_public_keys: scope.signer_public_keys.as_ref(),
            signed_access_sink: Some(&sink),
            now_iso,
        };
        run(&ctx, &mut known_keks);
        drop(scope);
        self.record_signed_access_side_effects(sink.into_inner());
        self.known_container_keks = known_keks;
    }

    /// Runs `f` with an org-scoped [`ContainerMutationContext`] and mutable cached KEKs.
    pub(in crate::sync) fn with_org_mutation_context<T>(
        &mut self,
        author: &ContainerMutationAuthor,
        now_iso: &str,
        f: impl FnOnce(&ContainerMutationContext<'_>, &mut KekCache) -> Result<T, SyncError>,
    ) -> Result<T, SyncError> {
        let mut f = Some(f);
        let mut out = Err(SyncError::protocol("org mutation context did not run"));
        self.run_org_mutation_context(author, now_iso, &mut |ctx, keks| {
            if let Some(run) = f.take() {
                out = run(ctx, keks);
            }
        });
        out
    }

    /// Drops kept key-look chains behind `reasons` or `organization_id`'s effective chains.
    #[inline(never)]
    pub fn evict_stale_key_look_chains_for_org(
        &mut self,
        organization_id: &str,
        reasons: &StringSet,
    ) {
        let org = self
            .org_user_trust
            .get(organization_id)
            .map(|s| &s.trusted_user_chains);
        let chains = Self::merge_org_map(&self.trusted_user_chains, org);
        self.unfinished_key_look.drop_older_chains(reasons, &chains);
    }
    #[inline(never)]
    pub(in crate::sync) fn carry_over_org_user_trust_from(&mut self, prev: &Self) {
        for (org_id, prev_scope) in &prev.org_user_trust {
            let Some(cur) = self.org_user_trust.get_or_insert_default(org_id) else {
                continue;
            };
            crate::sync::executor_chains::carry_over_user_trust_maps(
                &mut cur.trusted_chain_histories,
                &mut cur.trusted_user_chains,
                &mut cur.user_targets,
                &mut cur.signer_public_keys,
                &prev_scope.trusted_chain_histories,
                &prev_scope.trusted_user_chains,
                &prev_scope.user_targets,
                &prev_scope.signer_public_keys,
                Some(&self.trusted_chain_histories),
            );
        }
    }
}
