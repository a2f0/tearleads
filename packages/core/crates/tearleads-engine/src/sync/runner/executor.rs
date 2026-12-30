//! Production [`SyncLaneExecutor`] implementation (`DefaultSyncLaneExecutor`)
//! driving real cryptographic projection verification, container KEK & document
//! DEK recovery, document push/pull/conflict/rebase sync, encrypted attachment v2
//! upload/bind/detach/hydration, document creation, and document purge against
//! real Tearleads APIs over target-neutral I/O ports.

use std::fmt;

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::subsystems::documents::RemovedSlotDetachState;
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::keying::device::progress::UserDeviceChain;
use zeroize::Zeroizing;

#[path = "executor_org_trust.rs"]
mod org_trust;
pub use org_trust::OrgTrustScope;
use org_trust::{ScopedUserTrust, insert_synced_chain_into};
pub(crate) use org_trust::{
    container_projection_org_id, projection_org_id, scoped_user_id, scoped_user_key,
};

use crate::admin::member_key_look::UnfinishedKeyLook;
use crate::sync::SyncError;
use crate::sync::documents::document_sync_types::{DocumentSyncResponseWire, WriterKeyIdentity};
use crate::sync::mutations::author::{
    ContainerMutationAuthor, GroupPrincipalPolicyRef, UserEncryptionTarget,
};
use crate::sync::mutations::workflows::ContainerMutationContext;
use crate::sync::mutations::wraps::CallerUnwrapKeys;
pub use crate::sync::runner::executor_cache_eviction::PinnedProjections;
use crate::sync::runner::executor_chains::{
    TrustedUserChainHistory, register_chain_snapshot_signers,
};
pub use crate::sync::runner::executor_doc_promote::LocalDocumentPromoteOutcome;
use crate::sync::runner::executor_doc_pull::resolve_document_peer_id_with_seed;
pub use crate::sync::runner::executor_types::{
    CreatedDocumentResult, SignedAccessSideEffects, SyncExecutorStats, VerifiedContainerProjection,
};
use crate::sync::trust::device_chain::SyncedUserDeviceChain;
use crate::sync::trust::people_with_newer_keys::{AskedPeople, KeptFolderKeys};
pub use crate::sync::trust::people_with_newer_keys::{
    MAX_HINTED_USER_KEY_EPOCHS, insert_hinted_user_key_epoch,
};

/// Production [`SyncLaneExecutor`] implementing cryptographically verified
/// container, document, and attachment synchronization without any synthetic
/// trust plane.
#[derive(Clone)]
pub struct DefaultSyncLaneExecutor {
    pub(in crate::sync) author: ContainerMutationAuthor,
    pub(in crate::sync) caller_keys: CallerUnwrapKeys,
    pub(in crate::sync) default_app_kind: String,
    peer_id: u64,
    runtime_peer_seed: Option<Zeroizing<String>>,
    pub(in crate::sync) signer_public_keys: crate::sync::WriterKeyMap,
    pub(in crate::sync) trusted_chain_histories: StringMap<TrustedUserChainHistory>,
    pub(in crate::sync) trusted_user_chains: StringMap<UserDeviceChain>,
    pub(in crate::sync) user_targets: StringMap<UserEncryptionTarget>,
    pub(in crate::sync) org_user_trust: StringMap<ScopedUserTrust>,
    pub(in crate::sync) group_policies: StringMap<GroupPrincipalPolicyRef>,
    pub(in crate::sync) known_container_keks: StringMap<Zeroizing<[u8; 32]>>,
    recovered_kek_log_epochs: StringMap<u32>,
    pub(in crate::sync) removed_slot_states: StringMap<StringMap<RemovedSlotDetachState>>,
    rejected_served_bindings: StringSet,
    pub(in crate::sync) repair_check_documents: StringSet,
    pub(in crate::sync) repair_retry_documents: StringSet,
    pub(in crate::sync) prefetched_doc_projections: StringMap<Value>,
    pub(in crate::sync) verified_doc_projections: StringMap<Value>,
    pub(in crate::sync) verified_container_projections: StringMap<Value>,
    pub(in crate::sync) prefetched_doc_pulls:
        StringMap<(Option<String>, u32, DocumentSyncResponseWire)>,
    pub(in crate::sync) projection_cache_state:
        crate::sync::runner::executor_caches::ProjectionCacheState,
    unfinished_key_look: UnfinishedKeyLook,
    pub(in crate::sync) kept_folder_keys: KeptFolderKeys,
    pub(in crate::sync) asked_people: AskedPeople,
    pub(in crate::sync) hinted_user_key_epochs: StringMap<u32>,
    pub(in crate::sync) loro_lifetime:
        crate::sync::documents::document_loro_isolation::LoroLifetimeState,
    pub(in crate::sync) signed_access_side_effects: SignedAccessSideEffects,
    stats: SyncExecutorStats,
}

