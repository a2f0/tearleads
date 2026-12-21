//! The document as the detach step ([`super::DetachRemovedSlotsStep`]) sees it.

use std::collections::BTreeSet;
use std::fmt;

use serde_json::Value;
use tearleads_client::repos::waiting_moves::OutgoingWrites;

use crate::crdt::document_shape::list_recorded_attachment_slot_ids;
use crate::crdt::encode_version_vector;

use crate::sync::SyncError;
use crate::sync::attachments::AttachmentAccessMaterial;
use crate::sync::document_pull::read_sendable_processed_cursor;
use crate::sync::step_http::{StepPorts, StepRuntimeDeps};
use crate::sync::tail_settlement::reconstruct_document_from_storage;

use super::{DetachPhase, DetachRemovedSlotsStep, DetachWorkState};

/// One read of the document. The check that a slot is still removed and the
/// version that the request carries come from the same read.
pub(super) struct DocumentRead {
    pub(super) live_slot_ids: BTreeSet<String>,
    pub(super) vv: String,
    pub(super) cursor: Option<String>,
}

pub(super) fn read_document<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
) -> Result<DocumentRead, SyncError> {
    let doc_peer_id = deps
        .exec
        .peer_id_for_document(deps.storage, app_kind, local_id)?;
    let recon = reconstruct_document_from_storage(deps.storage, app_kind, local_id, doc_peer_id)?;
    let vv = encode_version_vector(&recon.doc);
    let cursor =
        read_sendable_processed_cursor(deps.storage, app_kind, local_id, document_id, &vv)?;
    Ok(DocumentRead {
        live_slot_ids: tearleads_core::canonical::collect_btree_set(
            list_recorded_attachment_slot_ids(&recon.doc),
        ),
        vv,
        cursor,
    })
}

impl fmt::Debug for DetachRemovedSlotsStep {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DetachRemovedSlotsStep")
            .field("local_id", &self.local_id)
            .field("document_id", &self.document_id)
            .finish_non_exhaustive()
    }
}

impl DetachRemovedSlotsStep {
    #[must_use]
    pub(in crate::sync) fn new(
        local_id: String,
        document_id: String,
        doc_projection: Value,
        access: AttachmentAccessMaterial,
    ) -> Self {
        Self {
            local_id,
            document_id,
            doc_projection,
            access: Some(access),
            outgoing: OutgoingWrites::Send,
            phase: DetachPhase::Init,
        }
    }

    /// Read-only pruning mode for readers: reconciles missing recorded slots
    /// against `GET /documents/{id}/attachments` to forget already-detached
    /// remote slots without ever posting a `detach` mutation.
    #[must_use]
    pub(in crate::sync) fn prune_only(
        local_id: String,
        document_id: String,
        doc_projection: Value,
    ) -> Self {
        Self {
            local_id,
            document_id,
            doc_projection,
            access: None,
            outgoing: OutgoingWrites::ReadOnly,
            phase: DetachPhase::Init,
        }
    }
    /// Asked after the uploads, since the files are read again after them.
    pub(super) fn removals_wait_for_move<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<bool, SyncError> {
        self.outgoing = OutgoingWrites::Send.after_document_moves(
            deps.storage,
            &self.local_id,
            &self.document_id,
        )?;
        Ok(self.outgoing != OutgoingWrites::Send)
    }

    /// Reads the document again just before a detach goes out. Returns `false`,
    /// and drops the removal, when the slot was restored in the meantime.
    pub(super) fn still_removed<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
        state: &mut DetachWorkState,
        slot_id: &str,
    ) -> Result<bool, SyncError> {
        let document = read_document(deps, &state.app_kind, &self.local_id, &self.document_id)?;
        state.vv = document.vv;
        state.cursor = document.cursor;
        if document.live_slot_ids.contains(slot_id) {
            let _ = state.slot_states.remove(slot_id);
            return Ok(false);
        }
        Ok(true)
    }
}
