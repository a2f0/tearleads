//! Candidate verification, download initiation, and AEAD decryption/persistence
//! step handlers for [`crate::sync::steps::attach::step_attach_recover::RecoverDetachedAttachmentsStepMachine`].

use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, PortError};
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;

use crate::sync::attachments::{
    BlobAttachmentSummaryWire, BlobDownloadDescriptorWire, DocumentAttachmentSlotIntent,
    HydrateAttachmentsInput, decrypt_verified_binding_bytes, parse_download_descriptor,
};
use crate::sync::documents::document_sync_wire::DocumentWriteAuthorizationEvidence;
use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::runner::executor_peer_collect::collect_missing_attachment_signer_users;
use crate::sync::runner::executor_peer_warmup::{
    PeerChainWarmupStep, warm_pinned_root_signers_from_storage,
};
use crate::sync::steps::attach::step_attach_hydrate_download::{
    BlobDownloadMode, BlobDownloadStep, HydrateDownloadLimits, advance_blob_download,
    start_blob_download_at, verify_attachment_binding_with_held_people,
};
use crate::sync::steps::attach::step_attach_recover::{
    ActiveCandidateDownload, RecoverDetachedAttachmentsResult,
    RecoverDetachedAttachmentsStepMachine, RecoverDetachedSource, RecoverDetachedTargetSlot,
    RecoverPhase, RecoveredDetachedAttachment, RecoveryWorkState,
};
use crate::sync::steps::attach::step_attach_recover_support::{
    MAX_RECOVERY_PAGES_PER_SLOT, build_recoverable_blob_path, build_recoverable_page_path,
    candidate_matches_target_metadata, expected_max_encrypted_bytes, is_fatal_recovery_error,
    maybe_record_candidate_incident, persist_recovered_attachment_slot,
};
use crate::sync::steps::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
    decode_step_raw_response, require_incoming_response,
};
use crate::sync::trust::held_people::HeldPeople;
use crate::sync::{SyncError, hex_lower};

struct VerifiedCandidateDownload {
    doc_auth: DocumentWriteAuthorizationEvidence,
    slot_intent: DocumentAttachmentSlotIntent,
    request: HttpRequest,
}

fn verify_candidate_and_build_desc_request<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    document_id: &str,
    organization_id: &str,
    doc_projection: VerifiedDocumentHeadRef<'_>,
    target: &RecoverDetachedTargetSlot,
    candidate: &BlobAttachmentSummaryWire,
    held: HeldPeople,
) -> Result<VerifiedCandidateDownload, SyncError> {
    let doc_auth = verify_attachment_binding_with_held_people(
        deps,
        document_id,
        &target.slot_id,
        organization_id,
        doc_projection,
        candidate,
        held,
    )?;
    let desc_path = build_recoverable_blob_path(document_id, &candidate.blob_id, "download")?;
    let max_encrypted = expected_max_encrypted_bytes(target.byte_length)?;
    let slot_intent = DocumentAttachmentSlotIntent {
        slot_id: target.slot_id.clone(),
        mime_type: target.mime_type.clone(),
        content_sha256: target.content_sha256.clone(),
        max_encrypted_bytes: Some(max_encrypted),
    };
    let request = deps
        .env
        .build_json_request(HttpMethod::Get, &desc_path, None, true)?;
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
    let api_bytes_path = build_recoverable_blob_path(document_id, &candidate.blob_id, "bytes")?;
    let resp = decode_step_json_response(raw)?;
    let desc = parse_download_descriptor(&resp, &candidate.blob_id)?;
    let (req, mode) =
        start_blob_download_at(deps, limits, slot_intent, candidate, &desc, &api_bytes_path)?;
    Ok((desc, req, mode))
}

struct CandidateDecryptInput<'a> {
    local_id: &'a str,
    document_id: &'a str,
    organization_id: &'a str,
    target: &'a RecoverDetachedTargetSlot,
    slot_intent: &'a DocumentAttachmentSlotIntent,
    doc_auth: &'a DocumentWriteAuthorizationEvidence,
    candidate: &'a BlobAttachmentSummaryWire,
}

