//! Public diagnostic and result types for [`super::executor::DefaultSyncLaneExecutor`].

use std::fmt;

use serde_json::Value;
use zeroize::Zeroizing;

use super::document_write::DocumentCreateAck;

/// Diagnostic counters recorded by [`super::executor::DefaultSyncLaneExecutor`].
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
    pub(super) const fn incr_document_sync(&mut self) {
        self.document_syncs_run = self.document_syncs_run.saturating_add(1);
    }

    pub(super) const fn incr_attachment_sync(&mut self) {
        self.attachment_syncs_run = self.attachment_syncs_run.saturating_add(1);
    }

    pub(super) const fn incr_pull_page(&mut self) {
        self.pull_pages_applied = self.pull_pages_applied.saturating_add(1);
    }

    pub(super) const fn incr_rekey_retry(&mut self) {
        self.rekey_retries_run = self.rekey_retries_run.saturating_add(1);
    }

    pub(super) const fn incr_peer_rebase(&mut self) {
        self.peer_rebases_run = self.peer_rebases_run.saturating_add(1);
    }

    pub(super) const fn incr_stale_heal(&mut self) {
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

/// Result of [`super::executor::DefaultSyncLaneExecutor::create_document`].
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