impl fmt::Debug for DefaultSyncLaneExecutor {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DefaultSyncLaneExecutor")
            .field("author", &self.author)
            .field("default_app_kind", &self.default_app_kind)
            .field("peer_id", &self.peer_id)
            .field("trusted_signers", &self.signer_public_keys.len())
            .field("trusted_chains", &self.trusted_user_chains.len())
            .field("known_keks", &self.known_container_keks.len())
            .field("stats", &self.stats)
            .finish_non_exhaustive()
    }
}

impl DefaultSyncLaneExecutor {
    /// Constructs a production [`DefaultSyncLaneExecutor`], automatically
    /// registering the local `author`'s ML-DSA-87 public key as a trusted signer.
    #[must_use]
    pub fn new(
        author: ContainerMutationAuthor,
        caller_keys: CallerUnwrapKeys,
        default_app_kind: impl Into<String>,
        peer_id: u64,
    ) -> Self {
        Self::new_inner(author, caller_keys, default_app_kind.into(), peer_id)
    }

    #[inline(never)]
    fn new_inner(
        author: ContainerMutationAuthor,
        caller_keys: CallerUnwrapKeys,
        default_app_kind: String,
        peer_id: u64,
    ) -> Self {
        let mut signer_public_keys = crate::sync::WriterKeyMap::new();
        let own_fp = author.signer_key_fingerprint();
        let _ = signer_public_keys.insert(
            WriterKeyIdentity::new(&author.signer_user_id, &author.signer_device_id, &own_fp),
            author.signer_public_key.clone(),
        );
        Self {
            author,
            caller_keys,
            default_app_kind,
            peer_id,
            runtime_peer_seed: None,
            signer_public_keys,
            trusted_chain_histories: StringMap::new(),
            trusted_user_chains: StringMap::new(),
            user_targets: StringMap::new(),
            org_user_trust: StringMap::new(),
            group_policies: StringMap::new(),
            known_container_keks: StringMap::new(),
            recovered_kek_log_epochs: StringMap::new(),
            removed_slot_states: StringMap::new(),
            rejected_served_bindings: StringSet::new(),
            repair_check_documents: StringSet::new(),
            repair_retry_documents: StringSet::new(),
            prefetched_doc_projections: StringMap::new(),
            verified_doc_projections: StringMap::new(),
            verified_container_projections: StringMap::new(),
            prefetched_doc_pulls: StringMap::new(),
            projection_cache_state:
                crate::sync::runner::executor_caches::ProjectionCacheState::default(),
            unfinished_key_look: UnfinishedKeyLook::default(),
            kept_folder_keys: KeptFolderKeys::default(),
            asked_people: AskedPeople::default(),
            hinted_user_key_epochs: StringMap::new(),
            loro_lifetime:
                crate::sync::documents::document_loro_isolation::LoroLifetimeState::default(),
            signed_access_side_effects: SignedAccessSideEffects::default(),
            stats: SyncExecutorStats::default(),
        }
    }

    /// Registers one trusted `(userId, deviceId, keyFingerprint) -> publicKey` binding,
    /// verifying that the SHA-256 fingerprint of `public_key` matches `identity`.
    /// Note: later calls to [`Self::register_synced_user_chain`] or
    /// [`Self::register_trusted_user_chain`] for the same `user_id` atomically replace
    /// all trusted signers for that user so revoked device keys cannot linger.
    ///
    /// # Errors
    /// Returns [`SyncError::Crypto`] if `public_key` disagrees with `identity.writer_key_fingerprint`.
    pub fn register_trusted_signer_key(
        &mut self,
        identity: WriterKeyIdentity,
        public_key: Vec<u8>,
    ) -> Result<(), SyncError> {
        self.register_org_trusted_signer_key("", identity, public_key)
    }