fn decrypt_and_persist_candidate<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    input: &CandidateDecryptInput<'_>,
    ciphertext: &[u8],
) -> Result<Option<String>, SyncError> {
    let signers = deps
        .exec
        .signers_for_org(Some(input.organization_id))
        .into_owned();
    let keks = deps.exec.known_container_keks().clone();
    let held_slots = StringMap::new();
    let slots_slice = std::slice::from_ref(input.slot_intent);
    let plaintext = {
        let hydrate_input = HydrateAttachmentsInput {
            local_id: input.local_id,
            document_id: input.document_id,
            organization_id: input.organization_id,
            slots: slots_slice,
            held_slots: &held_slots,
            document_authorization: input.doc_auth,
            signer_public_keys: &signers,
            container_keks_by_epoch_id: &keks,
            rejected_served_bindings: deps.exec.rejected_served_bindings_mut(),
            now_iso: deps.env.now_iso,
        };
        decrypt_verified_binding_bytes(deps.crypto, input.candidate, &hydrate_input, ciphertext)?
    };
    if u64::try_from(plaintext.len()).ok() != Some(input.target.byte_length)
        || hex_lower(&sha256_bytes(&plaintext)) != input.target.content_sha256
    {
        return Ok(None);
    }
    let storage_key =
        persist_recovered_attachment_slot(deps, input.local_id, input.target, &plaintext)?;
    Ok(Some(storage_key))
}

impl RecoverDetachedAttachmentsStepMachine {
    pub(in crate::sync) fn step_drive_candidates<P: StepPorts>(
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
            let org = Some(state.organization_id.as_str());
            let mut missing = collect_missing_attachment_signer_users(
                &cand.summary,
                &deps.exec.signers_for_org(org),
            );
            if !missing.is_empty() {
                warm_pinned_root_signers_from_storage(deps, org, &missing)?;
                missing = collect_missing_attachment_signer_users(
                    &cand.summary,
                    &deps.exec.signers_for_org(org),
                );
            }
            let warmup = PeerChainWarmupStep::new_in(org, missing, &self.warmed_users).holding();
            if !warmup.is_empty() {
                self.phase = RecoverPhase::WarmCandidatePeers {
                    state,
                    candidate: Box::new(cand.summary),
                    warmup,
                };
                return Ok(None);
            }
            return Ok(self
                .verify_and_request_candidate(deps, state, cand.summary, HeldPeople::default())?
                .map(SyncStepProgress::NeedHttp));
        }
    }

    pub(in crate::sync) fn verify_and_request_candidate<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        state: Box<RecoveryWorkState>,
        candidate: BlobAttachmentSummaryWire,
        held: HeldPeople,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let Some(ref active) = state.active else {
            return Err(SyncError::protocol("missing active slot during verify"));
        };
        match verify_candidate_and_build_desc_request(
            deps,
            &self.document_id,
            &state.organization_id,
            VerifiedDocumentHeadRef::from_verified(&state.doc_projection),
            &active.target,
            &candidate,
            held,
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

    pub(in crate::sync) fn step_download_descriptor<P: StepPorts>(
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
                    download: ActiveCandidateDownload {
                        candidate,
                        doc_auth,
                        slot_intent,
                        desc,
                        mode,
                    },
                };
                Ok(Some(SyncStepProgress::NeedHttp(req)))
            }
            Err(err) => self.skip_candidate_on_error(deps, state, &candidate.blob_id, err),
        }
    }

    pub(in crate::sync) fn step_download_bytes<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut state: Box<RecoveryWorkState>,
        download: ActiveCandidateDownload,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<SyncStepProgress<RecoverDetachedAttachmentsResult>>, SyncError> {
        let ActiveCandidateDownload {
            candidate,
            doc_auth,
            slot_intent,
            desc,
            mode,
        } = download;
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
                    download: ActiveCandidateDownload {
                        candidate,
                        doc_auth,
                        slot_intent,
                        desc,
                        mode,
                    },
                };
                Ok(Some(SyncStepProgress::NeedHttp(req)))
            }
            Ok(BlobDownloadStep::Done(ciphertext)) => {
                let Some(ref active) = state.active else {
                    return Err(SyncError::protocol("missing active slot on decrypt"));
                };
                let target = active.target.clone();
                let decrypt_input = CandidateDecryptInput {
                    local_id: &self.local_id,
                    document_id: &self.document_id,
                    organization_id: &state.organization_id,
                    target: &target,
                    slot_intent: &slot_intent,
                    doc_auth: &doc_auth,
                    candidate: &candidate,
                };
                match decrypt_and_persist_candidate(deps, &decrypt_input, &ciphertext) {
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
