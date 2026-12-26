//! Coded `409 blob_bytes_missing` refusal tracking, slot loading, and
//! reconciliation for [`super::step_attach_hydrate::HydrateAttachmentsStep`].

use tearleads_client::ports::PortError;
use tearleads_client::repos::documents::{
    BLOB_BYTES_MISSING_REFUSAL_CODE, DocumentSyncFailure, get_document, set_document_sync_failure,
};
use tearleads_core::canonical::StringMap;

use crate::crdt::document_shape::list_document_attachments;

use super::SyncError;
use super::attachments::{
    BlobAttachmentSummaryWire, DocumentAttachmentSlotIntent, holds_every_attachment,
    missing_blob_binding_key, rejected_binding_key,
};
use super::step_http::{StepPorts, StepRuntimeDeps};
use super::tail_settlement::reconstruct_document_from_storage;

pub(super) struct MissingHydrateSlots {
    pub(super) slot_names: StringMap<String>,
    pub(super) slots: Vec<DocumentAttachmentSlotIntent>,
}

pub(super) fn load_missing_hydrate_slots<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    local_id: &str,
) -> Result<Option<MissingHydrateSlots>, SyncError> {
    let app_kind = deps.exec.default_app_kind().to_owned();
    let doc_peer_id = deps
        .exec
        .peer_id_for_document(deps.storage, &app_kind, local_id)?;
    let recon = reconstruct_document_from_storage(deps.storage, &app_kind, local_id, doc_peer_id)?;
    let doc_attachments = list_document_attachments(&recon.doc);
    if doc_attachments.is_empty()
        || holds_every_attachment(
            deps.storage,
            deps.blob_store.as_deref_mut(),
            local_id,
            &doc_attachments,
        )?
    {
        clear_blob_bytes_missing_if_set(deps, local_id)?;
        return Ok(None);
    }
    let slot_names = StringMap::from_pairs(
        doc_attachments
            .iter()
            .map(|a| (a.slot_id.clone(), a.name.clone())),
    );
    let slots = doc_attachments
        .into_iter()
        .map(|a| DocumentAttachmentSlotIntent {
            slot_id: a.slot_id,
            mime_type: a.mime_type,
            content_sha256: a.content_sha256,
            max_encrypted_bytes: None,
        })
        .collect();
    Ok(Some(MissingHydrateSlots { slot_names, slots }))
}

pub(super) fn is_blob_bytes_missing_error(err: &SyncError) -> bool {
    matches!(
        err,
        SyncError::HttpStatus(http)
            if http.status == 409 && http.code.as_deref() == Some(BLOB_BYTES_MISSING_REFUSAL_CODE)
    )
}

pub(super) fn reject_missing_blob_binding<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    slot: &DocumentAttachmentSlotIntent,
    binding: &BlobAttachmentSummaryWire,
    missing_message: &mut Option<String>,
    err: &SyncError,
) {
    let key = missing_blob_binding_key(&slot.slot_id, &binding.binding_id, &slot.content_sha256);
    let _ = deps.exec.rejected_served_bindings_mut().insert(key);
    missing_message.get_or_insert_with(|| err.to_string());
}

/// Settles a slot whose download exceeded local hydration limits. Returns
/// `true` when the failure is permanent (and any lost-file marker should be
/// remembered), or `false` when a retryable signed-URL error was deferred.
pub(super) fn settle_oversized_slot_download<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    slot: &DocumentAttachmentSlotIntent,
    binding: &BlobAttachmentSummaryWire,
    fallback_err: Option<SyncError>,
    missing_message: &mut Option<String>,
    deferred_error: &mut Option<SyncError>,
) -> bool {
    match fallback_err {
        Some(SyncError::HttpStatus(http)) if http.status == 403 => {
            // Wrap expired signed-URL 403 as a transient network error so lane
            // failure classification never mistakes it for `write_access_denied`.
            let _ = deferred_error.get_or_insert(SyncError::Port(PortError::Network(format!(
                "signed attachment download URL expired (HTTP 403): {}",
                http.message
            ))));
            false
        }
        Some(err) if err.is_transient_failure() => {
            let _ = deferred_error.get_or_insert(err);
            false
        }
        Some(err) if matches!(err, SyncError::HttpStatus(ref h) if h.status == 404) => {
            reject_missing_blob_binding(deps, slot, binding, missing_message, &err);
            true
        }
        _ => {
            let key =
                rejected_binding_key(&slot.slot_id, &binding.binding_id, &slot.content_sha256);
            let _ = deps.exec.rejected_served_bindings_mut().insert(key);
            true
        }
    }
}

pub(super) fn clear_blob_bytes_missing_if_set<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    local_id: &str,
) -> Result<(), SyncError> {
    let app_kind = deps.exec.default_app_kind().to_owned();
    if get_document(deps.storage, &app_kind, local_id)?
        .is_some_and(|doc| doc.sync_failure.is_blob_bytes_missing())
    {
        let _ = set_document_sync_failure(
            deps.storage,
            &app_kind,
            local_id,
            &DocumentSyncFailure::None,
            deps.env.now_iso,
        )?;
    }
    Ok(())
}

pub(super) fn reconcile_missing_blob_failure<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    local_id: &str,
    missing_message: Option<&str>,
    has_deferred_error: bool,
    slots: &[DocumentAttachmentSlotIntent],
    bindings: &[BlobAttachmentSummaryWire],
) -> Result<Option<String>, SyncError> {
    let app_kind = deps.exec.default_app_kind().to_owned();
    let has_missing_binding = slots.iter().any(|slot| {
        bindings
            .iter()
            .find(|b| b.slot_id == slot.slot_id)
            .is_some_and(|binding| {
                deps.exec
                    .rejected_served_bindings_mut()
                    .contains(&missing_blob_binding_key(
                        &slot.slot_id,
                        &binding.binding_id,
                        &slot.content_sha256,
                    ))
            })
    });
    if has_missing_binding {
        let message = missing_message.unwrap_or("Blob bytes not found").to_owned();
        let should_record = get_document(deps.storage, &app_kind, local_id)?.is_some_and(|doc| {
            matches!(doc.sync_failure, DocumentSyncFailure::None)
                || (missing_message.is_some() && doc.sync_failure.is_blob_bytes_missing())
        });
        if should_record {
            let failure = DocumentSyncFailure::Failed {
                code: Some(BLOB_BYTES_MISSING_REFUSAL_CODE.to_owned()),
                message: message.clone(),
                attempted_at: deps.env.now_iso.to_owned(),
            };
            let _ = set_document_sync_failure(
                deps.storage,
                &app_kind,
                local_id,
                &failure,
                deps.env.now_iso,
            )?;
        }
        return Ok(Some(message));
    }
    if !has_deferred_error {
        clear_blob_bytes_missing_if_set(deps, local_id)?;
    }
    Ok(None)
}
