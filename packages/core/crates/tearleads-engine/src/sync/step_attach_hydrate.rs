//! Resumable Loro-driven attachment hydration sub-machine
//! ([`HydrateAttachmentsStep`]) with historical container KEK recovery,
//! on-demand peer chain warming, binding/header verification, and blob download.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fmt;

use serde_json::Value;
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, list_attachment_blob_projections,
    upsert_attachment_blob_projection,
};
use tearleads_core::hash::sha256_bytes;

use crate::crdt::document_shape::list_document_attachments;

use super::attachments::{
    AttachmentBindingVerifyInput, BlobAttachmentSummaryWire, BlobDownloadDescriptorWire,
    BlobDownloadSourceWire, DocumentAttachmentSlotIntent, HydrateAttachmentsInput,
    decrypt_verified_binding_bytes, parse_document_attachments_list, parse_download_descriptor,
    should_hydrate_slot, verify_attachment_binding_and_write_header,
};
use super::document_stale_heal_support::req_field;
use super::document_sync_wire::DocumentWriteAuthorizationEvidence;
use super::error::find_header;
use super::executor_authz::build_current_document_authorization;
use super::executor_peer_collect::collect_missing_attachment_signer_users;
use super::executor_peer_warmup::PeerChainWarmupStep;
use super::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
    decode_step_raw_response, require_incoming_response,
};
use super::step_key_logs::HydrateContainerKeksStep;
use super::tail_settlement::reconstruct_document_from_storage;
use super::{SyncError, hex_lower, validate_path_segment};

struct HydrateWorkState {
    organization_id: String,
    slots: Vec<DocumentAttachmentSlotIntent>,
    held_slots: BTreeMap<String, (String, Option<String>)>,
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
    },
    Done,
}

/// Resumable sub-machine hydrating missing or updated attachment blobs declared in Loro.
pub(super) struct HydrateAttachmentsStep {
    local_id: String,
    document_id: String,
    doc_projection: Value,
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
    pub(super) fn new(local_id: String, document_id: String, doc_projection: Value) -> Self {
        Self {
            local_id,
            document_id,
            doc_projection,
            phase: HydratePhase::Init,
        }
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
                    let req = self.handle_download_descriptor(deps, state, slot, binding, raw)?;
                    return Ok(SyncStepProgress::NeedHttp(req));
                }
                HydratePhase::AwaitDownloadBytes {
                    state,
                    slot,
                    binding,
                    desc,
                } => {
                    let raw = require_incoming_response(incoming.take(), "hydrate_download_bytes")?;
                    let resp = decode_step_raw_response(raw)?;
                    self.finish_hydrate_slot(deps, &state, &slot, &binding, &desc, &resp)?;
                    self.phase = HydratePhase::DriveSlots(state);
                }
                HydratePhase::Done => return Ok(SyncStepProgress::Done(())),
            }
        }
    }

    fn drive_next_slot<P: StepPorts>(
        &mut self,
        deps: &StepRuntimeDeps<'_, P>,
        mut state: Box<HydrateWorkState>,
        warmed_users: &BTreeSet<String>,
    ) -> Result<Option<SyncStepProgress<()>>, SyncError> {
        let Some((slot, binding)) = state.pending_slots.pop_front() else {
            return Ok(Some(SyncStepProgress::Done(())));
        };
        let missing =
            collect_missing_attachment_signer_users(&binding, deps.exec.signer_public_keys());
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
        let mut held_slots: BTreeMap<String, (String, Option<String>)> = BTreeMap::new();
        for p in list_attachment_blob_projections(deps.storage, &self.local_id)? {
            let _ = held_slots.insert(p.slot_id, (p.storage_key, p.blob_id));
        }
        let state_obj = self
            .doc_projection
            .get("documentManifest")
            .and_then(|m| m.get("state"))
            .ok_or_else(|| SyncError::Protocol("documentManifest missing state".to_owned()))?;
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
        deps: &StepRuntimeDeps<'_, P>,
        state: Box<HydrateWorkState>,
        slot: DocumentAttachmentSlotIntent,
        binding: Box<BlobAttachmentSummaryWire>,
        raw: Result<HttpResponse, PortError>,
    ) -> Result<HttpRequest, SyncError> {
        let resp = decode_step_json_response(raw)?;
        let desc = parse_download_descriptor(&resp, &binding.blob_id)?;
        if let Some(limit) = slot.max_encrypted_bytes
            && desc.byte_length > limit
        {
            return Err(SyncError::Protocol(format!(
                "blob {} size {} exceeds max expected encrypted bytes {limit}",
                binding.blob_id, desc.byte_length
            )));
        }
        let req = match &desc.source {
            BlobDownloadSourceWire::SignedUrl { url, .. } => {
                deps.env.build_get_raw_bytes(url, false)?
            }
            BlobDownloadSourceWire::Api => deps
                .env
                .build_get_raw_bytes(&format!("/blobs/{}/bytes", binding.blob_id), true)?,
        };
        self.phase = HydratePhase::AwaitDownloadBytes {
            state,
            slot,
            binding,
            desc,
        };
        Ok(req)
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

    fn finish_hydrate_slot<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
        state: &HydrateWorkState,
        slot: &DocumentAttachmentSlotIntent,
        binding: &BlobAttachmentSummaryWire,
        desc: &BlobDownloadDescriptorWire,
        raw_resp: &HttpResponse,
    ) -> Result<(), SyncError> {
        validate_downloaded_ciphertext(slot, binding, desc, raw_resp)?;
        let signers = deps.exec.signer_public_keys().clone();
        let keks = deps.exec.known_container_keks().clone();
        let input = HydrateAttachmentsInput {
            local_id: &self.local_id,
            document_id: &self.document_id,
            organization_id: &state.organization_id,
            slots: &state.slots,
            held_slots: &state.held_slots,
            document_authorization: &state.doc_auth,
            signer_public_keys: &signers,
            container_keks_by_epoch_id: &keks,
            rejected_served_bindings: deps.exec.rejected_served_bindings_mut(),
            now_iso: deps.env.now_iso,
        };
        let plaintext =
            decrypt_verified_binding_bytes(deps.crypto, binding, &input, &raw_resp.body)?;
        let content_sha256 = hex_lower(&sha256_bytes(&plaintext));
        if content_sha256 != slot.content_sha256 && state.held_slots.contains_key(&slot.slot_id) {
            deps.exec.rejected_served_bindings_mut().insert((
                slot.slot_id.clone(),
                binding.binding_id.clone(),
                slot.content_sha256.clone(),
            ));
            return Ok(());
        }
        let storage_key = format!("blob-{}", binding.blob_id);
        let replacing_different_key = state
            .held_slots
            .get(&slot.slot_id)
            .map(|(old_key, _)| old_key.as_str())
            != Some(storage_key.as_str());
        let blob_store = deps
            .blob_store
            .as_deref_mut()
            .ok_or_else(|| SyncError::Protocol("attachment sync missing blob store".to_owned()))?;
        blob_store
            .write_blob(&storage_key, &plaintext)
            .map_err(|e| SyncError::Crypto(format!("failed to persist hydrated blob: {e}")))?;
        if let Err(err) = upsert_attachment_blob_projection(
            deps.storage,
            &AttachmentBlobProjectionRecord {
                local_id: self.local_id.clone(),
                slot_id: slot.slot_id.clone(),
                blob_id: Some(binding.blob_id.clone()),
                storage_key: storage_key.clone(),
                mime_type: slot.mime_type.clone(),
                byte_length: i64::try_from(plaintext.len()).unwrap_or(i64::MAX),
                content_sha256,
                updated_at: deps.env.now_iso.to_owned(),
                detached_at: None,
            },
        ) {
            if replacing_different_key {
                let _ = blob_store.delete_blob(&storage_key);
            }
            return Err(err.into());
        }
        if let Some((old_storage_key, _)) = state.held_slots.get(&slot.slot_id)
            && old_storage_key != &storage_key
        {
            let _ = blob_store.delete_blob(old_storage_key);
        }
        Ok(())
    }
}

