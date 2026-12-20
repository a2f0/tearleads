//! Retry, bind-access refresh, and post-stage activation helpers for
//! [`super::step_attach_upload::UploadPendingAttachmentsStep`].

use std::collections::BTreeSet;

use serde_json::Value;
use tearleads_client::ports::{HttpResponse, PortError};

use super::SyncError;
use super::attachments::MultipartStageStatusWire;
use super::executor_keys::build_attachment_access_material;
use super::step_attach_bind::{StageActivation, activate_stage_for_upload};
use super::step_attach_stage::ActiveAttachmentUpload;
use super::step_attach_upload::{UploadPendingAttachmentsStep, UploadPendingOutcome, UploadPhase};
use super::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use super::step_key_logs::HydrateContainerKeksStep;
use super::step_projection::FetchVerifiedProjectionStep;

impl UploadPendingAttachmentsStep {
    pub(super) fn step_retry_phases<P: StepPorts>(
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
                    deps.exec.insert_verified_doc_projection(
                        self.document_id.clone(),
                        refreshed_proj.clone(),
                    );
                    active.access =
                        build_attachment_access_material(&refreshed_proj, &self.document_id)?;
                    self.doc_projection = refreshed_proj;
                    self.phase = UploadPhase::StartBind { active };
                    Ok(None)
                }
            },
            UploadPhase::RepairFolders(mut sub) => match sub.step(deps, incoming, warmed_users)? {
                SyncStepProgress::NeedHttp(req) => {
                    self.phase = UploadPhase::RepairFolders(sub);
                    Ok(Some(SyncStepProgress::NeedHttp(req)))
                }
                SyncStepProgress::Done(repaired) => {
                    self.use_projection(deps, repaired);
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
                        self.use_projection(deps, refreshed);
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
            _ => Err(SyncError::protocol(
                "unexpected attachment upload phase in retry dispatcher",
            )),
        }
    }

    /// Starts over with a newer state of the document.
    fn use_projection<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        projection: Value,
    ) {
        deps.exec
            .insert_verified_doc_projection(self.document_id.clone(), projection.clone());
        self.doc_projection = projection.clone();
        self.phase = UploadPhase::HydrateKeksAfterDocSync(Box::new(HydrateContainerKeksStep::new(
            projection, false, false,
        )));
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