    /// The look at an organization's member keys that this session has not finished.
    #[must_use]
    pub const fn unfinished_key_look(&self) -> &UnfinishedKeyLook {
        &self.unfinished_key_look
    }

    /// Like [`Self::unfinished_key_look`], to go on with it.
    pub const fn unfinished_key_look_mut(&mut self) -> &mut UnfinishedKeyLook {
        &mut self.unfinished_key_look
    }

    /// Registers a verified [`SyncedUserDeviceChain`] (preserving every verified
    /// historical head `(version -> stateHash)` and each device's `[added, removed)`
    /// activity window from [`tearleads_core::keying::device::progress::ChainAdvance`])
    /// and atomically rebuilds trusted signer entries for `synced.chain.user_id`.
    ///
    /// # Errors
    /// Returns [`SyncError::Crypto`] or [`SyncError::Protocol`] if any public key
    /// fingerprint disagrees or the chain rolls back / equivocates.
    pub fn register_synced_user_chain(
        &mut self,
        root_signing_public_key: &[u8],
        synced: &SyncedUserDeviceChain,
    ) -> Result<(), SyncError> {
        insert_synced_chain_into(
            &mut self.trusted_chain_histories,
            &mut self.signer_public_keys,
            &mut self.trusted_user_chains,
            &mut self.user_targets,
            root_signing_public_key,
            synced,
        )?;
        self.clear_org_observed_user(&synced.chain.user_id);
        Ok(())
    }

    /// Registers a verified [`UserDeviceChain`] snapshot and its pinned root signing
    /// public key, preserving prior verified heads when advancing to a newer version.
    /// Note: standalone snapshots check monotonic version and same-version hash
    /// agreement but cannot verify intermediate link hashes across multi-version
    /// jumps; prefer [`Self::register_synced_user_chain`] when a
    /// [`SyncedUserDeviceChain`] from [`crate::sync::trust::device_chain::sync_user_device_chain`]
    /// is available. Atomically replaces all trusted signers for `chain.user_id`.
    ///
    /// # Errors
    /// Returns [`SyncError::Crypto`] or [`SyncError::Protocol`] if any public key
    /// disagrees with its signed fingerprint or the snapshot rolls back / equivocates.
    pub fn register_trusted_user_chain(
        &mut self,
        root_signing_public_key: &[u8],
        chain: UserDeviceChain,
    ) -> Result<(), SyncError> {
        register_chain_snapshot_signers(
            &mut self.trusted_chain_histories,
            &mut self.signer_public_keys,
            root_signing_public_key,
            &chain,
        )?;
        let user_id = chain.user_id.clone();
        let _ = self.trusted_user_chains.insert(user_id.clone(), chain);
        self.clear_org_observed_user(&user_id);
        Ok(())
    }

    /// Returns registered user encryption targets keyed by user ID.
    #[must_use]
    pub const fn user_targets(&self) -> &StringMap<UserEncryptionTarget> {
        &self.user_targets
    }

    /// Registers a verified [`UserEncryptionTarget`] for container sharing/rotation.
    pub fn register_user_target(&mut self, target: UserEncryptionTarget) {
        let _ = self.user_targets.insert(target.user_id.clone(), target);
    }

    /// Registers a verified [`GroupPrincipalPolicyRef`] for group grants & verification.
    pub fn register_group_policy(&mut self, policy: GroupPrincipalPolicyRef) {
        let _ = self
            .group_policies
            .insert(policy.principal_id.clone(), policy);
    }

    /// Merges a verified [`GroupPrincipalPolicyRef`] while preserving verified
    /// historical heads across versions (keeping the highest version as head).
    pub fn merge_group_policy(&mut self, incoming: GroupPrincipalPolicyRef) {
        match self.group_policies.get_mut(&incoming.principal_id) {
            Some(held) => *held = incoming.merged_with(held.clone()),
            None => self.register_group_policy(incoming),
        }
    }

