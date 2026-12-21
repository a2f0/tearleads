//! Resumable pending attachment upload + multipart staging + atomic bind
//! sub-machine ([`UploadPendingAttachmentsStep`]) for [`super::step_attach::AttachmentSyncStepMachine`].

use std::collections::{BTreeSet, VecDeque};

use std::fmt;
use tearleads_core::canonical::StringMap;

use serde_json::Value;
use tearleads_client::ports::{HttpMethod, HttpResponse, PortError};
use tearleads_client::repos::attachments::{
    PendingAttachmentRecord, list_attachment_blob_projections, list_pending_attachments,
};
use tearleads_client::repos::document_runtime::restore_attachment_slots;
use tearleads_client::repos::waiting_moves::OutgoingWrites;

use super::attachments::{
    AttachmentAccessMaterial, MAX_DOCUMENT_VERSION_REFRESHES, PreparedBindEnvelope,
    is_multipart_stage_replaceable, parse_document_attachments_list, parse_multipart_stage,
};
use super::folder_key_currency::assert_linked_folder_keys_current;
use super::mutations::stale_document_folders::StaleDocumentFolders;
use super::signed_places::outgoing_for_place;
use super::step_attach_bind::{
    BindPostOutcome, settle_adopt_bindings_response, settle_bind_post_response,
    verify_grant_and_build_put, verify_part_put_etag,
};
use super::step_attach_stage::{
    ActiveAttachmentUpload, NextPartAction, PreparedStageStart, build_signed_bind_http_request,
    prepare_next_part_action, prepare_pending_upload_start,
};
use super::step_doc::DocumentSyncStepMachine;
use super::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
    require_incoming_response,
};
use super::step_key_logs::HydrateContainerKeksStep;
use super::step_projection::FetchVerifiedProjectionStep;
use super::{SyncError, validate_path_segment};

pub(super) enum UploadPendingOutcome {
    Ready {
        doc_projection: Value,
        access: Box<AttachmentAccessMaterial>,
        /// Whether a move made meanwhile keeps back what was added since.
        outgoing: OutgoingWrites,
    },
    /// A 409 projection refresh revealed the user no longer holds verified write
    /// access; hand the refreshed projection back to `AttachmentSync` before
    /// constructing write wrap targets.
    AccessLost(Value),
}

/// Whether the files of a document may be sent under `projection`.
#[inline(never)]
pub(super) fn outgoing_attachments<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    local_id: &str,
    document_id: &str,
    projection: &Value,
) -> Result<OutgoingWrites, SyncError> {
    let outgoing =
        OutgoingWrites::Send.after_document_moves(deps.storage, local_id, document_id)?;
    outgoing_for_place(
        outgoing,
        deps.exec,
        deps.storage,
        deps.exec.default_app_kind(),
        local_id,
        projection,
    )
}

pub(super) enum UploadPhase {
    StartRound,
    AwaitExistingBindings {
        pending_rows: Vec<PendingAttachmentRecord>,
    },
    NextPending,
    AwaitResumeStage {
        active: Box<ActiveAttachmentUpload>,
        resume_stage_id: String,
    },
    AwaitAdoptBindings {
        active: Box<ActiveAttachmentUpload>,
    },
    AwaitInitiateStage {
        active: Box<ActiveAttachmentUpload>,
    },
    DriveParts {
        active: Box<ActiveAttachmentUpload>,
    },
    AwaitPartGrant {
        active: Box<ActiveAttachmentUpload>,
        part_num: u32,
        part_bytes: Vec<u8>,
        md5: String,
    },
    AwaitPartPut {
        active: Box<ActiveAttachmentUpload>,
    },
    StartBind {
        active: Box<ActiveAttachmentUpload>,
    },
    AwaitBindPost {
        active: Box<ActiveAttachmentUpload>,
        prepared: Box<PreparedBindEnvelope>,
    },
    RefreshBindAccess {
        active: Box<ActiveAttachmentUpload>,
        sub: Box<FetchVerifiedProjectionStep>,
    },
    RunDocSyncRetry(Box<DocumentSyncStepMachine>),
    RefreshProjectionAfterDocSync(Box<FetchVerifiedProjectionStep>),
    HydrateKeksAfterDocSync(Box<HydrateContainerKeksStep>),
}

