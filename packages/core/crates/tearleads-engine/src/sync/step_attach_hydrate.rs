//! Resumable Loro-driven attachment hydration sub-machine (`HydrateAttachmentsStep`).

use std::collections::VecDeque;
use std::fmt;

use serde_json::Value;
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, PortError};
use tearleads_core::canonical::{StringMap, StringSet};

use super::attachments::{
    BlobAttachmentSummaryWire, BlobDownloadDescriptorWire, DocumentAttachmentSlotIntent, HeldSlots,
    list_held_slots, parse_document_attachments_list, parse_download_descriptor,
    rejected_binding_key, slots_to_hydrate,
};
use super::executor::projection_org_id;
use super::executor_peer_collect::collect_missing_attachment_signer_users;
use super::executor_peer_warmup::{PeerChainWarmupStep, warm_pinned_root_signers_from_storage};
use super::step_attach_hydrate_download::{
    BlobDownloadMode, BlobDownloadStep, HydrateDownloadLimits, HydrateSlotTarget,
    HydratedAttachmentDownload, advance_blob_download, persist_completed_download,
    start_blob_download, verify_attachment_binding_and_request_download,
};
use super::step_attach_hydrate_missing::{
    MissingHydrateSlots, is_blob_bytes_missing_error, load_missing_hydrate_slots,
    reconcile_missing_blob_failure, reject_missing_blob_binding,
};
use super::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
    decode_step_raw_response, require_incoming_response,
};
use super::step_key_logs::HydrateContainerKeksStep;
use super::{SyncError, validate_path_segment};

struct HydrateWorkState {
    organization_id: String,
    slots: Vec<DocumentAttachmentSlotIntent>,
    bindings: Vec<BlobAttachmentSummaryWire>,
    held: HeldSlots,
    pending_slots: VecDeque<(DocumentAttachmentSlotIntent, BlobAttachmentSummaryWire)>,
}

enum HydratePhase {
    Init,
    HydrateHistoryKeks {
        slots: Vec<DocumentAttachmentSlotIntent>,
        sub: Box<HydrateContainerKeksStep>,
    },
    AwaitBindings {
        slots: Vec<DocumentAttachmentSlotIntent>,
    },
    DriveSlots(Box<HydrateWorkState>),
    WarmSlotPeers {
        state: Box<HydrateWorkState>,
        slot: DocumentAttachmentSlotIntent,
        binding: Box<BlobAttachmentSummaryWire>,
        warmup: PeerChainWarmupStep,
    },
    AwaitDownloadDescriptor {
        state: Box<HydrateWorkState>,
        slot: DocumentAttachmentSlotIntent,
        binding: Box<BlobAttachmentSummaryWire>,
    },
    AwaitDownloadBytes {
        state: Box<HydrateWorkState>,
        slot: DocumentAttachmentSlotIntent,
        binding: Box<BlobAttachmentSummaryWire>,
        desc: BlobDownloadDescriptorWire,
        mode: BlobDownloadMode,
    },
    Done,
}

/// Resumable sub-machine hydrating missing or updated attachment blobs declared in Loro.
pub(super) struct HydrateAttachmentsStep {
    local_id: String,
    document_id: String,
    doc_projection: Value,
    limits: HydrateDownloadLimits,
    slot_names: StringMap<String>,
    completed_downloads: Vec<HydratedAttachmentDownload>,
    /// Set while a lost file is fetched again: the key that stops a repeat.
    fetching_lost: Option<String>,
    /// Diagnostic message from a `409 blob_bytes_missing` refusal during this pass.
    missing_blob_bytes_message: Option<String>,
    /// Signed-URL error deferred when an oversized API fallback cannot run,
    /// so sibling slots still hydrate before the lane backs off and retries.
    deferred_fallback_error: Option<SyncError>,
    phase: HydratePhase,
}

impl fmt::Debug for HydrateAttachmentsStep {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HydrateAttachmentsStep")
            .field("local_id", &self.local_id)
            .field("document_id", &self.document_id)
            .finish_non_exhaustive()
    }
}

impl HydrateAttachmentsStep {
    #[must_use]
    pub(super) fn new(
        local_id: String,
        document_id: String,
        doc_projection: Value,
        limits: HydrateDownloadLimits,
    ) -> Self {
        Self {
            local_id,
            document_id,
            doc_projection,
            limits,
            slot_names: StringMap::new(),
            completed_downloads: Vec::new(),
            fetching_lost: None,
            missing_blob_bytes_message: None,
            deferred_fallback_error: None,
            phase: HydratePhase::Init,
        }
    }

    pub(super) fn take_completed_downloads(&mut self) -> Vec<HydratedAttachmentDownload> {
        std::mem::take(&mut self.completed_downloads)
    }

    pub(super) fn take_missing_blob_bytes_message(&mut self) -> Option<String> {
        self.missing_blob_bytes_message.take()
    }

