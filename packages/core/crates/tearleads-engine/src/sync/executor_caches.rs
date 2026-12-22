//! Verified projection/pull cache management and credential carry-over for
//! [`super::executor::DefaultSyncLaneExecutor`].

use serde_json::Value;
use tearleads_core::canonical::StringSet;

use super::attachments::forget_fetched_again;
use super::document_sync_types::DocumentSyncResponseWire;
use super::executor::DefaultSyncLaneExecutor;
use super::executor_cache_eviction::EvictionReplayBatch;
pub(super) use super::executor_cache_eviction::ProjectionCacheState;
use super::executor_chains::register_local_self_enrolled_device_chain;

impl DefaultSyncLaneExecutor {
    /// The user asks for the attachments of one note: its lost files may be
    /// fetched once more, also if this session fetched them before.
    pub fn retry_lost_files(&mut self, local_id: &str) {
        forget_fetched_again(self.rejected_served_bindings_mut(), local_id);
    }

    /// Returns `true` when a verified `DocumentWriterProjection` is already
    /// staged for single-use consumption by `document_id`'s next sync pass.
    #[must_use]
    pub fn has_prefetched_doc_projection(&self, document_id: &str) -> bool {
        self.prefetched_doc_projections.contains_key(document_id)
    }

    pub(super) fn get_prefetched_doc_projection(&self, document_id: &str) -> Option<&Value> {
        self.prefetched_doc_projections.get(document_id)
    }

    pub(super) fn insert_prefetched_doc_projection(
        &mut self,
        document_id: String,
        projection: Value,
    ) {
        const MAX_PREFETCHED_PROJECTIONS: usize = 64;
        if self.prefetched_doc_projections.len() >= MAX_PREFETCHED_PROJECTIONS
            && !self.prefetched_doc_projections.contains_key(&document_id)
        {
            return;
        }
        let _ = self
            .prefetched_doc_projections
            .insert(document_id, projection);
    }

    pub(super) fn has_prefetched_doc_pull(&self, document_id: &str) -> bool {
        self.prefetched_doc_pulls.contains_key(document_id)
    }

    pub(super) fn insert_prefetched_doc_pull(
        &mut self,
        document_id: String,
        sent_cursor: Option<String>,
        content_key_epoch: u32,
        response: DocumentSyncResponseWire,
    ) {
        const MAX_PREFETCHED_PULLS: usize = 64;
        if self.prefetched_doc_pulls.len() >= MAX_PREFETCHED_PULLS
            && !self.prefetched_doc_pulls.contains_key(&document_id)
        {
            return;
        }
        let _ = self
            .prefetched_doc_pulls
            .insert(document_id, (sent_cursor, content_key_epoch, response));
    }

    pub(super) fn get_verified_doc_projection_for_reconcile(
        &self,
        document_id: &str,
    ) -> Option<&Value> {
        let proj = self.verified_doc_projections.get(document_id)?;
        if let Some(since) = self.projection_cache_state.replay_eviction_since
            && self
                .projection_cache_state
                .was_doc_projection_evicted_since(since, document_id, proj)
        {
            return None;
        }
        Some(proj)
    }

    /// Returns a monotonic counter incremented on every projection cache eviction.
    #[must_use]
    pub fn cache_eviction_epoch(&self) -> u64 {
        self.projection_cache_state.eviction_epoch
    }

    /// Counter that moves whenever an operation advances a trust checkpoint.
    /// Operations that overlap compare it to tell a checkpoint another one just
    /// moved from one the server's answer really predates.
    #[must_use]
    pub const fn trust_commit_epoch(&self) -> u64 {
        self.projection_cache_state.trust_commit_epoch
    }

    /// Records that an operation may have advanced a trust checkpoint.
    pub const fn note_trust_commit(&mut self) {
        self.projection_cache_state.trust_commit_epoch += 1;
    }

    /// Scopes refusal-reconciliation freshness checks for an active intent
    /// replay turn to evictions recorded after `since_epoch`.
    pub fn set_replay_eviction_since(&mut self, since_epoch: Option<u64>) {
        self.projection_cache_state.replay_eviction_since = since_epoch;
    }

    /// Restores a verified document projection snapshot into `verified_doc_projections`
    /// only (without populating `prefetched_doc_projections`) for deterministic tape
    /// replay.
    pub fn restore_verified_doc_projection_snapshot(
        &mut self,
        document_id: String,
        projection: Value,
    ) {
        self.insert_verified_doc_projection(document_id, projection);
    }