/// Resumable sub-machine uploading and binding all pending attachments for a document.
pub(super) struct UploadPendingAttachmentsStep {
    pub(super) local_id: String,
    pub(super) document_id: String,
    pub(super) doc_projection: Value,
    pub(super) access: AttachmentAccessMaterial,
    version_round: u32,
    existing_bindings: StringMap<String>,
    pending_queue: VecDeque<PendingAttachmentRecord>,
    need_doc_sync_retry: bool,
    pub(super) phase: UploadPhase,
}

impl fmt::Debug for UploadPendingAttachmentsStep {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("UploadPendingAttachmentsStep")
            .field("local_id", &self.local_id)
            .field("document_id", &self.document_id)
            .field("version_round", &self.version_round)
            .field("remaining_pending", &self.pending_queue.len())
            .finish_non_exhaustive()
    }
}

impl UploadPendingAttachmentsStep {
    #[must_use]
    pub(super) fn new(
        local_id: String,
        document_id: String,
        doc_projection: Value,
        access: AttachmentAccessMaterial,
    ) -> Self {
        Self {
            local_id,
            document_id,
            doc_projection,
            access,
            version_round: 0,
            existing_bindings: StringMap::new(),
            pending_queue: VecDeque::new(),
            need_doc_sync_retry: false,
            phase: UploadPhase::StartRound,
        }
    }

