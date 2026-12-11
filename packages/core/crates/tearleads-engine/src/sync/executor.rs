//! Production [`SyncLaneExecutor`] implementation (`DefaultSyncLaneExecutor`)
//! driving real cryptographic projection verification, container KEK & document
//! DEK recovery, document push/pull/conflict/rebase sync, encrypted attachment v2
//! upload/bind/detach/hydration, document creation, and document purge against
//! real Tearleads APIs over target-neutral I/O ports.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use loro::LoroDoc;
use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::subsystems::documents::RemovedSlotDetachState;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::device::progress::UserDeviceChain;
use zeroize::Zeroizing;

use super::SyncError;
use super::device_chain::SyncedUserDeviceChain;
use super::document_sync_types::WriterKeyIdentity;
use super::executor_chains::{
    TrustedUserChainHistory, register_chain_snapshot_signers, register_synced_chain_signers,
};
use super::executor_doc_ops::create_document_in_container;
use super::executor_doc_pull::resolve_document_peer_id;
use super::executor_doc_purge::{
    fetch_and_verify_purge_proof_impl, submit_and_commit_document_purge,
};
use super::executor_keys::verify_and_unwrap_container_impl;
pub use super::executor_types::{
    CreatedDocumentResult, SyncExecutorStats, VerifiedContainerProjection,
};
use super::hex_lower;
use super::http::SyncHttpClient;
use super::mutations::author::{
    ContainerMutationAuthor, GroupPrincipalPolicyRef, UserEncryptionTarget,
};
use super::mutations::workflows::ContainerMutationContext;
use super::mutations::wraps::CallerUnwrapKeys;
use super::projections_citations::HeldProjectionCitations;
use super::purge::CommittedDocumentPurge;

/// Production [`SyncLaneExecutor`] implementing cryptographically verified
/// container, document, and attachment synchronization without any synthetic
/// trust plane.
pub struct DefaultSyncLaneExecutor {
    author: ContainerMutationAuthor,
    caller_keys: CallerUnwrapKeys,
    default_app_kind: String,
    peer_id: u64,
    signer_public_keys: BTreeMap<WriterKeyIdentity, Vec<u8>>,
    trusted_chain_histories: BTreeMap<String, TrustedUserChainHistory>,
    trusted_user_chains: BTreeMap<String, UserDeviceChain>,
    user_targets: BTreeMap<String, UserEncryptionTarget>,
    group_policies: BTreeMap<String, GroupPrincipalPolicyRef>,
    known_container_keks: BTreeMap<String, Zeroizing<[u8; 32]>>,
    recovered_kek_log_epochs: BTreeMap<String, u32>,
    removed_slot_states: BTreeMap<String, BTreeMap<String, RemovedSlotDetachState>>,
    rejected_served_bindings: BTreeSet<(String, String, String)>,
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
        let mut signer_public_keys = BTreeMap::new();
        let own_fp = author.signer_key_fingerprint();
        let _ = signer_public_keys.insert(
            WriterKeyIdentity::new(&author.signer_user_id, &author.signer_device_id, &own_fp),
            author.signer_public_key.clone(),
        );
        Self {
            author,
            caller_keys,
            default_app_kind: default_app_kind.into(),
            peer_id,
            signer_public_keys,
            trusted_chain_histories: BTreeMap::new(),
            trusted_user_chains: BTreeMap::new(),
            user_targets: BTreeMap::new(),
            group_policies: BTreeMap::new(),
            known_container_keks: BTreeMap::new(),
            recovered_kek_log_epochs: BTreeMap::new(),
            removed_slot_states: BTreeMap::new(),
            rejected_served_bindings: BTreeSet::new(),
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
        let actual_fp = hex_lower(&sha256_bytes(&public_key));
        if actual_fp != identity.writer_key_fingerprint {
            return Err(SyncError::Crypto(format!(
                "trusted signer public key fingerprint mismatch for {}/{}",
                identity.writer_user_id, identity.writer_device_id
            )));
        }
        let _ = self.signer_public_keys.insert(identity, public_key);
        Ok(())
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
        register_synced_chain_signers(
            &mut self.trusted_chain_histories,
            &mut self.signer_public_keys,
            root_signing_public_key,
            synced,
        )?;
        let _ = self
            .trusted_user_chains
            .insert(synced.chain.user_id.clone(), synced.chain.clone());
        Ok(())
    }