    /// Re-applies projection cache evictions recorded after `since_epoch` onto
    /// a committed replay scratch executor so tape replay never restores entries
    /// evicted concurrently.
    pub fn replay_evictions_since(&mut self, since_epoch: u64) {
        match self.projection_cache_state.evictions_since(since_epoch) {
            EvictionReplayBatch::None => {}
            EvictionReplayBatch::ClearAll => self.clear_caches_without_recording(),
            EvictionReplayBatch::Selective {
                containers,
                documents,
            } => {
                if !containers.is_empty() {
                    self.evict_containers_without_recording(&containers);
                }
                if !documents.is_empty() {
                    self.evict_documents_without_recording(&documents);
                }
            }
        }
    }

    pub(super) fn insert_verified_doc_projection(
        &mut self,
        document_id: String,
        projection: Value,
    ) {
        const MAX_VERIFIED_PROJECTIONS: usize = 64;
        if self.verified_doc_projections.len() >= MAX_VERIFIED_PROJECTIONS
            && !self.verified_doc_projections.contains_key(&document_id)
        {
            for (id, _) in std::mem::take(&mut self.verified_doc_projections) {
                self.forget_known_holds(&id);
            }
        }
        let _ = self
            .verified_doc_projections
            .insert(document_id, projection);
    }

    /// Removes any cached verified document projection for `document_id`.
    pub fn remove_verified_doc_projection(&mut self, document_id: &str) {
        let _ = self.verified_doc_projections.remove(document_id);
        self.forget_known_holds(document_id);
    }

    /// Removes a cached head of `document_id` that a listing contradicts, also one
    /// that was read ahead of its sync.
    pub fn forget_document_head(&mut self, document_id: &str) {
        let _ = self.prefetched_doc_projections.remove(document_id);
        self.remove_verified_doc_projection(document_id);
    }

