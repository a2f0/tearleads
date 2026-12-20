//! The document as a detach sees it ([`super::step_attach_detach`]).

use std::collections::BTreeSet;

use crate::crdt::document_shape::list_recorded_attachment_slot_ids;
use crate::crdt::encode_version_vector;

use super::SyncError;
use super::document_pull::read_sendable_processed_cursor;
use super::step_http::{StepPorts, StepRuntimeDeps};
use super::tail_settlement::reconstruct_document_from_storage;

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
        live_slot_ids: list_recorded_attachment_slot_ids(&recon.doc)
            .into_iter()
            .collect(),
        vv,
        cursor,
    })
}
