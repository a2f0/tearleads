//! Public diagnostic and result types for [`crate::sync::runner::executor::DefaultSyncLaneExecutor`].

use std::fmt;

use serde_json::Value;
use zeroize::Zeroizing;

use crate::sync::documents::document_write::DocumentCreateAck;

impl fmt::Debug for super::executor::DefaultSyncLaneExecutor {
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

/// Diagnostic counters recorded by [`crate::sync::runner::executor::DefaultSyncLaneExecutor`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SyncExecutorStats {
    /// Completed `DocumentSync` lane passes.
    pub document_syncs_run: u64,
    /// Completed `AttachmentSync` lane passes.
    pub attachment_syncs_run: u64,
    /// Total pulled document sync pages verified and applied.
    pub pull_pages_applied: u64,
    /// Number of `409 document_sync_update_id_conflict` rekey retries run.
    pub rekey_retries_run: u64,
    /// Number of `409` peer-refusal rebases or relays executed.
    pub peer_rebases_run: u64,
    /// Number of stale document `contentKeyBundle` heals committed.
    pub stale_heals_run: u64,
}

impl SyncExecutorStats {
    pub(in crate::sync) const fn incr_document_sync(&mut self) {
        self.document_syncs_run = self.document_syncs_run.saturating_add(1);
    }

    pub(in crate::sync) const fn incr_attachment_sync(&mut self) {
        self.attachment_syncs_run = self.attachment_syncs_run.saturating_add(1);
    }

    pub(in crate::sync) const fn incr_pull_page(&mut self) {
        self.pull_pages_applied = self.pull_pages_applied.saturating_add(1);
    }

    pub(in crate::sync) const fn incr_rekey_retry(&mut self) {
        self.rekey_retries_run = self.rekey_retries_run.saturating_add(1);
    }

    pub(in crate::sync) const fn incr_peer_rebase(&mut self) {
        self.peer_rebases_run = self.peer_rebases_run.saturating_add(1);
    }

    pub(in crate::sync) const fn incr_stale_heal(&mut self) {
        self.stale_heals_run = self.stale_heals_run.saturating_add(1);
    }
}

/// Verified container writer projection together with its unwrapped leaf KEK.
pub struct VerifiedContainerProjection {
    /// Verified `ContainerWriterProjection` JSON.
    pub projection: Value,
    /// Unwrapped 32-byte leaf container KEK (zeroized on drop).
    pub leaf_kek: Zeroizing<[u8; 32]>,
    /// Verified leaf container key epoch ID.
    pub leaf_key_epoch_id: String,
    /// Verified leaf container manifest hash.
    pub leaf_manifest_hash: String,
}

impl fmt::Debug for VerifiedContainerProjection {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("VerifiedContainerProjection")
            .field("leaf_key_epoch_id", &self.leaf_key_epoch_id)
            .field("leaf_manifest_hash", &self.leaf_manifest_hash)
            .field("leaf_kek", &"[REDACTED]")
            .finish_non_exhaustive()
    }
}

/// Result of [`crate::sync::runner::executor::DefaultSyncLaneExecutor::create_document`].
pub struct CreatedDocumentResult {
    /// Verified hash-only `POST /documents` server acknowledgement.
    pub ack: DocumentCreateAck,
    /// Device-local document ID.
    pub local_id: String,
    /// Newly minted 32-byte epoch-1 document DEK (zeroized on drop).
    pub document_dek: Zeroizing<[u8; 32]>,
    /// Owning organization ID.
    pub organization_id: String,
    /// Target container ID.
    pub container_id: String,
}

impl fmt::Debug for CreatedDocumentResult {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CreatedDocumentResult")
            .field("document_id", &self.ack.id)
            .field("local_id", &self.local_id)
            .field("organization_id", &self.organization_id)
            .field("container_id", &self.container_id)
            .field("document_dek", &"[REDACTED]")
            .finish_non_exhaustive()
    }
}