    /// Snapshots a cached verified document projection when its manifest epoch
    /// and hash are still at least as recent as the local `documents` row, and as
    /// the head that the document owes a read of; otherwise evicts the stale cache
    /// entry and returns `None`.
    pub fn snapshot_fresh_doc_projection<S: tearleads_client::ports::StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        document_id: &str,
    ) -> Option<Value> {
        let proj = self.verified_doc_projections.get(document_id)?;
        let fresh = match tearleads_client::repos::documents::find_document_by_server_id(
            storage,
            &self.default_app_kind,
            document_id,
        ) {
            Ok(Some(row)) => {
                let (_, cached_epoch, cached_hash) =
                    super::executor_doc_adopt_move::extract_adopted_manifest_meta(proj, "");
                cached_epoch >= row.access_epoch
                    && (row.access_state_hash.is_none() || row.access_state_hash == cached_hash)
                    && !super::held_placements::owes_newer_head(storage, &row, Some(cached_epoch))
                        .unwrap_or(true)
            }
            _ => true,
        };
        if fresh {
            Some(proj.clone())
        } else {
            self.forget_document_head(document_id);
            None
        }
    }

    pub(super) fn insert_verified_container_projection(
        &mut self,
        container_id: String,
        projection: Value,
    ) {
        const MAX_VERIFIED_CONTAINER_PROJECTIONS: usize = 64;
        if self.verified_container_projections.len() >= MAX_VERIFIED_CONTAINER_PROJECTIONS
            && !self
                .verified_container_projections
                .contains_key(&container_id)
        {
            self.verified_container_projections.clear();
        }
        let _ = self
            .verified_container_projections
            .insert(container_id, projection);
    }

    pub(super) fn remove_verified_container_projection(&mut self, container_id: &str) {
        let _ = self.verified_container_projections.remove(container_id);
    }

    fn clear_caches_without_recording(&mut self) {
        self.verified_container_projections.clear();
        self.clear_document_heads();
    }

    fn clear_document_heads(&mut self) {
        self.prefetched_doc_projections.clear();
        self.verified_doc_projections.clear();
        self.prefetched_doc_pulls.clear();
        self.projection_cache_state.known_holds.clear();
    }

    fn evict_containers_without_recording(&mut self, container_ids: &StringSet) {
        self.verified_container_projections.retain(|cid, proj| {
            if container_ids.contains(cid) {
                return false;
            }
            let touches_evicted = proj
                .get("path")
                .and_then(Value::as_array)
                .is_some_and(|path| {
                    path.iter().any(|bundle| {
                        bundle
                            .get("state")
                            .and_then(|s| s.get("containerId"))
                            .and_then(Value::as_str)
                            .is_some_and(|ancestor| container_ids.contains(ancestor))
                    })
                });
            !touches_evicted
        });
        self.clear_document_heads();
    }

    fn evict_documents_without_recording(&mut self, document_ids: &StringSet) {
        for did in document_ids {
            self.forget_document_head(did);
            let _ = self.prefetched_doc_pulls.remove(did);
        }
    }

    /// Clears unconsumed prefetched document projections and pulls (for example,
    /// after a realtime container invalidation event).
    pub fn clear_prefetched_doc_caches(&mut self) {
        self.projection_cache_state.record_global();
        self.clear_caches_without_recording();
    }

    /// Surgically evicts cached container writer projections for `container_ids`
    /// (and any cached descendant whose `path` traverses an evicted container)
    /// along with document projection caches that may depend on those paths.
    pub fn evict_container_projections(&mut self, container_ids: &StringSet) {
        if container_ids.is_empty() {
            return;
        }
        self.projection_cache_state.record_containers(container_ids);
        self.evict_containers_without_recording(container_ids);
    }

    /// Evicts cached document projections and pulls for `document_ids`.
    pub fn evict_document_projections(&mut self, document_ids: &StringSet) {
        if document_ids.is_empty() {
            return;
        }
        self.projection_cache_state.record_documents(document_ids);
        self.evict_documents_without_recording(document_ids);
    }

    /// Registers the caller's own locally enrolled device chain snapshot when
    /// no fuller synced history exists yet for `user_id`.
    pub fn seed_local_self_enrolled_device_chain(
        &mut self,
        user_id: &str,
        root_signing_public_key: &[u8],
        device_id: &str,
        chain_version: u64,
        chain_state_hash: &str,
        device_signing_public_key: &[u8],
    ) {
        register_local_self_enrolled_device_chain(
            &mut self.trusted_chain_histories,
            user_id,
            root_signing_public_key,
            device_id,
            chain_version,
            chain_state_hash,
            device_signing_public_key,
        );
    }

    /// Primes a self-authored or cryptographically verified container writer
    /// projection into the executor's cache.
    pub fn prime_verified_container_projection(&mut self, container_id: String, projection: Value) {
        self.insert_verified_container_projection(container_id, projection);
    }

    /// Primes a self-authored or cryptographically verified document writer
    /// projection so initial reads/syncs skip redundant projection queries.
    pub fn prime_verified_doc_projection(&mut self, document_id: String, projection: Value) {
        self.insert_prefetched_doc_projection(document_id.clone(), projection.clone());
        self.insert_verified_doc_projection(document_id, projection);
    }

    /// Returns a previously verified container writer projection, if cached.
    #[must_use]
    pub fn cached_verified_container_projection(&self, container_id: &str) -> Option<&Value> {
        self.verified_container_projections.get(container_id)
    }

    /// Returns a previously verified document writer projection, if cached.
    #[must_use]
    pub fn cached_verified_doc_projection(&self, document_id: &str) -> Option<&Value> {
        self.verified_doc_projections.get(document_id)
    }

    /// Returns `true` when `user_id`'s verified device-chain history already
    /// records `state_hash`.
    #[must_use]
    pub fn has_trusted_chain_state_hash(&self, user_id: &str, state_hash: &str) -> bool {
        self.trusted_chain_histories
            .get(user_id)
            .is_some_and(|hist| hist.has_state_hash(state_hash))
    }

    /// Returns `user_id`'s pinned `(root_key_fingerprint, root_signing_public_key)`
    /// when their device-chain history has been verified.
    #[must_use]
    pub fn trusted_root_signer(&self, user_id: &str) -> Option<(&str, &[u8])> {
        self.trusted_chain_histories
            .get(user_id)
            .map(super::executor_chains::TrustedUserChainHistory::root_signer)
    }

    /// Resolves verified ML-DSA-87 signer keys for every state in a principal
    /// policy bundle against this executor's trusted device-chain histories.
    ///
    /// # Errors
    /// Returns [`super::SyncError`] if any signer is unknown, revoked, or violates
    /// device-chain monotonicity.
    pub fn resolve_policy_signers_for_bundle(
        &self,
        bundle: &Value,
    ) -> Result<Vec<super::principal_sync::PrincipalPolicySignerKey>, super::SyncError> {
        super::executor_principal_signers::resolve_policy_signers_for_bundle(
            bundle,
            &self.signer_public_keys,
            &self.trusted_chain_histories,
        )
    }

    /// Ingests an already-verified `group` principal policy bundle, merging its
    /// [`super::mutations::author::GroupPrincipalPolicyRef`] and unwrapping any
    /// caller ML-KEM-1024 member envelope into `caller_keys`.
    ///
    /// # Errors
    /// Returns [`super::SyncError`] if the bundle is malformed or an unwrapped
    /// group KEM secret key disagrees with the signed `encapsulationPublicKey`.
    pub fn ingest_verified_group_policy_bundle(
        &mut self,
        principal_id: &str,
        bundle: &Value,
    ) -> Result<(), super::SyncError> {
        let policy =
            super::executor_principals::parse_verified_group_policy_ref(bundle, principal_id)?;
        let author_uid = self.author.signer_user_id.clone();
        super::executor_principals::unwrap_current_group_kem_key(
            bundle,
            &policy,
            &author_uid,
            &mut self.caller_keys,
        )?;
        self.merge_group_policy(policy);
        Ok(())
    }

    /// Preserves verified trust maps, KEKs, and primed projections across
    /// credential re-installs for the same authenticated user (e.g. switching
    /// active organizations).
    pub fn carry_over_caches_from(&mut self, prev: &Self) {
        if prev.author.signer_user_id != self.author.signer_user_id {
            return;
        }
        self.projection_cache_state.trust_commit_epoch = prev.trust_commit_epoch() + 1;
        for (uid, hist) in &prev.trusted_chain_histories {
            if let Some(prev_chain) = prev.trusted_user_chains.get(uid) {
                let keep_newer_self = self
                    .trusted_chain_histories
                    .get(uid)
                    .is_some_and(|cur| cur.head_version() > hist.head_version());
                if !keep_newer_self {
                    let _ = self
                        .trusted_chain_histories
                        .insert(uid.clone(), hist.clone());
                    let _ = self
                        .trusted_user_chains
                        .insert(uid.clone(), prev_chain.clone());
                }
            } else if !self.trusted_chain_histories.contains_key(uid) {
                let _ = self
                    .trusted_chain_histories
                    .insert(uid.clone(), hist.clone());
            }
        }
        for (id, pk) in &prev.signer_public_keys {
            if !self.signer_public_keys.contains_key(id) {
                let _ = self.signer_public_keys.insert(id.clone(), pk.clone());
            }
        }
        for (gid, pol) in &prev.group_policies {
            if !self.group_policies.contains_key(gid) {
                let _ = self.group_policies.insert(gid.clone(), pol.clone());
            }
        }
        for (ep, sk) in &prev.caller_keys.group_secret_keys_by_epoch_id {
            if !self
                .caller_keys
                .group_secret_keys_by_epoch_id
                .contains_key(ep)
            {
                let _ = self
                    .caller_keys
                    .group_secret_keys_by_epoch_id
                    .insert(ep.clone(), sk.clone());
            }
        }
        for (ep, kek) in &prev.known_container_keks {
            if !self.known_container_keks.contains_key(ep) {
                let _ = self.known_container_keks.insert(ep.clone(), kek.clone());
            }
        }
        for (cid, proj) in &prev.verified_container_projections {
            if !self.verified_container_projections.contains_key(cid) {
                let _ = self
                    .verified_container_projections
                    .insert(cid.clone(), proj.clone());
            }
        }
        for (did, proj) in &prev.verified_doc_projections {
            if !self.verified_doc_projections.contains_key(did) {
                let _ = self
                    .verified_doc_projections
                    .insert(did.clone(), proj.clone());
            }
        }
        for (did, proj) in &prev.prefetched_doc_projections {
            if !self.prefetched_doc_projections.contains_key(did) {
                let _ = self
                    .prefetched_doc_projections
                    .insert(did.clone(), proj.clone());
            }
        }
    }

    pub(super) fn take_prefetched_doc_pull(
        &mut self,
        document_id: &str,
        expected_cursor: Option<&str>,
        expected_epoch: u32,
    ) -> Option<DocumentSyncResponseWire> {
        let matches = self
            .prefetched_doc_pulls
            .get(document_id)
            .is_some_and(|(cur, ep, _)| cur.as_deref() == expected_cursor && *ep == expected_epoch);
        if matches {
            self.prefetched_doc_pulls
                .remove(document_id)
                .map(|(_, _, resp)| resp)
        } else {
            let _ = self.prefetched_doc_pulls.remove(document_id);
            None
        }
    }
}
