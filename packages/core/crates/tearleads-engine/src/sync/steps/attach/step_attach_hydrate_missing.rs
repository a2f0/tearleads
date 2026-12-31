//! Coded `409 blob_bytes_missing` refusal tracking, slot loading, and
//! reconciliation for [`crate::sync::steps::attach::step_attach_hydrate::HydrateAttachmentsStep`].

use std::collections::VecDeque;

use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::documents::{
    BLOB_BYTES_MISSING_REFUSAL_CODE, DocumentSyncFailure, get_document, set_document_sync_failure,
};
use tearleads_core::canonical::StringMap;

use crate::crdt::document_shape::list_document_attachments;

use crate::sync::SyncError;
use crate::sync::attachments::{
    BlobAttachmentSummaryWire, BlobDownloadDescriptorWire, DocumentAttachmentSlotIntent, HeldSlots,
    holds_every_attachment, list_held_slots, missing_blob_binding_key,
    parse_document_attachments_list, rejected_binding_key, slots_to_hydrate,
};
use crate::sync::documents::tail_settlement::reconstruct_document_from_storage;
use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::runner::executor::projection_org_id;
use crate::sync::steps::attach::step_attach_hydrate::{
    ActiveHydrateDownload, HydrateAttachmentsStep, HydratePhase, HydrateWorkState,
};
use crate::sync::steps::attach::step_attach_hydrate_download::start_blob_download;
use crate::sync::steps::attach::step_attach_repair::{
    RepairAttachmentTask, collect_repairable_missing_blobs,
};
use crate::sync::steps::step_http::{StepPorts, StepRuntimeDeps, decode_step_json_response};
use crate::sync::steps::step_key_logs::HydrateContainerKeksStep;
use crate::sync::validate_path_segment;

pub(in crate::sync) struct HydrateBindingsPlan {
    pub(in crate::sync) organization_id: String,
    pub(in crate::sync) bindings: Vec<BlobAttachmentSummaryWire>,
    pub(in crate::sync) held: HeldSlots,
    pub(in crate::sync) pending_slots:
        VecDeque<(DocumentAttachmentSlotIntent, BlobAttachmentSummaryWire)>,
    pub(in crate::sync) repair_tasks: Vec<RepairAttachmentTask>,
}

pub(in crate::sync) fn build_hydrate_bindings_plan<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    local_id: &str,
    doc_projection: VerifiedDocumentHeadRef<'_>,
    slots: &[DocumentAttachmentSlotIntent],
    slot_names: &StringMap<String>,
    check_repair: bool,
    raw: Result<HttpResponse, PortError>,
) -> Result<HydrateBindingsPlan, SyncError> {
    let resp = decode_step_json_response(raw)?;
    let bindings = parse_document_attachments_list(&resp)?;
    let held = list_held_slots(
        deps.storage,
        deps.blob_store.as_deref_mut(),
        local_id,
        deps.exec.rejected_served_bindings_mut(),
    )?;
    let organization_id = projection_org_id(crate::sync::ServedProjectionRef::from_wire(
        doc_projection.as_projection(),
    ))
    .ok_or_else(|| SyncError::protocol("documentManifest.state missing organizationId"))?
    .to_owned();
    let repair_tasks = if check_repair {
        collect_repairable_missing_blobs(deps, local_id, slots, &bindings, &held, slot_names)?
    } else {
        Vec::new()
    };
    let pending_slots = slots_to_hydrate(
        slots,
        &bindings,
        &held,
        deps.exec.rejected_served_bindings_mut(),
    );
    Ok(HydrateBindingsPlan {
        organization_id,
        bindings,
        held,
        pending_slots,
        repair_tasks,
    })
}

pub(in crate::sync) struct MissingHydrateSlots {
    pub(in crate::sync) slot_names: StringMap<String>,
    pub(in crate::sync) slots: Vec<DocumentAttachmentSlotIntent>,
}

