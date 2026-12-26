//! Retry, bind-access refresh, and post-stage activation helpers for
//! [`super::step_attach_upload::UploadPendingAttachmentsStep`].

use std::collections::VecDeque;

use serde_json::Value;
use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_client::repos::attachments::{
    PendingAttachmentRecord, list_attachment_blob_projections,
};
use tearleads_client::repos::document_runtime::restore_attachment_slots;
use tearleads_client::repos::waiting_moves::OutgoingWrites;
use tearleads_core::canonical::{StringMap, StringSet};

use super::SyncError;
use super::attachments::{
    AttachmentAccessMaterial, MAX_DOCUMENT_VERSION_REFRESHES, MultipartStageStatusWire,
};
use super::executor_keys::build_attachment_access_material;
use super::step_attach_bind::{StageActivation, activate_stage_for_upload};
use super::step_attach_repair::RepairAttachmentTask;
use super::step_attach_stage::ActiveAttachmentUpload;
use super::step_attach_upload::{
    UploadPendingAttachmentsStep, UploadPendingOutcome, UploadPhase, outgoing_attachments,
};
use super::step_doc::DocumentSyncStepMachine;
use super::step_doc_refused::may_write_with_complete_links;
use super::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use super::step_key_logs::HydrateContainerKeksStep;
use super::step_projection::FetchVerifiedProjectionStep;

impl UploadPendingAttachmentsStep {
    pub(super) fn build(
        local_id: String,
        document_id: String,
        doc_projection: Value,
        access: AttachmentAccessMaterial,
        tasks: Vec<RepairAttachmentTask>,
        repair_mode: bool,
    ) -> Self {
        Self {
            local_id,
            document_id,
            doc_projection,
            access,
            version_round: 0,
            existing_bindings: StringMap::new(),
            existing_binding_missing: StringMap::new(),
            pending_queue: VecDeque::new(),
            repair_queue: tasks.into_iter().collect(),
            repair_mode,
            need_doc_sync_retry: false,
            phase: UploadPhase::StartRound,
        }
    }

    pub(super) fn all_pending_fresh<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
        pending_rows: &[PendingAttachmentRecord],
    ) -> Result<bool, SyncError> {
        let app_kind = deps.exec.default_app_kind();
        let projections = list_attachment_blob_projections(deps.storage, &self.local_id)?;
        let recorded = StringSet::from_iter(restore_attachment_slots(
            deps.storage,
            app_kind,
            &self.local_id,
            &self.document_id,
        )?);
        Ok(pending_rows.iter().all(|row| {
            !row.requeued
                && row.upload.is_none()
                && !recorded.contains(&row.slot_id)
                && !projections
                    .iter()
                    .any(|p| p.slot_id == row.slot_id && p.blob_id.is_some())
        }))
    }

    pub(super) fn finish_or_retry_round<P: StepPorts>(
        &mut self,
        deps: &StepRuntimeDeps<'_, P>,
    ) -> Result<Option<SyncStepProgress<UploadPendingOutcome>>, SyncError> {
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
        Ok(None)
    }

    pub(super) fn requeue_changed_bind<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut active: Box<ActiveAttachmentUpload>,
    ) {
        deps.exec.remove_verified_doc_projection(&self.document_id);
        if active.is_repair
            && let Some(broken_binding_id) = active.expected_binding_id.take()
        {
            self.repair_queue.push_back(RepairAttachmentTask {
                slot_id: active.pending.slot_id,
                broken_binding_id,
                storage_key: active.pending.storage_key,
                name: active.pending.name,
                mime_type: active.pending.mime_type,
                byte_length: active.pending.byte_length,
                content_sha256: active.plaintext_sha256,
            });
        }
        self.need_doc_sync_retry = true;
        self.phase = UploadPhase::NextPending;
    }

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