/// Side effects recorded when verified signed container paths change local
/// container/document `effective_access_level` or wake parked refused folder moves.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SignedAccessSideEffects {
    /// Whether any container, document, or roster promotion state changed.
    pub access_changed: bool,
    /// Whether at least one parked refused folder move was woken.
    pub woken_folder_moves: bool,
    /// `Roster Profiles` container IDs promoted from non-`"admin"` to `"admin"`.
    pub roster_profile_admin_promoted_ids: Vec<String>,
}

impl SignedAccessSideEffects {
    /// Returns `true` when no followups are pending.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        !self.access_changed
            && !self.woken_folder_moves
            && self.roster_profile_admin_promoted_ids.is_empty()
    }

    /// Merges `other` into `self`.
    pub fn merge(&mut self, other: Self) {
        self.access_changed |= other.access_changed;
        self.woken_folder_moves |= other.woken_folder_moves;
        for cid in other.roster_profile_admin_promoted_ids {
            if !self.roster_profile_admin_promoted_ids.contains(&cid) {
                self.roster_profile_admin_promoted_ids.push(cid);
            }
        }
    }
}

type KekCache = tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>;

impl crate::sync::runner::executor::DefaultSyncLaneExecutor {
    /// Drains pending signed-access side effects produced since the last call.
    #[must_use]
    pub fn take_signed_access_side_effects(&mut self) -> SignedAccessSideEffects {
        std::mem::take(&mut self.signed_access_side_effects)
    }

    /// Merges signed-access side effects produced by a verified projection read.
    pub fn record_signed_access_side_effects(&mut self, effects: SignedAccessSideEffects) {
        self.signed_access_side_effects.merge(effects);
    }

    pub(in crate::sync) fn take_removed_slot_states(
        &mut self,
        document_id: &str,
    ) -> Option<
        tearleads_core::canonical::StringMap<
            tearleads_client::subsystems::documents::RemovedSlotDetachState,
        >,
    > {
        self.removed_slot_states.remove(document_id)
    }

    pub(in crate::sync) fn restore_removed_slot_states(
        &mut self,
        document_id: &str,
        states: tearleads_core::canonical::StringMap<
            tearleads_client::subsystems::documents::RemovedSlotDetachState,
        >,
    ) {
        let _ = self
            .removed_slot_states
            .insert(document_id.to_owned(), states);
    }

    #[inline(never)]
    fn run_org_mutation_context(
        &mut self,
        author: &crate::sync::mutations::author::ContainerMutationAuthor,
        now_iso: &str,
        run: &mut dyn FnMut(
            &crate::sync::mutations::workflows::ContainerMutationContext<'_>,
            &mut KekCache,
        ),
    ) {
        let mut known_keks = std::mem::take(&mut self.known_container_keks);
        let sink = std::cell::RefCell::new(SignedAccessSideEffects::default());
        let scope = self.trust_scope_for_org(Some(&author.organization_id));
        let ctx = crate::sync::mutations::workflows::ContainerMutationContext {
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

    /// Runs `f` with an org-scoped [`crate::sync::mutations::workflows::ContainerMutationContext`]
    /// and mutable cached KEKs.
    pub(in crate::sync) fn with_org_mutation_context<T>(
        &mut self,
        author: &crate::sync::mutations::author::ContainerMutationAuthor,
        now_iso: &str,
        f: impl FnOnce(
            &crate::sync::mutations::workflows::ContainerMutationContext<'_>,
            &mut KekCache,
        ) -> Result<T, crate::sync::SyncError>,
    ) -> Result<T, crate::sync::SyncError> {
        let mut f = Some(f);
        let mut out = Err(crate::sync::SyncError::protocol(
            "org mutation context did not run",
        ));
        self.run_org_mutation_context(author, now_iso, &mut |ctx, keks| {
            if let Some(run) = f.take() {
                out = run(ctx, keks);
            }
        });
        out
    }
}
