//! Retry, bind-access refresh, and post-stage activation helpers for
//! [`crate::sync::steps::attach::step_attach_upload::UploadPendingAttachmentsStep`].

use serde_json::Value;
use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_client::repos::attachments::{
    PendingAttachmentRecord, list_attachment_blob_projections,
};
use tearleads_client::repos::document_runtime::restore_attachment_slots;
use tearleads_client::repos::waiting_moves::OutgoingWrites;
use tearleads_core::canonical::{StringMap, StringSet};

use crate::sync::SyncError;
use crate::sync::attachments::{
    AttachmentAccessMaterial, MAX_DOCUMENT_VERSION_REFRESHES, MultipartStageStatusWire,
};
use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::runner::executor_keys::build_attachment_access_material;
use crate::sync::steps::attach::step_attach_bind::{
    BindPostOutcome, StageActivation, activate_stage_for_upload, settle_bind_post_response,
    settle_verify_repair_conflict, verify_grant_and_build_put, verify_part_put_etag,
};
use crate::sync::steps::attach::step_attach_repair::{
    RepairAttachmentTask, mark_repair_key_attempted,
};
use crate::sync::steps::attach::step_attach_stage::{
    ActiveAttachmentUpload, NextPartAction, UploadKind, build_list_attachments_request,
    build_signed_bind_http_request, prepare_next_part_action,
};
use crate::sync::steps::attach::step_attach_upload::{
    UploadPendingAttachmentsStep, UploadPendingOutcome, UploadPhase, UploadWork,
    outgoing_attachments,
};
use crate::sync::steps::doc::step_doc::DocumentSyncStepMachine;
use crate::sync::steps::doc::step_doc_refused::may_write_with_complete_links;
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, require_incoming_response,
};
use crate::sync::steps::step_key_logs::HydrateContainerKeksStep;

impl UploadPendingAttachmentsStep {
    pub(in crate::sync) fn build(
        local_id: String,
        document_id: String,
        doc_projection: Value,
        access: AttachmentAccessMaterial,
        work: UploadWork,
    ) -> Self {
        Self {
            local_id,
            document_id,
            doc_projection,
            access,
            version_round: 0,
            existing_bindings: StringMap::new(),
            existing_binding_missing: StringMap::new(),
            work,
            retry_after_sync_repairs: Vec::new(),
            active_repair_task: None,
            deferred_slot_error: None,
            settled_with_slot_error: false,
            need_doc_sync_retry: false,
            phase: UploadPhase::StartRound,
        }
    }

