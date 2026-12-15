//! Resumable Loro-driven attachment hydration sub-machine
//! ([`HydrateAttachmentsStep`]) with historical container KEK recovery,
//! on-demand peer chain warming, binding/header verification, and blob download.

use std::collections::{BTreeSet, VecDeque};
use std::fmt;

use serde_json::Value;
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::attachments::list_attachment_blob_projections;
use tearleads_core::canonical::StringMap;

use crate::crdt::document_shape::list_document_attachments;

use super::attachments::{
    AttachmentBindingVerifyInput, BlobAttachmentSummaryWire, BlobDownloadDescriptorWire,
    DocumentAttachmentSlotIntent, parse_document_attachments_list, parse_download_descriptor,
    rejected_binding_key, should_hydrate_slot, verify_attachment_binding_and_write_header,
};
use super::document_stale_heal_support::req_field;
use super::document_sync_wire::DocumentWriteAuthorizationEvidence;
use super::executor_authz::build_current_document_authorization;
use super::executor_peer_collect::collect_missing_attachment_signer_users;
use super::executor_peer_warmup::{PeerChainWarmupStep, warm_pinned_root_signers_from_storage};
use super::step_attach_hydrate_download::{
    BlobDownloadMode, BlobDownloadStep, HydrateDownloadLimits, HydrateSlotTarget,
    HydratedAttachmentDownload, advance_blob_download, persist_hydrated_attachment_slot,
    start_blob_download,
};
use super::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
    decode_step_raw_response, require_incoming_response,
};
use super::step_key_logs::HydrateContainerKeksStep;
use super::tail_settlement::reconstruct_document_from_storage;
use super::{SyncError, validate_path_segment};