    /// Registers a verified [`UserDeviceChain`] snapshot and its pinned root signing
    /// public key, preserving prior verified heads when advancing to a newer version.
    /// Prefer [`Self::register_synced_user_chain`] when a [`SyncedUserDeviceChain`]
    /// from [`super::device_chain::sync_user_device_chain`] is available.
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
        let _ = self
            .trusted_user_chains
            .insert(chain.user_id.clone(), chain);
        Ok(())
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

    /// Tracks removed attachment slots for detach reconciliation on `document_id`.
    pub fn set_removed_slot_states(
        &mut self,
        document_id: impl Into<String>,
        states: BTreeMap<String, RemovedSlotDetachState>,
    ) {
        let _ = self.removed_slot_states.insert(document_id.into(), states);
    }

    /// Author signing material for this device.
    #[must_use]
    pub const fn author(&self) -> &ContainerMutationAuthor {
        &self.author
    }

    /// Caller ML-KEM-1024 unwrap keys.
    #[must_use]
    pub const fn caller_keys(&self) -> &CallerUnwrapKeys {
        &self.caller_keys
    }

    /// Default document `app_kind` used during attachment sync reconstruction.
    #[must_use]
    pub fn default_app_kind(&self) -> &str {
        &self.default_app_kind
    }

    /// Base Loro peer ID before any persisted per-document `peer_salt` rotation.
    #[must_use]
    pub const fn peer_id(&self) -> u64 {
        self.peer_id
    }

