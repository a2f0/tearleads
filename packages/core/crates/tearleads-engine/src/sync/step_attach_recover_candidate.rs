//! Candidate verification, download initiation, and AEAD decryption/persistence
//! step handlers for [`super::step_attach_recover::RecoverDetachedAttachmentsStepMachine`].

use serde_json::Value;
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, PortError};
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;

use super::attachments::{
    AttachmentBindingVerifyInput, BlobAttachmentSummaryWire, BlobDownloadDescriptorWire,
    DocumentAttachmentSlotIntent, HydrateAttachmentsInput, decrypt_verified_binding_bytes,
    parse_download_descriptor, verify_attachment_binding_and_write_header,
};
use super::document_sync_wire::DocumentWriteAuthorizationEvidence;
use super::executor_authz::build_attachment_document_authorization;
use super::executor_peer_collect::collect_missing_attachment_signer_users;
use super::executor_peer_warmup::{PeerChainWarmupStep, warm_pinned_root_signers_from_storage};
use super::step_attach_hydrate_download::{
    BlobDownloadMode, BlobDownloadStep, HydrateDownloadLimits, advance_blob_download,
    start_blob_download_at,
};
use super::step_attach_recover::{
    RecoverDetachedAttachmentsResult, RecoverDetachedAttachmentsStepMachine, RecoverDetachedSource,
    RecoverDetachedTargetSlot, RecoverPhase, RecoveredDetachedAttachment, RecoveryWorkState,
};
use super::step_attach_recover_support::{
    MAX_RECOVERY_PAGES_PER_SLOT, build_recoverable_page_path, candidate_matches_target_metadata,
    expected_max_encrypted_bytes, is_fatal_recovery_error, maybe_record_candidate_incident,
    persist_recovered_attachment_slot,
};
use super::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
    decode_step_raw_response, require_incoming_response,
};
use super::{SyncError, hex_lower, validate_path_segment};

struct VerifiedCandidateDownload {
    doc_auth: DocumentWriteAuthorizationEvidence,
    slot_intent: DocumentAttachmentSlotIntent,
    request: HttpRequest,
}

fn verify_candidate_and_build_desc_request<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    document_id: &str,
    organization_id: &str,
    doc_projection: &Value,
    target: &RecoverDetachedTargetSlot,
    candidate: &BlobAttachmentSummaryWire,
) -> Result<VerifiedCandidateDownload, SyncError> {
    let doc_auth = build_attachment_document_authorization(
        doc_projection,
        &candidate.document_manifest_hash,
        deps.exec.group_policies(),
    )?;
    let _verified = verify_attachment_binding_and_write_header(&AttachmentBindingVerifyInput {
        binding_id: &candidate.binding_id,
        blob_id: &candidate.blob_id,
        document_id,
        slot_id: &target.slot_id,
        previous_binding_id: candidate.previous_binding_id.as_deref(),
        document_manifest_hash: &candidate.document_manifest_hash,
        organization_id,
        binding_event_bundle: &candidate.binding_event,
        write_header: &candidate.write_header,
        content_key_epoch: candidate.content_key_epoch,
        blob_kek_targets: &candidate.blob_kek_targets,
        write_authorization: &candidate.write_authorization,
        document_authorization: &doc_auth,
        signer_public_keys: deps.exec.signer_public_keys(),
    })?;
    validate_path_segment(&candidate.blob_id, "blobId")?;
    let max_encrypted = expected_max_encrypted_bytes(target.byte_length)?;
    let slot_intent = DocumentAttachmentSlotIntent {
        slot_id: target.slot_id.clone(),
        mime_type: target.mime_type.clone(),
        content_sha256: target.content_sha256.clone(),
        max_encrypted_bytes: Some(max_encrypted),
    };
    let request = deps.env.build_json_request(
        HttpMethod::Get,
        &format!(
            "/documents/{document_id}/attachments/recoverable/{}/download",
            candidate.blob_id
        ),
        None,
        true,
    )?;
    Ok(VerifiedCandidateDownload {
        doc_auth,
        slot_intent,
        request,
    })
}

fn start_candidate_download<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    limits: HydrateDownloadLimits,
    document_id: &str,
    slot_intent: &DocumentAttachmentSlotIntent,
    candidate: &BlobAttachmentSummaryWire,
    raw: Result<HttpResponse, PortError>,
) -> Result<(BlobDownloadDescriptorWire, HttpRequest, BlobDownloadMode), SyncError> {
    let api_bytes_path = format!(
        "/documents/{document_id}/attachments/recoverable/{}/bytes",
        candidate.blob_id
    );
    let resp = decode_step_json_response(raw)?;
    let desc = parse_download_descriptor(&resp, &candidate.blob_id)?;
    let (req, mode) =
        start_blob_download_at(deps, limits, slot_intent, candidate, &desc, &api_bytes_path)?;
    Ok((desc, req, mode))
}