    #[inline(never)]
    pub(super) fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut BTreeSet<String>,
    ) -> Result<SyncStepProgress<UploadPendingOutcome>, SyncError> {
        loop {
            if let Some(progress) = self.step_phase(deps, incoming.take(), warmed_users)? {
                return Ok(progress);
            }
        }
    }

    #[inline(never)]
    fn step_phase<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut BTreeSet<String>,
    ) -> Result<Option<SyncStepProgress<UploadPendingOutcome>>, SyncError> {
        match std::mem::replace(&mut self.phase, UploadPhase::StartRound) {
            UploadPhase::StartRound => self.step_start_round(deps),
            UploadPhase::AwaitExistingBindings { pending_rows } => {
                let raw = require_incoming_response(incoming, "upload_list_bindings")?;
                let resp = decode_step_json_response(raw)?;
                self.existing_bindings = StringMap::from_pairs(
                    parse_document_attachments_list(&resp)?
                        .into_iter()
                        .map(|b| (b.slot_id, b.binding_id)),
                );
                self.pending_queue = pending_rows.into_iter().collect();
                self.phase = UploadPhase::NextPending;
                Ok(None)
            }
            UploadPhase::NextPending => self.step_next_pending(deps),
            UploadPhase::AwaitResumeStage {
                active,
                resume_stage_id,
            } => self.step_resume_stage(deps, active, &resume_stage_id, incoming),
            UploadPhase::AwaitAdoptBindings { mut active } => {
                let raw = require_incoming_response(incoming, "attach_adopt_bindings")?;
                if settle_adopt_bindings_response(deps, &self.document_id, &mut active, raw)? {
                    self.need_doc_sync_retry = true;
                }
                self.phase = UploadPhase::NextPending;
                Ok(None)
            }
            UploadPhase::AwaitInitiateStage { active } => {
                let raw = require_incoming_response(incoming, "attach_init_stage")?;
                let stage = parse_multipart_stage(&decode_step_json_response(raw)?, false)?;
                if stage.organization_id != active.plan.organization_id
                    || stage.byte_length != active.plan.encrypted_byte_length
                    || stage.sha256 != active.plan.encrypted_sha256
                {
                    return Err(SyncError::Protocol(
                        "multipart blob stage initiation response disagrees with request"
                            .to_owned(),
                    ));
                }
                self.enter_after_stage(deps, active, stage)?;
                Ok(None)
            }
            other => self.step_parts_and_bind(deps, other, incoming, warmed_users),
        }
    }

    pub(super) fn finished(
        &mut self,
        outgoing: OutgoingWrites,
    ) -> SyncStepProgress<UploadPendingOutcome> {
        SyncStepProgress::Done(UploadPendingOutcome::Ready {
            doc_projection: std::mem::take(&mut self.doc_projection),
            access: Box::new(self.access.clone()),
            outgoing,
        })
    }

    fn step_start_round<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<Option<SyncStepProgress<UploadPendingOutcome>>, SyncError> {
        let pending_rows = list_pending_attachments(deps.storage, &self.local_id)?;
        if pending_rows.is_empty() {
            return Ok(Some(self.finished(OutgoingWrites::Send)));
        }
        // Asked in every round, since each reads the list of files again.
        let outgoing = outgoing_attachments(
            deps,
            &self.local_id,
            &self.document_id,
            &self.doc_projection,
        )?;
        if outgoing != OutgoingWrites::Send {
            return Ok(Some(self.finished(outgoing)));
        }
        // Before any file is sent, as its key could not be wrapped afterwards.
        self.assert_folder_keys_current(deps)?;
        let app_kind = deps.exec.default_app_kind();
        let projections = list_attachment_blob_projections(deps.storage, &self.local_id)?;
        let recorded = tearleads_core::canonical::collect_btree_set(restore_attachment_slots(
            deps.storage,
            app_kind,
            &self.local_id,
            &self.document_id,
        )?);
        let all_fresh = pending_rows.iter().all(|row| {
            !row.requeued
                && row.upload.is_none()
                && !recorded.contains(&row.slot_id)
                && !projections
                    .iter()
                    .any(|p| p.slot_id == row.slot_id && p.blob_id.is_some())
        });
        self.need_doc_sync_retry = false;
        if all_fresh {
            self.existing_bindings.clear();
            self.pending_queue = pending_rows.into_iter().collect();
            self.phase = UploadPhase::NextPending;
            return Ok(None);
        }
        validate_path_segment(&self.document_id, "documentId")?;
        let req = deps.env.build_json_request(
            HttpMethod::Get,
            &format!("/documents/{}/attachments", self.document_id),
            None,
            true,
        )?;
        self.phase = UploadPhase::AwaitExistingBindings { pending_rows };
        Ok(Some(SyncStepProgress::NeedHttp(req)))
    }

    /// Refuses to go on, until the next pass, if the key of a folder is outdated.
    fn assert_folder_keys_current<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<(), SyncError> {
        let groups = deps.exec.group_policies();
        let stale = StaleDocumentFolders::of(deps.storage, &self.doc_projection, groups)?;
        assert_linked_folder_keys_current(&self.doc_projection, stale)
    }

    fn step_next_pending<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<Option<SyncStepProgress<UploadPendingOutcome>>, SyncError> {
        let Some(pending) = self.pending_queue.pop_front() else {
            if !self.need_doc_sync_retry {
                return Ok(Some(self.finished(OutgoingWrites::Send)));
            }
            if self.version_round >= MAX_DOCUMENT_VERSION_REFRESHES {
                return Err(SyncError::Protocol(format!(
                    "attachment upload exhausted {MAX_DOCUMENT_VERSION_REFRESHES} document version refreshes for {}",
                    self.document_id
                )));
            }
            self.version_round = self.version_round.saturating_add(1);
            let app_kind = deps.exec.default_app_kind().to_owned();
            self.phase = UploadPhase::RunDocSyncRetry(Box::new(DocumentSyncStepMachine::new(
                app_kind,
                self.local_id.clone(),
                self.document_id.clone(),
            )));
            return Ok(None);
        };
        let expected = self.existing_bindings.get(&pending.slot_id).cloned();
        match prepare_pending_upload_start(
            deps,
            &self.local_id,
            &self.document_id,
            &self.access,
            expected,
            pending,
        )? {
            PreparedStageStart::SkipSlot => {
                self.phase = UploadPhase::NextPending;
                Ok(None)
            }
            PreparedStageStart::ResumeStage {
                active,
                resume_stage_id,
                req,
            } => {
                self.phase = UploadPhase::AwaitResumeStage {
                    active,
                    resume_stage_id,
                };
                Ok(Some(SyncStepProgress::NeedHttp(req)))
            }
            PreparedStageStart::InitiateStage { active, req } => {
                self.phase = UploadPhase::AwaitInitiateStage { active };
                Ok(Some(SyncStepProgress::NeedHttp(req)))
            }
        }
    }

    fn step_resume_stage<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        active: Box<ActiveAttachmentUpload>,
        resume_stage_id: &str,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<SyncStepProgress<UploadPendingOutcome>>, SyncError> {
        let raw = require_incoming_response(incoming, "attach_resume_stage")?;
        match decode_step_json_response(raw) {
            Ok(resp) => {
                let stage = parse_multipart_stage(&resp, true)?;
                if stage.stage_id != resume_stage_id
                    || stage.organization_id != active.plan.organization_id
                    || stage.byte_length != active.plan.encrypted_byte_length
                    || stage.sha256 != active.plan.encrypted_sha256
                {
                    return Err(SyncError::Protocol(
                        "multipart blob resume stage response disagrees with persisted metadata"
                            .to_owned(),
                    ));
                }
                self.enter_after_stage(deps, active, stage)?;
                Ok(None)
            }
            Err(err) if is_multipart_stage_replaceable(&err) => {
                validate_path_segment(&self.document_id, "documentId")?;
                let req = deps.env.build_json_request(
                    HttpMethod::Get,
                    &format!("/documents/{}/attachments", self.document_id),
                    None,
                    true,
                )?;
                self.phase = UploadPhase::AwaitAdoptBindings { active };
                Ok(Some(SyncStepProgress::NeedHttp(req)))
            }
            Err(err) => Err(err),
        }
    }

    fn step_parts_and_bind<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        phase: UploadPhase,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut BTreeSet<String>,
    ) -> Result<Option<SyncStepProgress<UploadPendingOutcome>>, SyncError> {
        match phase {
            UploadPhase::DriveParts { mut active } => {
                match prepare_next_part_action(deps, &mut active)? {
                    NextPartAction::AllUploaded => {
                        self.phase = UploadPhase::StartBind { active };
                        Ok(None)
                    }
                    NextPartAction::PutPart { req } => {
                        self.phase = UploadPhase::AwaitPartPut { active };
                        Ok(Some(SyncStepProgress::NeedHttp(req)))
                    }
                    NextPartAction::RequestGrant {
                        part_num,
                        part_bytes,
                        md5,
                        req,
                    } => {
                        self.phase = UploadPhase::AwaitPartGrant {
                            active,
                            part_num,
                            part_bytes,
                            md5,
                        };
                        Ok(Some(SyncStepProgress::NeedHttp(req)))
                    }
                }
            }
            UploadPhase::AwaitPartGrant {
                active,
                part_num,
                part_bytes,
                md5,
            } => {
                let raw = require_incoming_response(incoming, "attach_part_grant")?;
                let req =
                    verify_grant_and_build_put(deps, &active, raw, part_num, part_bytes, &md5)?;
                self.phase = UploadPhase::AwaitPartPut { active };
                Ok(Some(SyncStepProgress::NeedHttp(req)))
            }
            UploadPhase::AwaitPartPut { mut active } => {
                verify_part_put_etag(require_incoming_response(incoming, "attach_part_put")?)?;
                active.next_part_idx = active.next_part_idx.saturating_add(1);
                self.phase = UploadPhase::DriveParts { active };
                Ok(None)
            }
            UploadPhase::StartBind { mut active } => {
                // The document and its groups may have been read again meanwhile.
                self.assert_folder_keys_current(deps)?;
                let (req, prepared) =
                    build_signed_bind_http_request(deps, &self.document_id, &mut active)?;
                self.phase = UploadPhase::AwaitBindPost {
                    active,
                    prepared: Box::new(prepared),
                };
                Ok(Some(SyncStepProgress::NeedHttp(req)))
            }
            UploadPhase::AwaitBindPost {
                mut active,
                prepared,
            } => {
                let raw = require_incoming_response(incoming, "attach_bind_post")?;
                match settle_bind_post_response(deps, &mut active, &prepared, raw)? {
                    BindPostOutcome::Bound => self.phase = UploadPhase::NextPending,
                    BindPostOutcome::RefreshAccess => {
                        deps.exec.remove_verified_doc_projection(&self.document_id);
                        self.phase = UploadPhase::RefreshBindAccess {
                            active,
                            sub: Box::new(FetchVerifiedProjectionStep::document(
                                self.document_id.clone(),
                            )),
                        };
                    }
                    BindPostOutcome::DocumentChanged => {
                        deps.exec.remove_verified_doc_projection(&self.document_id);
                        self.need_doc_sync_retry = true;
                        self.phase = UploadPhase::NextPending;
                    }
                }
                Ok(None)
            }
            other => self.step_retry_phases(deps, other, incoming, warmed_users),
        }
    }
}