    pub(in crate::sync) fn record_slot_repair_error<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        err: SyncError,
    ) {
        if let Some(task) = self.active_repair_task.take() {
            mark_repair_key_attempted(
                deps,
                &task.slot_id,
                &task.broken_binding_id,
                &task.content_sha256,
            );
        }
        if self.deferred_slot_error.is_none() {
            self.deferred_slot_error = Some(err);
        }
        self.phase = UploadPhase::NextPending;
    }

    pub(in crate::sync) fn take_remaining_repair_tasks(&mut self) -> Vec<RepairAttachmentTask> {
        let mut tasks = Vec::new();
        if let Some(task) = self.active_repair_task.take() {
            tasks.push(task);
        }
        if let UploadWork::Repair(ref mut queue) = self.work {
            tasks.extend(queue.drain(..));
        }
        tasks.append(&mut self.retry_after_sync_repairs);
        tasks
    }

    pub(in crate::sync) fn all_pending_fresh<P: StepPorts>(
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

    pub(in crate::sync) fn finish_or_retry_round<P: StepPorts>(
        &mut self,
        deps: &StepRuntimeDeps<'_, P>,
    ) -> Result<Option<SyncStepProgress<UploadPendingOutcome>>, SyncError> {
        if !self.need_doc_sync_retry {
            if let Some(err) = self.deferred_slot_error.take() {
                self.settled_with_slot_error = true;
                return Err(err);
            }
            return Ok(Some(self.finished(OutgoingWrites::Send)));
        }
        if self.version_round >= MAX_DOCUMENT_VERSION_REFRESHES {
            let msg = format!(
                "attachment upload exhausted {MAX_DOCUMENT_VERSION_REFRESHES} document version refreshes for {}",
                self.document_id
            );
            if self.is_repair_mode() {
                return Err(SyncError::http_status(
                    409,
                    Some("attachment_document_changed".to_owned()),
                    msg,
                    None,
                    None,
                ));
            }
            return Err(SyncError::Protocol(msg));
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

    pub(in crate::sync) fn requeue_changed_bind<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        active: Box<ActiveAttachmentUpload>,
    ) {
        deps.exec.remove_verified_doc_projection(&self.document_id);
        self.active_repair_task = None;
        if let UploadKind::Repair(broken_binding_id) = active.kind {
            self.retry_after_sync_repairs.push(RepairAttachmentTask {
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

    pub(in crate::sync) fn step_retry_phases<P: StepPorts>(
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
                    let refreshed_head = VerifiedDocumentHeadRef::from_verified(&refreshed_proj);
                    if !may_write_with_complete_links(deps.exec, refreshed_head)? {
                        return Ok(Some(SyncStepProgress::Done(
                            UploadPendingOutcome::AccessLost(refreshed_proj),
                        )));
                    }
                    let outgoing = outgoing_attachments(
                        deps,
                        &self.local_id,
                        &self.document_id,
                        refreshed_head,
                    )?;
                    if outgoing != OutgoingWrites::Send {
                        self.doc_projection = refreshed_proj;
                        return Ok(Some(self.finished(outgoing)));
                    }
                    let head = VerifiedDocumentHeadRef::from_verified(&refreshed_proj);
                    active.access = build_attachment_access_material(head, &self.document_id)?;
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
                    if !may_write_with_complete_links(
                        deps.exec,
                        VerifiedDocumentHeadRef::from_verified(&self.doc_projection),
                    )? {
                        let proj = std::mem::take(&mut self.doc_projection);
                        return Ok(Some(SyncStepProgress::Done(
                            UploadPendingOutcome::AccessLost(proj),
                        )));
                    }
                    let head = VerifiedDocumentHeadRef::from_verified(&self.doc_projection);
                    self.access = build_attachment_access_material(head, &self.document_id)?;
                    self.phase = UploadPhase::StartRound;
                    Ok(None)
                }
            },
            _ => Err(SyncError::protocol(
                "unexpected attachment upload phase in retry dispatcher",
            )),
        }
    }

    pub(in crate::sync) fn step_parts_and_bind<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        phase: UploadPhase,
        incoming: Option<Result<HttpResponse, PortError>>,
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
            UploadPhase::AwaitBindPost { active, prepared } => {
                self.step_bind_post(deps, active, &prepared, incoming)
            }
            UploadPhase::AwaitVerifyRepairConflict {
                active,
                original_err,
            } => {
                if settle_verify_repair_conflict(
                    deps,
                    &active,
                    &mut self.existing_bindings,
                    &mut self.existing_binding_missing,
                    incoming,
                )? {
                    self.active_repair_task = None;
                    self.phase = UploadPhase::NextPending;
                } else {
                    self.record_slot_repair_error(deps, *original_err);
                }
                Ok(None)
            }
            _ => Err(SyncError::protocol(
                "unexpected attachment upload phase in part/bind dispatcher",
            )),
        }
    }

    fn step_bind_post<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut active: Box<ActiveAttachmentUpload>,
        prepared: &crate::sync::attachments::PreparedBindEnvelope,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<SyncStepProgress<UploadPendingOutcome>>, SyncError> {
        let raw = require_incoming_response(incoming, "attach_bind_post")?;
        match settle_bind_post_response(deps, &mut active, prepared, raw)? {
            BindPostOutcome::Bound => {
                self.active_repair_task = None;
                self.phase = UploadPhase::NextPending;
            }
            BindPostOutcome::VerifyRepairConflict(original_err) => {
                let req = build_list_attachments_request(deps, &self.document_id)?;
                self.phase = UploadPhase::AwaitVerifyRepairConflict {
                    active,
                    original_err,
                };
                return Ok(Some(SyncStepProgress::NeedHttp(req)));
            }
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
                self.requeue_changed_bind(deps, active);
            }
        }
        Ok(None)
    }

    pub(in crate::sync) fn enter_after_stage<P: StepPorts>(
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
