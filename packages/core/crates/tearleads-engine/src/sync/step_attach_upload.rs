//! Resumable pending attachment upload + multipart staging + atomic bind
//! sub-machine ([`UploadPendingAttachmentsStep`]) for [`super::step_attach::AttachmentSyncStepMachine`].

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fmt;

use serde_json::Value;
use tearleads_client::ports::{HttpMethod, HttpResponse, PortError};
use tearleads_client::repos::attachments::{PendingAttachmentRecord, list_pending_attachments};

use super::attachments::{
    AttachmentAccessMaterial, MAX_DOCUMENT_VERSION_REFRESHES, MultipartStageStatusWire,
    PreparedBindEnvelope, is_multipart_stage_replaceable, parse_document_attachments_list,
    parse_multipart_stage,
};
use super::executor_keys::build_attachment_access_material;
use super::step_attach_bind::{
    BindPostOutcome, StageActivation, activate_stage_for_upload, settle_adopt_bindings_response,
    settle_bind_post_response, verify_grant_and_build_put, verify_part_put_etag,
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

pub(super) struct UploadPendingOutcome {
    pub(super) doc_projection: Value,
    pub(super) access: AttachmentAccessMaterial,
}

enum UploadPhase {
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
    local_id: String,
    document_id: String,
    doc_projection: Value,
    access: AttachmentAccessMaterial,
    version_round: u32,
    existing_bindings: BTreeMap<String, String>,
    pending_queue: VecDeque<PendingAttachmentRecord>,
    need_doc_sync_retry: bool,
    phase: UploadPhase,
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
            existing_bindings: BTreeMap::new(),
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
                self.existing_bindings = parse_document_attachments_list(&resp)?
                    .into_iter()
                    .map(|b| (b.slot_id, b.binding_id))
                    .collect();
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

    fn step_start_round<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<Option<SyncStepProgress<UploadPendingOutcome>>, SyncError> {
        let pending_rows = list_pending_attachments(deps.storage, &self.local_id)?;
        if pending_rows.is_empty() {
            return Ok(Some(SyncStepProgress::Done(UploadPendingOutcome {
                doc_projection: std::mem::take(&mut self.doc_projection),
                access: self.access.clone(),
            })));
        }
        validate_path_segment(&self.document_id, "documentId")?;
        let req = deps.env.build_json_request(
            HttpMethod::Get,
            &format!("/documents/{}/attachments", self.document_id),
            None,
            true,
        )?;
        self.need_doc_sync_retry = false;
        self.phase = UploadPhase::AwaitExistingBindings { pending_rows };
        Ok(Some(SyncStepProgress::NeedHttp(req)))
    }

    fn step_next_pending<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<Option<SyncStepProgress<UploadPendingOutcome>>, SyncError> {
        let Some(pending) = self.pending_queue.pop_front() else {
            if !self.need_doc_sync_retry {
                return Ok(Some(SyncStepProgress::Done(UploadPendingOutcome {
                    doc_projection: std::mem::take(&mut self.doc_projection),
                    access: self.access.clone(),
                })));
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
                        self.phase = UploadPhase::RefreshBindAccess {
                            active,
                            sub: Box::new(FetchVerifiedProjectionStep::document(
                                self.document_id.clone(),
                            )),
                        };
                    }
                    BindPostOutcome::DocumentChanged => {
                        self.need_doc_sync_retry = true;
                        self.phase = UploadPhase::NextPending;
                    }
                }
                Ok(None)
            }
            other => self.step_retry_phases(deps, other, incoming, warmed_users),
        }
    }

    fn step_retry_phases<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        phase: UploadPhase,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut BTreeSet<String>,
    ) -> Result<Option<SyncStepProgress<UploadPendingOutcome>>, SyncError> {
        match phase {
            UploadPhase::RefreshBindAccess {
                mut active,
                mut sub,
            } => match sub.step(deps, incoming, warmed_users)? {
                SyncStepProgress::NeedHttp(req) => {
                    self.phase = UploadPhase::RefreshBindAccess { active, sub };
                    Ok(Some(SyncStepProgress::NeedHttp(req)))
                }
                SyncStepProgress::Done(refreshed_proj) => {
                    active.access =
                        build_attachment_access_material(&refreshed_proj, &self.document_id)?;
                    self.doc_projection = refreshed_proj;
                    self.phase = UploadPhase::StartBind { active };
                    Ok(None)
                }
            },
            UploadPhase::RunDocSyncRetry(mut sub) => match sub.step(deps, incoming)? {
                SyncStepProgress::NeedHttp(req) => {
                    self.phase = UploadPhase::RunDocSyncRetry(sub);
                    Ok(Some(SyncStepProgress::NeedHttp(req)))
                }
                SyncStepProgress::Done(()) => {
                    self.phase = UploadPhase::RefreshProjectionAfterDocSync(Box::new(
                        FetchVerifiedProjectionStep::document(self.document_id.clone()),
                    ));
                    Ok(None)
                }
            },
            UploadPhase::RefreshProjectionAfterDocSync(mut sub) => {
                match sub.step(deps, incoming, warmed_users)? {
                    SyncStepProgress::NeedHttp(req) => {
                        self.phase = UploadPhase::RefreshProjectionAfterDocSync(sub);
                        Ok(Some(SyncStepProgress::NeedHttp(req)))
                    }
                    SyncStepProgress::Done(refreshed) => {
                        self.doc_projection = refreshed.clone();
                        self.phase = UploadPhase::HydrateKeksAfterDocSync(Box::new(
                            HydrateContainerKeksStep::new(refreshed, false, false),
                        ));
                        Ok(None)
                    }
                }
            }
            UploadPhase::HydrateKeksAfterDocSync(mut sub) => match sub.step(deps, incoming)? {
                SyncStepProgress::NeedHttp(req) => {
                    self.phase = UploadPhase::HydrateKeksAfterDocSync(sub);
                    Ok(Some(SyncStepProgress::NeedHttp(req)))
                }
                SyncStepProgress::Done(()) => {
                    self.access =
                        build_attachment_access_material(&self.doc_projection, &self.document_id)?;
                    self.phase = UploadPhase::StartRound;
                    Ok(None)
                }
            },
            _ => Err(SyncError::Protocol(
                "unexpected attachment upload phase in retry dispatcher".to_owned(),
            )),
        }
    }

    fn enter_after_stage<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut active: Box<ActiveAttachmentUpload>,
        stage: MultipartStageStatusWire,
    ) -> Result<(), SyncError> {
        self.phase = match activate_stage_for_upload(deps, &mut active, stage)? {
            StageActivation::SkipDeleted => UploadPhase::NextPending,
            StageActivation::ReadyToBind => UploadPhase::StartBind { active },
            StageActivation::DriveParts => UploadPhase::DriveParts { active },
        };
        Ok(())
    }
}