    #[inline(never)]
    pub(super) fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut StringSet,
    ) -> Result<SyncStepProgress<()>, SyncError> {
        let result = self.advance(deps, incoming, warmed_users);
        if result.as_ref().is_err_and(|e| !e.is_transient_failure()) {
            self.remember_lost_file(deps);
        }
        result
    }

    /// The lost file was served or refused for good: this session asks only once.
    fn remember_lost_file<P: StepPorts>(&mut self, deps: &mut StepRuntimeDeps<'_, P>) {
        if let Some(key) = self.fetching_lost.take() {
            let _ = deps.exec.rejected_served_bindings_mut().insert(key);
        }
    }

    fn advance<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut StringSet,
    ) -> Result<SyncStepProgress<()>, SyncError> {
        loop {
            match std::mem::replace(&mut self.phase, HydratePhase::Done) {
                HydratePhase::Init => {
                    if !self.enter_init(deps)? {
                        return Ok(SyncStepProgress::Done(()));
                    }
                }
                HydratePhase::HydrateHistoryKeks { slots, mut sub } => {
                    match sub.step(deps, incoming.take())? {
                        SyncStepProgress::NeedHttp(req) => {
                            self.phase = HydratePhase::HydrateHistoryKeks { slots, sub };
                            return Ok(SyncStepProgress::NeedHttp(req));
                        }
                        SyncStepProgress::Done(()) => {
                            validate_path_segment(&self.document_id, "documentId")?;
                            let req = deps.env.build_json_request(
                                HttpMethod::Get,
                                &format!("/documents/{}/attachments", self.document_id),
                                None,
                                true,
                            )?;
                            self.phase = HydratePhase::AwaitBindings { slots };
                            return Ok(SyncStepProgress::NeedHttp(req));
                        }
                    }
                }
                HydratePhase::AwaitBindings { slots } => {
                    let raw = require_incoming_response(incoming.take(), "hydrate_list_bindings")?;
                    self.handle_bindings_list(deps, slots, raw)?;
                }
                HydratePhase::DriveSlots(state) => {
                    if let Some(progress) = self.drive_next_slot(deps, state, warmed_users)? {
                        return Ok(progress);
                    }
                }
                HydratePhase::WarmSlotPeers {
                    state,
                    slot,
                    binding,
                    mut warmup,
                } => match warmup.step(deps, incoming.take(), warmed_users)? {
                    SyncStepProgress::NeedHttp(req) => {
                        self.phase = HydratePhase::WarmSlotPeers {
                            state,
                            slot,
                            binding,
                            warmup,
                        };
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                    SyncStepProgress::Done(()) => {
                        let req = self.request_download(deps, &state, &slot, &binding)?;
                        self.phase = HydratePhase::AwaitDownloadDescriptor {
                            state,
                            slot,
                            binding,
                        };
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                },
                HydratePhase::AwaitDownloadDescriptor {
                    state,
                    slot,
                    binding,
                } => {
                    let raw = require_incoming_response(incoming.take(), "hydrate_download_desc")?;
                    let resp = decode_step_json_response(raw)?;
                    let desc = parse_download_descriptor(&resp, &binding.blob_id)?;
                    if let Some(req) =
                        self.start_slot_download(deps, desc, state, slot, binding, None)?
                    {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
                HydratePhase::AwaitDownloadBytes {
                    state,
                    slot,
                    binding,
                    desc,
                    mode,
                } => {
                    if let Some(req) = self.step_download_bytes(
                        deps,
                        state,
                        slot,
                        binding,
                        desc,
                        mode,
                        incoming.take(),
                    )? {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
                HydratePhase::Done => return Ok(SyncStepProgress::Done(())),
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn step_download_bytes<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        state: Box<HydrateWorkState>,
        slot: DocumentAttachmentSlotIntent,
        binding: Box<BlobAttachmentSummaryWire>,
        desc: BlobDownloadDescriptorWire,
        mode: BlobDownloadMode,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let raw = require_incoming_response(incoming, "hydrate_download_bytes")?;
        let resp = match decode_step_raw_response(raw) {
            Ok(resp) => resp,
            Err(err)
                if matches!(err, SyncError::HttpStatus(_) | SyncError::Port(_))
                    && matches!(
                        desc.source,
                        super::attachments::BlobDownloadSourceWire::SignedUrl { .. }
                    ) =>
            {
                let mut fallback_desc = desc;
                fallback_desc.source = super::attachments::BlobDownloadSourceWire::Api;
                return self.start_slot_download(
                    deps,
                    fallback_desc,
                    state,
                    slot,
                    binding,
                    Some(err),
                );
            }
            Err(err) if is_blob_bytes_missing_error(&err) => {
                // Skip missing-bytes slot so healthy sibling attachments still
                // hydrate; a replacement binding carries a new `binding_id`.
                reject_missing_blob_binding(
                    deps,
                    &slot,
                    &binding,
                    &mut self.missing_blob_bytes_message,
                    &err,
                );
                self.remember_lost_file(deps);
                self.phase = HydratePhase::DriveSlots(state);
                return Ok(None);
            }
            Err(err) => return Err(err),
        };
        match advance_blob_download(deps, self.limits, &slot, &binding, &desc, mode, resp)? {
            BlobDownloadStep::NeedNextChunk { req, mode } => {
                self.phase = HydratePhase::AwaitDownloadBytes {
                    state,
                    slot,
                    binding,
                    desc,
                    mode,
                };
                Ok(Some(req))
            }
            BlobDownloadStep::Done(ciphertext) => {
                self.remember_lost_file(deps);
                let target = HydrateSlotTarget {
                    local_id: &self.local_id,
                    document_id: &self.document_id,
                    organization_id: &state.organization_id,
                    slots: &state.slots,
                    held: &state.held,
                    slot_names: &self.slot_names,
                };
                if let Some(downloaded) = persist_completed_download(
                    deps,
                    &self.doc_projection,
                    &target,
                    &slot,
                    &binding,
                    &ciphertext,
                )? {
                    self.completed_downloads.push(downloaded);
                }
                self.phase = HydratePhase::DriveSlots(state);
                Ok(None)
            }
        }
    }

    fn drive_next_slot<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut state: Box<HydrateWorkState>,
        warmed_users: &StringSet,
    ) -> Result<Option<SyncStepProgress<()>>, SyncError> {
        let Some((slot, binding)) = state.pending_slots.pop_front() else {
            let msg = self.missing_blob_bytes_message.as_deref();
            self.missing_blob_bytes_message = reconcile_missing_blob_failure(
                deps,
                &self.local_id,
                msg,
                &state.slots,
                &state.bindings,
            )?;
            if let Some(err) = self.deferred_fallback_error.take() {
                return Err(err);
            }
            return Ok(Some(SyncStepProgress::Done(())));
        };
        self.fetching_lost = state.held.lost.get(&slot.slot_id).cloned();
        let org = Some(state.organization_id.as_str());
        let mut missing =
            collect_missing_attachment_signer_users(&binding, &deps.exec.signers_for_org(org));
        if !missing.is_empty() {
            warm_pinned_root_signers_from_storage(deps, org, &missing)?;
            missing =
                collect_missing_attachment_signer_users(&binding, &deps.exec.signers_for_org(org));
        }
        let warmup = PeerChainWarmupStep::new_in(org, missing, warmed_users);
        if !warmup.is_empty() {
            self.phase = HydratePhase::WarmSlotPeers {
                state,
                slot,
                binding: Box::new(binding),
                warmup,
            };
            return Ok(None);
        }
        let req = self.request_download(deps, &state, &slot, &binding)?;
        self.phase = HydratePhase::AwaitDownloadDescriptor {
            state,
            slot,
            binding: Box::new(binding),
        };
        Ok(Some(SyncStepProgress::NeedHttp(req)))
    }

    fn enter_init<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<bool, SyncError> {
        let Some(MissingHydrateSlots { slot_names, slots }) =
            load_missing_hydrate_slots(deps, &self.local_id)?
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

    fn handle_bindings_list<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        slots: Vec<DocumentAttachmentSlotIntent>,
        raw: Result<HttpResponse, PortError>,
    ) -> Result<(), SyncError> {
        let resp = decode_step_json_response(raw)?;
        let bindings = parse_document_attachments_list(&resp)?;
        let held = list_held_slots(
            deps.storage,
            deps.blob_store.as_deref_mut(),
            &self.local_id,
            deps.exec.rejected_served_bindings_mut(),
        )?;
        let organization_id = projection_org_id(&self.doc_projection)
            .ok_or_else(|| SyncError::protocol("documentManifest.state missing organizationId"))?
            .to_owned();
        let pending_slots = slots_to_hydrate(
            &slots,
            &bindings,
            &held,
            deps.exec.rejected_served_bindings_mut(),
        );
        self.phase = HydratePhase::DriveSlots(Box::new(HydrateWorkState {
            organization_id,
            slots,
            bindings,
            held,
            pending_slots,
        }));
        Ok(())
    }

    fn start_slot_download<P: StepPorts>(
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
                if let Some(err) = fallback_err {
                    // Keep unrejected so the lane retries a fresh signed URL after hydrating siblings.
                    let _ = self.deferred_fallback_error.get_or_insert(err);
                } else {
                    // Skip oversized slot so later slots hydrate without starving.
                    let key = rejected_binding_key(
                        &slot.slot_id,
                        &binding.binding_id,
                        &slot.content_sha256,
                    );
                    let _ = deps.exec.rejected_served_bindings_mut().insert(key);
                    self.remember_lost_file(deps);
                }
                self.phase = HydratePhase::DriveSlots(state);
                return Ok(None);
            }
            Err(err) => return Err(err),
        };
        self.phase = HydratePhase::AwaitDownloadBytes {
            state,
            slot,
            binding,
            desc,
            mode,
        };
        Ok(Some(req))
    }

    fn request_download<P: StepPorts>(
        &self,
        deps: &StepRuntimeDeps<'_, P>,
        state: &HydrateWorkState,
        slot: &DocumentAttachmentSlotIntent,
        binding: &BlobAttachmentSummaryWire,
    ) -> Result<HttpRequest, SyncError> {
        verify_attachment_binding_and_request_download(
            deps,
            &self.document_id,
            &self.doc_projection,
            &state.organization_id,
            slot,
            binding,
        )
    }
}
