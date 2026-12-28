//! Resumable Loro-driven attachment hydration sub-machine (`HydrateAttachmentsStep`).

use std::collections::VecDeque;
use std::fmt;

use serde_json::Value;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_core::canonical::{StringMap, StringSet};

use super::SyncError;
use super::attachments::{
    BlobAttachmentSummaryWire, BlobDownloadDescriptorWire, BlobDownloadSourceWire,
    DocumentAttachmentSlotIntent, HeldSlots, parse_download_descriptor,
};
use super::executor_peer_collect::collect_missing_attachment_signer_users;
use super::executor_peer_warmup::{PeerChainWarmupStep, warm_pinned_root_signers_from_storage};
use super::held_people::HeldPeople;
use super::step_attach_hydrate_download::{
    BlobDownloadMode, BlobDownloadStep, HydrateDownloadLimits, HydrateSlotTarget,
    HydratedAttachmentDownload, advance_blob_download, persist_hydrated_attachment_slot,
    verify_attachment_binding_and_request_download,
};
use super::step_attach_hydrate_missing::{
    is_blob_bytes_missing_error, reconcile_missing_blob_failure, reject_missing_blob_binding,
};
use super::step_attach_repair::RepairAttachmentTask;
use super::step_attach_stage::build_list_attachments_request;
use super::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
    decode_step_raw_response, require_incoming_response,
};
use super::step_key_logs::HydrateContainerKeksStep;

pub(super) struct HydrateWorkState {
    pub(super) organization_id: String,
    pub(super) slots: Vec<DocumentAttachmentSlotIntent>,
    pub(super) bindings: Vec<BlobAttachmentSummaryWire>,
    pub(super) held: HeldSlots,
    pub(super) pending_slots: VecDeque<(DocumentAttachmentSlotIntent, BlobAttachmentSummaryWire)>,
}

pub(super) enum HydratePhase {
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
    AwaitReportMissing {
        state: Box<HydrateWorkState>,
    },
    Done,
}

/// Resumable sub-machine hydrating missing or updated attachment blobs declared in Loro.
pub(super) struct HydrateAttachmentsStep {
    pub(super) local_id: String,
    pub(super) document_id: String,
    pub(super) doc_projection: Value,
    pub(super) limits: HydrateDownloadLimits,
    pub(super) check_repair: bool,
    pub(super) slot_names: StringMap<String>,
    pub(super) completed_downloads: Vec<HydratedAttachmentDownload>,
    pub(super) repair_tasks: Vec<RepairAttachmentTask>,
    /// Set while a lost file is fetched again: the key that stops a repeat.
    pub(super) fetching_lost: Option<String>,
    /// Diagnostic message from a `409 blob_bytes_missing` refusal during this pass.
    pub(super) missing_blob_bytes_message: Option<String>,
    /// Signed-URL error deferred when an oversized API fallback cannot run.
    pub(super) deferred_fallback_error: Option<SyncError>,
    pub(super) phase: HydratePhase,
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
            check_repair: false,
            slot_names: StringMap::new(),
            completed_downloads: Vec::new(),
            repair_tasks: Vec::new(),
            fetching_lost: None,
            missing_blob_bytes_message: None,
            deferred_fallback_error: None,
            phase: HydratePhase::Init,
        }
    }

    #[must_use]
    pub(super) const fn with_check_repair(mut self, check_repair: bool) -> Self {
        self.check_repair = check_repair;
        self
    }

    pub(super) fn take_completed_downloads(&mut self) -> Vec<HydratedAttachmentDownload> {
        std::mem::take(&mut self.completed_downloads)
    }

    pub(super) fn take_repair_tasks(&mut self) -> Vec<RepairAttachmentTask> {
        std::mem::take(&mut self.repair_tasks)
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
        if result
            .as_ref()
            .is_err_and(|e| !e.is_transient_failure() && !e.is_storage_full())
        {
            self.remember_lost_file(deps);
        }
        result
    }

    /// The lost file was served or refused for good: this session asks only once.
    pub(super) fn remember_lost_file<P: StepPorts>(&mut self, deps: &mut StepRuntimeDeps<'_, P>) {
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
                HydratePhase::HydrateHistoryKeks { slots, sub } => {
                    if let Some(req) = self.step_history_keks(deps, slots, sub, incoming.take())? {
                        return Ok(SyncStepProgress::NeedHttp(req));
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
                        let held = warmup.take_held();
                        let req = self.request_download(deps, &state, &slot, &binding, held)?;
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
                    let desc = parse_download_descriptor(
                        &decode_step_json_response(raw)?,
                        &binding.blob_id,
                    )?;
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
                HydratePhase::AwaitReportMissing { state } => {
                    let _ = incoming.take();
                    self.phase = HydratePhase::DriveSlots(state);
                }
                HydratePhase::Done => return Ok(SyncStepProgress::Done(())),
            }
        }
    }

    fn step_history_keks<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        slots: Vec<DocumentAttachmentSlotIntent>,
        mut sub: Box<HydrateContainerKeksStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        match sub.step(deps, incoming)? {
            SyncStepProgress::NeedHttp(req) => {
                self.phase = HydratePhase::HydrateHistoryKeks { slots, sub };
                Ok(Some(req))
            }
            SyncStepProgress::Done(()) => {
                let req = build_list_attachments_request(deps, &self.document_id)?;
                self.phase = HydratePhase::AwaitBindings { slots };
                Ok(Some(req))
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
                    && matches!(desc.source, BlobDownloadSourceWire::SignedUrl { .. }) =>
            {
                let mut fallback_desc = desc;
                fallback_desc.source = BlobDownloadSourceWire::Api;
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
                if let Some(downloaded) = persist_hydrated_attachment_slot(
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
                self.deferred_fallback_error.is_some(),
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
        let warmup = PeerChainWarmupStep::new_in(org, missing, warmed_users).holding();
        if !warmup.is_empty() {
            self.phase = HydratePhase::WarmSlotPeers {
                state,
                slot,
                binding: Box::new(binding),
                warmup,
            };
            return Ok(None);
        }
        let req = self.request_download(deps, &state, &slot, &binding, HeldPeople::default())?;
        self.phase = HydratePhase::AwaitDownloadDescriptor {
            state,
            slot,
            binding: Box::new(binding),
        };
        Ok(Some(SyncStepProgress::NeedHttp(req)))
    }

    fn request_download<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
        state: &HydrateWorkState,
        slot: &DocumentAttachmentSlotIntent,
        binding: &BlobAttachmentSummaryWire,
        held: HeldPeople,
    ) -> Result<HttpRequest, SyncError> {
        verify_attachment_binding_and_request_download(
            deps,
            &self.document_id,
            &self.doc_projection,
            &state.organization_id,
            slot,
            binding,
            held,
        )
    }
}
