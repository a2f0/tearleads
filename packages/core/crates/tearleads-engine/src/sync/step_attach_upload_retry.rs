//! Retry, bind-access refresh, and post-stage activation helpers for
//! [`super::step_attach_upload::UploadPendingAttachmentsStep`].

use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_client::repos::waiting_moves::OutgoingWrites;
use tearleads_core::canonical::StringSet;

use super::SyncError;
use super::attachments::MultipartStageStatusWire;
use super::executor_keys::build_attachment_access_material;
use super::step_attach_bind::{StageActivation, activate_stage_for_upload};
use super::step_attach_stage::ActiveAttachmentUpload;
use super::step_attach_upload::{
    UploadPendingAttachmentsStep, UploadPendingOutcome, UploadPhase, outgoing_attachments,
};
use super::step_doc_refused::may_write_with_complete_links;
use super::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use super::step_key_logs::HydrateContainerKeksStep;
use super::step_projection::FetchVerifiedProjectionStep;

impl UploadPendingAttachmentsStep {
    pub(super) fn step_retry_phases<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        phase: UploadPhase,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut StringSet,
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
                    deps.exec.insert_verified_doc_projection(
                        self.document_id.clone(),
                        refreshed_proj.clone(),
                    );
                    if !may_write_with_complete_links(deps.exec, &refreshed_proj)? {
                        return Ok(Some(SyncStepProgress::Done(
                            UploadPendingOutcome::AccessLost(refreshed_proj),
                        )));
                    }
                    let outgoing = outgoing_attachments(
                        deps,
                        &self.local_id,
                        &self.document_id,
                        &refreshed_proj,
                    )?;
                    if outgoing != OutgoingWrites::Send {
                        self.doc_projection = refreshed_proj;
                        return Ok(Some(self.finished(outgoing)));
                    }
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
                        deps.exec.insert_verified_doc_projection(
                            self.document_id.clone(),
                            refreshed.clone(),
                        );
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
                    if !may_write_with_complete_links(deps.exec, &self.doc_projection)? {
                        let proj = std::mem::take(&mut self.doc_projection);
                        return Ok(Some(SyncStepProgress::Done(
                            UploadPendingOutcome::AccessLost(proj),
                        )));
                    }
                    self.access =
                        build_attachment_access_material(&self.doc_projection, &self.document_id)?;
                    self.phase = UploadPhase::StartRound;
                    Ok(None)
                }
            },
            _ => Err(SyncError::protocol(
                "unexpected attachment upload phase in retry dispatcher",
            )),
        }
    }

    pub(super) fn enter_after_stage<P: StepPorts>(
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