struct HydrateWorkState {
    organization_id: String,
    slots: Vec<DocumentAttachmentSlotIntent>,
    held_slots: StringMap<(String, Option<String>)>,
    doc_auth: DocumentWriteAuthorizationEvidence,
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
            phase: HydratePhase::Init,
        }
    }

    pub(super) fn take_completed_downloads(&mut self) -> Vec<HydratedAttachmentDownload> {
        std::mem::take(&mut self.completed_downloads)
    }

    #[inline(never)]
    pub(super) fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut BTreeSet<String>,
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
                        let req =
                            self.verify_and_request_download(deps, &state, &slot, &binding)?;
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
                    if let Some(req) =
                        self.handle_download_descriptor(deps, state, slot, binding, raw)?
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
        let resp = decode_step_raw_response(raw)?;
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
                if let Some((storage_key, blob_id)) = persist_hydrated_attachment_slot(
                    deps,
                    &HydrateSlotTarget {
                        local_id: &self.local_id,
                        document_id: &self.document_id,
                        organization_id: &state.organization_id,
                        slots: &state.slots,
                        held_slots: &state.held_slots,
                        doc_auth: &state.doc_auth,
                    },
                    &slot,
                    &binding,
                    &ciphertext,
                )? && !state.held_slots.contains_key(&slot.slot_id)
                {
                    let file_name = self
                        .slot_names
                        .get(&slot.slot_id)
                        .cloned()
                        .unwrap_or_else(|| slot.slot_id.clone());
                    self.completed_downloads.push(HydratedAttachmentDownload {
                        slot_id: slot.slot_id,
                        file_name,
                        storage_key,
                        blob_id,
                    });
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
        warmed_users: &BTreeSet<String>,
    ) -> Result<Option<SyncStepProgress<()>>, SyncError> {
        let Some((slot, binding)) = state.pending_slots.pop_front() else {
            return Ok(Some(SyncStepProgress::Done(())));
        };
        let mut missing =
            collect_missing_attachment_signer_users(&binding, deps.exec.signer_public_keys());
        if !missing.is_empty() {
            warm_pinned_root_signers_from_storage(deps, &missing)?;
            missing =
                collect_missing_attachment_signer_users(&binding, deps.exec.signer_public_keys());
        }
        let warmup = PeerChainWarmupStep::new(missing, warmed_users);
        if !warmup.is_empty() {
            self.phase = HydratePhase::WarmSlotPeers {
                state,
                slot,
                binding: Box::new(binding),
                warmup,
            };
            return Ok(None);
        }
        let req = self.verify_and_request_download(deps, &state, &slot, &binding)?;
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
        let app_kind = deps.exec.default_app_kind().to_owned();
        let doc_peer_id =
            deps.exec
                .peer_id_for_document(deps.storage, &app_kind, &self.local_id)?;
        let recon = reconstruct_document_from_storage(
            deps.storage,
            &app_kind,
            &self.local_id,
            doc_peer_id,
        )?;
        let doc_attachments = list_document_attachments(&recon.doc);
        if doc_attachments.is_empty() {
            return Ok(false);
        }
        let projections = list_attachment_blob_projections(deps.storage, &self.local_id)?;
        let mut all_held = deps.blob_store.is_some();
        if all_held {
            let blob_store = deps
                .blob_store
                .as_deref_mut()
                .ok_or_else(|| SyncError::protocol("attachment sync missing blob store"))?;
            for att in &doc_attachments {
                let held = projections.iter().find(|p| {
                    p.slot_id == att.slot_id
                        && p.detached_at.is_none()
                        && !p.storage_key.is_empty()
                        && p.blob_id.as_deref().is_some_and(|b| !b.is_empty())
                        && p.content_sha256 == att.content_sha256
                });
                let Some(proj) = held else {
                    all_held = false;
                    break;
                };
                if !matches!(blob_store.open_byte_source(&proj.storage_key), Ok(Some(_))) {
                    all_held = false;
                    break;
                }
            }
        }
        if all_held {
            return Ok(false);
        }
        self.slot_names = StringMap::from_pairs(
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
        let mut held_slots: StringMap<(String, Option<String>)> = StringMap::new();
        for p in list_attachment_blob_projections(deps.storage, &self.local_id)? {
            let _ = held_slots.insert(p.slot_id, (p.storage_key, p.blob_id));
        }
        let state_obj = self
            .doc_projection
            .get("documentManifest")
            .and_then(|m| m.get("state"))
            .ok_or_else(|| SyncError::protocol("documentManifest missing state"))?;
        let organization_id =
            req_field(state_obj, "organizationId", "documentManifest.state")?.to_owned();
        let doc_auth =
            build_current_document_authorization(&self.doc_projection, deps.exec.group_policies())?;
        let mut pending_slots = VecDeque::new();
        for slot in &slots {
            if let Some(binding) = bindings.iter().find(|b| b.slot_id == slot.slot_id)
                && should_hydrate_slot(
                    slot,
                    binding,
                    &held_slots,
                    deps.exec.rejected_served_bindings_mut(),
                )
            {
                pending_slots.push_back((slot.clone(), binding.clone()));
            }
        }
        self.phase = HydratePhase::DriveSlots(Box::new(HydrateWorkState {
            organization_id,
            slots,
            held_slots,
            doc_auth,
            pending_slots,
        }));
        Ok(())
    }

    fn handle_download_descriptor<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        state: Box<HydrateWorkState>,
        slot: DocumentAttachmentSlotIntent,
        binding: Box<BlobAttachmentSummaryWire>,
        raw: Result<HttpResponse, PortError>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let resp = decode_step_json_response(raw)?;
        let desc = parse_download_descriptor(&resp, &binding.blob_id)?;
        let (req, mode) = match start_blob_download(deps, self.limits, &slot, &binding, &desc) {
            Ok(started) => started,
            Err(SyncError::BlobExceedsHydrationLimit { .. }) => {
                // Skip oversized slot so later slots hydrate without starving.
                let key =
                    rejected_binding_key(&slot.slot_id, &binding.binding_id, &slot.content_sha256);
                let _ = deps.exec.rejected_served_bindings_mut().insert(key);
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

    fn verify_and_request_download<P: StepPorts>(
        &self,
        deps: &StepRuntimeDeps<'_, P>,
        state: &HydrateWorkState,
        slot: &DocumentAttachmentSlotIntent,
        binding: &BlobAttachmentSummaryWire,
    ) -> Result<HttpRequest, SyncError> {
        let _verified =
            verify_attachment_binding_and_write_header(&AttachmentBindingVerifyInput {
                binding_id: &binding.binding_id,
                blob_id: &binding.blob_id,
                document_id: &self.document_id,
                slot_id: &slot.slot_id,
                previous_binding_id: binding.previous_binding_id.as_deref(),
                document_manifest_hash: &binding.document_manifest_hash,
                organization_id: &state.organization_id,
                binding_event_bundle: &binding.binding_event,
                write_header: &binding.write_header,
                content_key_epoch: binding.content_key_epoch,
                blob_kek_targets: &binding.blob_kek_targets,
                write_authorization: &binding.write_authorization,
                document_authorization: &state.doc_auth,
                signer_public_keys: deps.exec.signer_public_keys(),
            })?;
        validate_path_segment(&binding.blob_id, "blobId")?;
        deps.env.build_json_request(
            HttpMethod::Get,
            &format!("/blobs/{}/download", binding.blob_id),
            None,
            true,
        )
    }
}