    /// Tracks removed attachment slots for detach reconciliation on `document_id`.
    pub fn set_removed_slot_states(
        &mut self,
        document_id: impl Into<String>,
        states: StringMap<RemovedSlotDetachState>,
    ) {
        let _ = self.removed_slot_states.insert(document_id.into(), states);
    }

    /// Author signing material for this device.
    #[must_use]
    pub const fn author(&self) -> &ContainerMutationAuthor {
        &self.author
    }

    /// Updates the author's signed device name (e.g. after this device's chain
    /// head advances during device pairing, removal, or key-epoch rotation).
    pub fn set_author_signer_device_id(&mut self, signer_device_id: String) {
        self.author.signer_device_id = signer_device_id;
    }

    /// Caller ML-KEM-1024 unwrap keys.
    #[must_use]
    pub const fn caller_keys(&self) -> &CallerUnwrapKeys {
        &self.caller_keys
    }

    /// Mutable access to caller ML-KEM-1024 unwrap keys (for warming group keys).
    pub const fn caller_keys_mut(&mut self) -> &mut CallerUnwrapKeys {
        &mut self.caller_keys
    }

    /// Default document `app_kind` used during attachment sync reconstruction.
    #[must_use]
    pub fn default_app_kind(&self) -> &str {
        &self.default_app_kind
    }

    /// Configures a runtime-scoped peer seed so document peer IDs match
    /// `saveDocument` / `openDocumentSession` / TypeScript `crdtPeerSeed.ts`
    /// (`JSON([runtimeSeed, userId, localId, ...optionalPeerSalt])`).
    #[must_use]
    pub fn with_runtime_peer_seed(mut self, runtime_peer_seed: impl Into<String>) -> Self {
        self.set_runtime_peer_seed(Some(runtime_peer_seed.into()));
        self
    }

    /// Sets or clears the runtime-scoped peer seed (zeroized on replace/drop).
    pub fn set_runtime_peer_seed(&mut self, runtime_peer_seed: Option<String>) {
        self.runtime_peer_seed = runtime_peer_seed
            .filter(|s| !s.is_empty())
            .map(Zeroizing::new);
    }

    /// Runtime-scoped peer seed when configured.
    #[must_use]
    pub fn runtime_peer_seed(&self) -> Option<&str> {
        self.runtime_peer_seed.as_deref().map(String::as_str)
    }

    /// Base Loro peer ID before any persisted per-document `peer_salt` rotation.
    #[must_use]
    pub const fn peer_id(&self) -> u64 {
        self.peer_id
    }