#[allow(clippy::too_many_arguments)]
fn decrypt_and_persist_candidate<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    local_id: &str,
    document_id: &str,
    organization_id: &str,
    target: &RecoverDetachedTargetSlot,
    slot_intent: &DocumentAttachmentSlotIntent,
    doc_auth: &DocumentWriteAuthorizationEvidence,
    candidate: &BlobAttachmentSummaryWire,
    ciphertext: &[u8],
) -> Result<Option<String>, SyncError> {
    let signers = deps.exec.signer_public_keys().clone();
    let keks = deps.exec.known_container_keks().clone();
    let held_slots = StringMap::new();
    let slots_slice = std::slice::from_ref(slot_intent);
    let plaintext = {
        let input = HydrateAttachmentsInput {
            local_id,
            document_id,
            organization_id,
            slots: slots_slice,
            held_slots: &held_slots,
            document_authorization: doc_auth,
            signer_public_keys: &signers,
            container_keks_by_epoch_id: &keks,
            rejected_served_bindings: deps.exec.rejected_served_bindings_mut(),
            now_iso: deps.env.now_iso,
        };
        decrypt_verified_binding_bytes(deps.crypto, candidate, &input, ciphertext)?
    };
    if u64::try_from(plaintext.len()).ok() != Some(target.byte_length)
        || hex_lower(&sha256_bytes(&plaintext)) != target.content_sha256
    {
        return Ok(None);
    }
    let storage_key = persist_recovered_attachment_slot(deps, local_id, target, &plaintext)?;
    Ok(Some(storage_key))
}

