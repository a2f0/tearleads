//! The document as the detach step ([`super::DetachRemovedSlotsStep`]) sees it.

use std::collections::BTreeSet;

use tearleads_client::repos::document_runtime::restore_attachment_slots;
use tearleads_client::repos::waiting_moves::OutgoingWrites;
use tearleads_client::subsystems::documents::RemovedSlotDetachState;

use crate::crdt::document_shape::list_recorded_attachment_slot_ids;
use crate::crdt::encode_version_vector;

use crate::sync::SyncError;
use crate::sync::document_pull::read_sendable_processed_cursor;
use crate::sync::step_http::{StepPorts, StepRuntimeDeps};
use crate::sync::tail_settlement::reconstruct_document_from_storage;

use super::{DetachRemovedSlotsStep, DetachWorkState};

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

/// Whether `(local_id, document_id)` has any removed attachment slot that is
/// missing from the live Loro document and still needs detach reconciliation.
pub(in crate::sync) fn has_outgoing_detach<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    local_id: &str,
    document_id: &str,
) -> Result<bool, SyncError> {
    let app_kind = deps.exec.default_app_kind().to_owned();
    let persisted_slots = restore_attachment_slots(deps.storage, &app_kind, local_id, document_id)?;
    let has_in_memory = deps.exec.has_removed_slot_states(document_id);
    if !has_in_memory && persisted_slots.is_empty() {
        return Ok(false);
    }
    let document = read_document(deps, &app_kind, local_id, document_id)?;
    if persisted_slots
        .iter()
        .any(|slot_id| !document.live_slot_ids.contains(slot_id))
    {
        return Ok(true);
    }
    if let Some(slot_states) = deps.exec.take_removed_slot_states(document_id) {
        let any_removed = slot_states.iter().any(|(slot_id, state)| {
            *state != RemovedSlotDetachState::None && !document.live_slot_ids.contains(slot_id)
        });
        deps.exec
            .restore_removed_slot_states(document_id, slot_states);
        return Ok(any_removed);
    }
    Ok(false)
}

impl DetachRemovedSlotsStep {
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