pub(in crate::sync) fn load_missing_hydrate_slots<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    local_id: &str,
    check_repair: bool,
) -> Result<Option<MissingHydrateSlots>, SyncError> {
    let app_kind = deps.exec.default_app_kind().to_owned();
    let doc_peer_id = deps
        .exec
        .peer_id_for_document(deps.storage, &app_kind, local_id)?;
    let recon = reconstruct_document_from_storage(deps.storage, &app_kind, local_id, doc_peer_id)?;
    let doc_attachments = list_document_attachments(&recon.doc);
    if doc_attachments.is_empty() {
        clear_blob_bytes_missing_if_set(deps, local_id)?;
        return Ok(None);
    }
    let holds_all = holds_every_attachment(
        deps.storage,
        deps.blob_store.as_deref_mut(),
        local_id,
        &doc_attachments,
    )?;
    if holds_all {
        clear_blob_bytes_missing_if_set(deps, local_id)?;
        if !check_repair {
            return Ok(None);
        }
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

pub(in crate::sync) fn is_blob_bytes_missing_error(err: &SyncError) -> bool {
    matches!(
        err,
        SyncError::HttpStatus(http)
            if http.status == 409 && http.code.as_deref() == Some(BLOB_BYTES_MISSING_REFUSAL_CODE)
    )
}

pub(in crate::sync) fn reject_missing_blob_binding<P: StepPorts>(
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

/// Outcome of settling an oversized download / signed-URL fallback failure.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(in crate::sync) enum OversizedSettleOutcome {
    /// Permanent skip (truly oversized); remember any lost-file marker.
    Rejected,
    /// Object-store `404` on oversized signed-URL fallback; remember marker and
    /// send a best-effort `POST /blobs/{blobId}/report-missing`.
    Missing404,
    /// Signed-URL failure deferred so the lane backs off and retries.
    Deferred,
}

/// Settles a slot whose download exceeded local hydration limits.
pub(in crate::sync) fn settle_oversized_slot_download<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    slot: &DocumentAttachmentSlotIntent,
    binding: &BlobAttachmentSummaryWire,
    fallback_err: Option<SyncError>,
    missing_message: &mut Option<String>,
    deferred_error: &mut Option<SyncError>,
) -> OversizedSettleOutcome {
    match fallback_err {
        Some(SyncError::HttpStatus(http)) if http.status == 403 => {
            // Wrap expired signed-URL 403 as a transient network error so lane
            // failure classification never mistakes it for `write_access_denied`.
            let _ = deferred_error.get_or_insert(SyncError::Port(PortError::Network(format!(
                "signed attachment download URL expired (HTTP 403): {}",
                http.message
            ))));
            OversizedSettleOutcome::Deferred
        }
        Some(err) if matches!(err, SyncError::HttpStatus(ref h) if h.status == 404) => {
            reject_missing_blob_binding(deps, slot, binding, missing_message, &err);
            OversizedSettleOutcome::Missing404
        }
        Some(err) => {
            let _ = deferred_error.get_or_insert(err);
            OversizedSettleOutcome::Deferred
        }
        None => {
            let key =
                rejected_binding_key(&slot.slot_id, &binding.binding_id, &slot.content_sha256);
            let _ = deps.exec.rejected_served_bindings_mut().insert(key);
            OversizedSettleOutcome::Rejected
        }
    }
}

pub(in crate::sync) fn clear_blob_bytes_missing_if_set<P: StepPorts>(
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

pub(in crate::sync) fn reconcile_missing_blob_failure<P: StepPorts>(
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

impl HydrateAttachmentsStep {
    pub(in crate::sync) fn enter_init<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<bool, SyncError> {
        let Some(MissingHydrateSlots { slot_names, slots }) =
            load_missing_hydrate_slots(deps, &self.local_id, self.check_repair)?
        else {
            return Ok(false);
        };
        self.slot_names = slot_names;
        self.phase = HydratePhase::HydrateHistoryKeks {
            slots,
            sub: Box::new(HydrateContainerKeksStep::new(
                self.doc_projection.clone(),
                true,
                false,
            )),
        };
        Ok(true)
    }

    pub(in crate::sync) fn handle_bindings_list<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        slots: Vec<DocumentAttachmentSlotIntent>,
        raw: Result<HttpResponse, PortError>,
    ) -> Result<(), SyncError> {
        let HydrateBindingsPlan {
            organization_id,
            bindings,
            held,
            pending_slots,
            repair_tasks,
        } = build_hydrate_bindings_plan(
            deps,
            &self.local_id,
            VerifiedDocumentHeadRef::from_verified(&self.doc_projection),
            &slots,
            &self.slot_names,
            self.check_repair,
            raw,
        )?;
        self.repair_tasks = repair_tasks;
        self.phase = HydratePhase::DriveSlots(Box::new(HydrateWorkState {
            organization_id,
            slots,
            bindings,
            held,
            pending_slots,
        }));
        Ok(())
    }

    pub(in crate::sync) fn start_slot_download<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        desc: BlobDownloadDescriptorWire,
        state: Box<HydrateWorkState>,
        slot: DocumentAttachmentSlotIntent,
        binding: Box<BlobAttachmentSummaryWire>,
        fallback_err: Option<SyncError>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let (req, mode) = match start_blob_download(deps, self.limits, &slot, &binding, &desc) {
            Ok(started) => started,
            Err(SyncError::BlobExceedsHydrationLimit(_)) => {
                match settle_oversized_slot_download(
                    deps,
                    &slot,
                    &binding,
                    fallback_err,
                    &mut self.missing_blob_bytes_message,
                    &mut self.deferred_fallback_error,
                ) {
                    OversizedSettleOutcome::Rejected => self.remember_lost_file(deps),
                    OversizedSettleOutcome::Deferred => self.fetching_lost = None,
                    OversizedSettleOutcome::Missing404 => {
                        self.remember_lost_file(deps);
                        if let Some(req) = build_report_missing_request(deps, &binding.blob_id) {
                            self.phase = HydratePhase::AwaitReportMissing { state };
                            return Ok(Some(req));
                        }
                    }
                }
                self.phase = HydratePhase::DriveSlots(state);
                return Ok(None);
            }
            Err(err) => return Err(err),
        };
        self.phase = HydratePhase::AwaitDownloadBytes {
            state,
            download: ActiveHydrateDownload {
                slot,
                binding,
                desc,
                mode,
            },
        };
        Ok(Some(req))
    }
}

/// Builds a best-effort `POST /blobs/{blobId}/report-missing` request after an
/// oversized signed-URL download returns storage `404`.
fn build_report_missing_request<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    blob_id: &str,
) -> Option<HttpRequest> {
    validate_path_segment(blob_id, "blobId").ok()?;
    deps.env
        .build_json_request(
            HttpMethod::Post,
            &format!("/blobs/{blob_id}/report-missing"),
            None,
            true,
        )
        .ok()
}