    /// Resolves the effective Loro peer ID for `local_id`, honoring any durable
    /// `documents.peer_salt` written by a prior `409` peer-refusal rebase.
    ///
    /// # Errors
    /// Returns [`SyncError`] on SQLite read failure.
    pub fn peer_id_for_document<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        app_kind: &str,
        local_id: &str,
    ) -> Result<u64, SyncError> {
        resolve_document_peer_id(
            storage,
            app_kind,
            local_id,
            self.peer_id,
            &self.author.signer_user_id,
        )
    }

    /// Trusted signer public key map.
    #[must_use]
    pub const fn signer_public_keys(&self) -> &BTreeMap<WriterKeyIdentity, Vec<u8>> {
        &self.signer_public_keys
    }

    #[allow(clippy::type_complexity)]
    pub(super) fn split_trust_mut(
        &mut self,
    ) -> (
        &str,
        &BTreeMap<WriterKeyIdentity, Vec<u8>>,
        &mut BTreeMap<String, GroupPrincipalPolicyRef>,
        &mut CallerUnwrapKeys,
    ) {
        (
            &self.author.signer_user_id,
            &self.signer_public_keys,
            &mut self.group_policies,
            &mut self.caller_keys,
        )
    }

    /// Verified group principal policy directory.
    #[must_use]
    pub const fn group_policies(&self) -> &BTreeMap<String, GroupPrincipalPolicyRef> {
        &self.group_policies
    }

    /// Cached unwrapped container KEKs keyed by `containerKeyEpochId`.
    #[must_use]
    pub const fn known_container_keks(&self) -> &BTreeMap<String, Zeroizing<[u8; 32]>> {
        &self.known_container_keks
    }

    /// Mutable access to cached unwrapped container KEKs.
    #[must_use]
    pub fn known_container_keks_mut(&mut self) -> &mut BTreeMap<String, Zeroizing<[u8; 32]>> {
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
        ContainerMutationContext {
            author: &self.author,
            caller_keys: &self.caller_keys,
            user_targets: &self.user_targets,
            group_policies: &self.group_policies,
            signer_public_keys: &self.signer_public_keys,
            now_iso,
        }
    }

    /// Fetches, cryptographically verifies, checkpoints, and unwraps KEKs for `container_id`.
    ///
    /// # Errors
    /// Returns [`SyncError`] on HTTP failure, verification refusal, KEK unwrap,
    /// or SQLite checkpoint rollback/equivocation.
    #[allow(clippy::too_many_arguments)]
    pub fn verify_and_unwrap_container<
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        C: BulkCryptoPort + ?Sized,
    >(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        crypto: &C,
        held_citations: &mut HeldProjectionCitations,
        container_id: &str,
        recover_history_from_log: bool,
        now_iso: &str,
    ) -> Result<VerifiedContainerProjection, SyncError> {
        verify_and_unwrap_container_impl(
            self,
            storage,
            client,
            crypto,
            held_citations,
            container_id,
            recover_history_from_log,
            now_iso,
        )
    }

    /// Creates a new encrypted document linked to `container_id` via `POST /documents`.
    ///
    /// # Errors
    /// Returns [`SyncError`] on projection verification, wrapping/signing, HTTP, or SQLite failure.
    #[allow(clippy::too_many_arguments)]
    pub fn create_document<
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        R: RngPort + ?Sized,
    >(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        rng: &mut R,
        held_citations: &mut HeldProjectionCitations,
        app_kind: &str,
        local_id: &str,
        container_id: &str,
        initial_doc: Option<&LoroDoc>,
        now_iso: &str,
    ) -> Result<CreatedDocumentResult, SyncError> {
        create_document_in_container(
            self,
            storage,
            client,
            rng,
            held_citations,
            app_kind,
            local_id,
            container_id,
            initial_doc,
            now_iso,
        )
    }

    /// Signs and submits `POST /documents/{document_id}/purge`, then verifies and
    /// commits the returned terminal purge proof in SQLite.
    ///
    /// # Errors
    /// Returns [`SyncError`] on projection verification, HTTP, signature, or SQLite failure.
    #[allow(clippy::too_many_arguments)]
    pub fn purge_document<
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        R: RngPort + ?Sized,
    >(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        rng: &mut R,
        held_citations: &mut HeldProjectionCitations,
        app_kind: &str,
        document_id: &str,
        now_iso: &str,
    ) -> Result<CommittedDocumentPurge, SyncError> {
        submit_and_commit_document_purge(
            self,
            storage,
            client,
            rng,
            held_citations,
            app_kind,
            document_id,
            now_iso,
        )
    }

    /// Fetches `GET /documents/{document_id}/purge`, resolves the purge event
    /// signer from trusted signers, verifies the proof, and commits the checkpoint.
    ///
    /// # Errors
    /// Returns [`SyncError`] on HTTP failure, untrusted/invalid signature,
    /// authorization failure, or checkpoint rollback/equivocation.
    #[allow(clippy::too_many_arguments)]
    pub fn fetch_and_verify_purge_proof<
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
    >(
        &self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        app_kind: &str,
        document_id: &str,
        organization_id: &str,
        verified_container_projection: &Value,
        checkpoint_manifest_hash: Option<&str>,
        now_iso: &str,
    ) -> Result<CommittedDocumentPurge, SyncError> {
        fetch_and_verify_purge_proof_impl(
            self,
            storage,
            client,
            app_kind,
            document_id,
            organization_id,
            verified_container_projection,
            checkpoint_manifest_hash,
            now_iso,
        )
    }

    pub(super) fn split_mutation_context_mut<'a>(
        &'a mut self,
        now_iso: &'a str,
    ) -> (
        ContainerMutationContext<'a>,
        &'a mut BTreeMap<String, Zeroizing<[u8; 32]>>,
    ) {
        (
            ContainerMutationContext {
                author: &self.author,
                caller_keys: &self.caller_keys,
                user_targets: &self.user_targets,
                group_policies: &self.group_policies,
                signer_public_keys: &self.signer_public_keys,
                now_iso,
            },
            &mut self.known_container_keks,
        )
    }

    pub(super) fn take_removed_slot_states(
        &mut self,
        document_id: &str,
    ) -> Option<BTreeMap<String, RemovedSlotDetachState>> {
        self.removed_slot_states.remove(document_id)
    }

    pub(super) fn restore_removed_slot_states(
        &mut self,
        document_id: &str,
        states: BTreeMap<String, RemovedSlotDetachState>,
    ) {
        let _ = self
            .removed_slot_states
            .insert(document_id.to_owned(), states);
    }

    pub(super) fn rejected_served_bindings_mut(
        &mut self,
    ) -> &mut BTreeSet<(String, String, String)> {
        &mut self.rejected_served_bindings
    }

    pub(super) fn recovered_kek_log_epochs_mut(&mut self) -> &mut BTreeMap<String, u32> {
        &mut self.recovered_kek_log_epochs
    }

    pub(super) fn stats_mut(&mut self) -> &mut SyncExecutorStats {
        &mut self.stats
    }
}