fn validate_downloaded_ciphertext(
    slot: &DocumentAttachmentSlotIntent,
    binding: &BlobAttachmentSummaryWire,
    desc: &BlobDownloadDescriptorWire,
    raw_resp: &HttpResponse,
) -> Result<(), SyncError> {
    let actual_len = u64::try_from(raw_resp.body.len()).unwrap_or(u64::MAX);
    if let Some(limit) = slot.max_encrypted_bytes
        && actual_len > limit
    {
        return Err(SyncError::Protocol(format!(
            "downloaded blob {} size {actual_len} exceeds max expected encrypted bytes {limit}",
            binding.blob_id
        )));
    }
    if actual_len != desc.byte_length {
        return Err(SyncError::Protocol(format!(
            "downloaded blob {} byte length mismatch",
            binding.blob_id
        )));
    }
    if matches!(desc.source, BlobDownloadSourceWire::Api)
        && let Some(hdr_sha) = find_header(&raw_resp.headers, "x-tearleads-blob-sha256")
        && hdr_sha.trim() != desc.sha256
    {
        return Err(SyncError::Protocol(
            "X-Tearleads-Blob-Sha256 mismatch".to_owned(),
        ));
    }
    let actual_ct_sha = hex_lower(&sha256_bytes(&raw_resp.body));
    if actual_ct_sha != desc.sha256 {
        return Err(SyncError::Crypto(format!(
            "downloaded blob {} sha256 mismatch",
            binding.blob_id
        )));
    }
    if binding
        .write_header
        .get("ciphertextHash")
        .and_then(Value::as_str)
        != Some(actual_ct_sha.as_str())
    {
        return Err(SyncError::Crypto(
            "attachment writeHeader ciphertextHash does not match downloaded blob".to_owned(),
        ));
    }
    Ok(())
}