    /// Resolves the effective Loro peer ID for `local_id`, honoring
    /// `runtime_peer_seed` (when configured) and any durable `documents.peer_salt`
    /// written by a prior `409` peer-refusal rebase.
    ///
    /// # Errors
    /// Returns [`SyncError`] on SQLite read failure.
    pub fn peer_id_for_document<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        app_kind: &str,
        local_id: &str,
    ) -> Result<u64, SyncError> {
        let claim_pk =
            crate::sync::documents::peer_claim::PeerClaimSigner::from_mutation_author(&self.author)
                .map(|_| self.author.signer_public_key.as_slice());
        resolve_document_peer_id_with_seed(
            storage,
            app_kind,
            local_id,
            self.runtime_peer_seed(),
            self.peer_id,
            &self.author.signer_user_id,
            claim_pk,
        )
    }

    /// Trusted signer public key map.
    #[must_use]
    pub const fn signer_public_keys(&self) -> &crate::sync::WriterKeyMap {
        &self.signer_public_keys
    }

    #[allow(clippy::type_complexity)]
    pub(in crate::sync) fn split_trust_mut(
        &mut self,
    ) -> (
        &str,
        &crate::sync::WriterKeyMap,
        &StringMap<TrustedUserChainHistory>,
        &mut StringMap<GroupPrincipalPolicyRef>,
        &mut CallerUnwrapKeys,
    ) {
        (
            &self.author.signer_user_id,
            &self.signer_public_keys,
            &self.trusted_chain_histories,
            &mut self.group_policies,
            &mut self.caller_keys,
        )
    }

    /// Verified user device-chain snapshot for `user_id`, if already synced.
    #[must_use]
    pub fn trusted_user_chain(&self, user_id: &str) -> Option<&UserDeviceChain> {
        self.trusted_user_chains.get(user_id)
    }

    /// Verified device-chain state histories indexed by `userId`.
    #[must_use]
    pub const fn trusted_chain_histories(&self) -> &StringMap<TrustedUserChainHistory> {
        &self.trusted_chain_histories
    }

    /// Verified group principal policy directory.
    #[must_use]
    pub const fn group_policies(&self) -> &StringMap<GroupPrincipalPolicyRef> {
        &self.group_policies
    }

    /// Clears all cached in-memory verified group policies so later sync passes
    /// re-fetch and re-verify them against durable checkpoints.
    pub fn clear_group_policies(&mut self) {
        self.group_policies.clear();
    }

    /// Removes cached in-memory verified group policies for `group_ids`.
    pub fn remove_group_policies(&mut self, group_ids: &[String]) {
        for id in group_ids {
            let _ = self.group_policies.remove(id);
        }
    }

    /// Cached unwrapped container KEKs keyed by `containerKeyEpochId`.
    #[must_use]
    pub const fn known_container_keks(&self) -> &StringMap<Zeroizing<[u8; 32]>> {
        &self.known_container_keks
    }

    /// Mutable access to cached unwrapped container KEKs.
    #[must_use]
    pub fn known_container_keks_mut(&mut self) -> &mut StringMap<Zeroizing<[u8; 32]>> {
        &mut self.known_container_keks
    }

    /// Diagnostic counters for sync passes and recovery actions.
    #[must_use]
    pub const fn stats(&self) -> &SyncExecutorStats {
        &self.stats
    }

    /// Builds a borrowed [`ContainerMutationContext`] for container create/share/rekey/revoke/move.
    #[must_use]
    pub fn mutation_context<'a>(&'a self, now_iso: &'a str) -> ContainerMutationContext<'a> {
        mutation_context_for_author!(self, &self.author, now_iso)
    }

    pub(in crate::sync) fn author_for_organization(
        &self,
        organization_id: &str,
    ) -> ContainerMutationAuthor {
        let mut author = self.author.clone();
        if !organization_id.is_empty() {
            organization_id.clone_into(&mut author.organization_id);
        }
        author
    }

    #[cfg(test)]
    pub(in crate::sync) fn split_mutation_context_with_author_mut<'a>(
        &'a mut self,
        author: &'a ContainerMutationAuthor,
        now_iso: &'a str,
    ) -> (
        ContainerMutationContext<'a>,
        &'a mut StringMap<Zeroizing<[u8; 32]>>,
    ) {
        (
            mutation_context_for_author!(self, author, now_iso),
            &mut self.known_container_keks,
        )
    }

    pub(in crate::sync) fn has_removed_slot_states(&self, document_id: &str) -> bool {
        self.removed_slot_states
            .get(document_id)
            .is_some_and(|m| !m.is_empty())
    }

    pub(in crate::sync) fn rejected_served_bindings_mut(&mut self) -> &mut StringSet {
        &mut self.rejected_served_bindings
    }

    pub(in crate::sync) fn recovered_kek_log_epochs_mut(&mut self) -> &mut StringMap<u32> {
        &mut self.recovered_kek_log_epochs
    }

    pub(in crate::sync) fn stats_mut(&mut self) -> &mut SyncExecutorStats {
        &mut self.stats
    }
}

macro_rules! mutation_context_for_author {
    ($this:expr, $author:expr, $now_iso:expr) => {
        ContainerMutationContext {
            author: $author,
            caller_keys: &$this.caller_keys,
            user_targets: &$this.user_targets,
            user_chain_histories: Some(&$this.trusted_chain_histories),
            group_policies: &$this.group_policies,
            unread_groups: None,
            signer_public_keys: &$this.signer_public_keys,
            signed_access_sink: None,
            now_iso: $now_iso,
        }
    };
}
use mutation_context_for_author;