impl RecoverDetachedAttachmentsStepMachine {
    pub(super) fn step_drive_candidates<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut state: Box<RecoveryWorkState>,
    ) -> Result<Option<SyncStepProgress<RecoverDetachedAttachmentsResult>>, SyncError> {
        loop {
            let next_cand = state.active.as_mut().and_then(|a| a.candidates.pop_front());
            let Some(cand) = next_cand else {
                let Some(active) = state.active.as_mut() else {
                    self.phase = RecoverPhase::DriveSlot(state);
                    return Ok(None);
                };
                if let Some(next_cursor) = active.next_cursor.take()
                    && active.page_index + 1 < MAX_RECOVERY_PAGES_PER_SLOT
                {
                    active.page_index += 1;
                    let path = build_recoverable_page_path(
                        &self.document_id,
                        &active.target.slot_id,
                        Some(&next_cursor),
                    )?;
                    active.cursor = Some(next_cursor);
                    let req = deps
                        .env
                        .build_json_request(HttpMethod::Get, &path, None, true)?;
                    self.phase = RecoverPhase::AwaitRecoverablePage(state);
                    return Ok(Some(SyncStepProgress::NeedHttp(req)));
                }
                self.unrecovered_slot_ids
                    .push(active.target.slot_id.clone());
                state.active = None;
                self.phase = RecoverPhase::DriveSlot(state);
                return Ok(None);
            };
            let Some(active) = state.active.as_mut() else {
                return Err(SyncError::protocol("missing active slot during recovery"));
            };
            if cand.summary.slot_id != active.target.slot_id
                || !active.tried_blob_ids.insert(cand.summary.blob_id.clone())
                || !candidate_matches_target_metadata(&active.target, &cand.summary)
            {
                continue;
            }
            let mut missing = collect_missing_attachment_signer_users(
                &cand.summary,
                deps.exec.signer_public_keys(),
            );
            if !missing.is_empty() {
                warm_pinned_root_signers_from_storage(deps, &missing)?;
                missing = collect_missing_attachment_signer_users(
                    &cand.summary,
                    deps.exec.signer_public_keys(),
                );
            }
            let warmup = PeerChainWarmupStep::new(missing, &self.warmed_users);
            if !warmup.is_empty() {
                self.phase = RecoverPhase::WarmCandidatePeers {
                    state,
                    candidate: Box::new(cand.summary),
                    warmup,
                };
                return Ok(None);
            }
            return Ok(self
                .verify_and_request_candidate(deps, state, cand.summary)?
                .map(SyncStepProgress::NeedHttp));
        }
    }

    pub(super) fn verify_and_request_candidate<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        state: Box<RecoveryWorkState>,
        candidate: BlobAttachmentSummaryWire,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let Some(ref active) = state.active else {
            return Err(SyncError::protocol("missing active slot during verify"));
        };
        match verify_candidate_and_build_desc_request(
            deps,
            &self.document_id,
            &state.organization_id,
            &state.doc_projection,
            &active.target,
            &candidate,
        ) {
            Ok(verified) => {
                self.phase = RecoverPhase::AwaitDownloadDescriptor {
                    state,
                    candidate: Box::new(candidate),
                    doc_auth: Box::new(verified.doc_auth),
                    slot_intent: verified.slot_intent,
                };
                Ok(Some(verified.request))
            }
            Err(err) if is_fatal_recovery_error(&err) => Err(err),
            Err(err) => {
                maybe_record_candidate_incident(
                    deps,
                    &state.organization_id,
                    &candidate.blob_id,
                    &err,
                );
                self.phase = RecoverPhase::DriveCandidates(state);
                Ok(None)
            }
        }
    }

    pub(super) fn step_download_descriptor<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        state: Box<RecoveryWorkState>,
        candidate: Box<BlobAttachmentSummaryWire>,
        doc_auth: Box<DocumentWriteAuthorizationEvidence>,
        slot_intent: DocumentAttachmentSlotIntent,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<SyncStepProgress<RecoverDetachedAttachmentsResult>>, SyncError> {
        let raw = require_incoming_response(incoming, "recover_download_desc")?;
        match start_candidate_download(
            deps,
            self.limits,
            &self.document_id,
            &slot_intent,
            &candidate,
            raw,
        ) {
            Ok((desc, req, mode)) => {
                self.phase = RecoverPhase::AwaitDownloadBytes {
                    state,
                    candidate,
                    doc_auth,
                    slot_intent,
                    desc,
                    mode,
                };
                Ok(Some(SyncStepProgress::NeedHttp(req)))
            }
            Err(err) => self.skip_candidate_on_error(deps, state, &candidate.blob_id, err),
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn step_download_bytes<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut state: Box<RecoveryWorkState>,
        candidate: Box<BlobAttachmentSummaryWire>,
        doc_auth: Box<DocumentWriteAuthorizationEvidence>,
        slot_intent: DocumentAttachmentSlotIntent,
        desc: BlobDownloadDescriptorWire,
        mode: BlobDownloadMode,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<SyncStepProgress<RecoverDetachedAttachmentsResult>>, SyncError> {
        let raw = require_incoming_response(incoming, "recover_download_bytes")?;
        let step_res = decode_step_raw_response(raw).and_then(|resp| {
            advance_blob_download(
                deps,
                self.limits,
                &slot_intent,
                &candidate,
                &desc,
                mode,
                resp,
            )
        });
        match step_res {
            Ok(BlobDownloadStep::NeedNextChunk { req, mode }) => {
                self.phase = RecoverPhase::AwaitDownloadBytes {
                    state,
                    candidate,
                    doc_auth,
                    slot_intent,
                    desc,
                    mode,
                };
                Ok(Some(SyncStepProgress::NeedHttp(req)))
            }
            Ok(BlobDownloadStep::Done(ciphertext)) => {
                let Some(ref active) = state.active else {
                    return Err(SyncError::protocol("missing active slot on decrypt"));
                };
                let target = active.target.clone();
                match decrypt_and_persist_candidate(
                    deps,
                    &self.local_id,
                    &self.document_id,
                    &state.organization_id,
                    &target,
                    &slot_intent,
                    &doc_auth,
                    &candidate,
                    &ciphertext,
                ) {
                    Ok(Some(storage_key)) => {
                        self.recovered.push(RecoveredDetachedAttachment {
                            slot_id: target.slot_id,
                            storage_key,
                            source: RecoverDetachedSource::Remote,
                            source_blob_id: Some(candidate.blob_id),
                        });
                        state.active = None;
                        self.phase = RecoverPhase::DriveSlot(state);
                        Ok(None)
                    }
                    Ok(None) => {
                        self.phase = RecoverPhase::DriveCandidates(state);
                        Ok(None)
                    }
                    Err(err) => self.skip_candidate_on_error(deps, state, &candidate.blob_id, err),
                }
            }
            Err(err) => self.skip_candidate_on_error(deps, state, &candidate.blob_id, err),
        }
    }
}
