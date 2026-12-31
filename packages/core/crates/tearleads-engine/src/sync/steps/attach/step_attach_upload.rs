//! Resumable pending attachment upload + multipart staging + atomic bind
//! sub-machine ([`UploadPendingAttachmentsStep`]) for [`crate::sync::steps::attach::step_attach::AttachmentSyncStepMachine`].

use std::collections::VecDeque;

use std::fmt;
use tearleads_core::canonical::{StringMap, StringSet};

use serde_json::Value;
use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_client::repos::attachments::{PendingAttachmentRecord, list_pending_attachments};
use tearleads_client::repos::waiting_moves::OutgoingWrites;

use crate::sync::SyncError;
use crate::sync::attachments::{
    AttachmentAccessMaterial, PreparedBindEnvelope, is_multipart_stage_replaceable,
    parse_document_attachments_list, parse_multipart_stage,
};
use crate::sync::crawl::places::places_parse::parse_signed_projection_places;
use crate::sync::crawl::signed_places::waits_for_signed_place;
use crate::sync::folders::folder_key_currency::assert_linked_folder_keys_current;
use crate::sync::folders::folder_key_parse::parse_linked_folder_keys_check;
use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::mutations::stale_document_folders::StaleDocumentFolders;
use crate::sync::mutations::wire_types::is_forbidden_error;
use crate::sync::steps::attach::step_attach_bind::settle_adopt_bindings_response;
use crate::sync::steps::attach::step_attach_repair::{
    RepairAttachmentTask, is_retryable_repair_error, prepare_repair_upload_start,
};
use crate::sync::steps::attach::step_attach_stage::{
    ActiveAttachmentUpload, PreparedStageStart, build_list_attachments_request,
    prepare_pending_upload_start,
};
use crate::sync::steps::doc::step_doc::DocumentSyncStepMachine;
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
    require_incoming_response,
};
use crate::sync::steps::step_key_logs::HydrateContainerKeksStep;

pub(in crate::sync) enum UploadPendingOutcome {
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
pub(in crate::sync) fn outgoing_attachments<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    local_id: &str,
    document_id: &str,
    projection: VerifiedDocumentHeadRef<'_>,
) -> Result<OutgoingWrites, SyncError> {
    let outgoing =
        OutgoingWrites::Send.after_document_moves(deps.storage, local_id, document_id)?;
    if outgoing != OutgoingWrites::Send {
        return Ok(outgoing);
    }
    let places = parse_signed_projection_places(projection.as_projection(), None)?;
    if waits_for_signed_place(
        deps.exec,
        deps.storage,
        deps.exec.default_app_kind(),
        local_id,
        &places,
    )? {
        return Ok(OutgoingWrites::HeldByPlace);
    }
    Ok(outgoing)
}

pub(in crate::sync) enum UploadPhase {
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
    AwaitVerifyRepairConflict {
        active: Box<ActiveAttachmentUpload>,
        original_err: Box<SyncError>,
    },
    RefreshBindAccess {
        active: Box<ActiveAttachmentUpload>,
        sub: Box<FetchVerifiedProjectionStep>,
    },
    RunDocSyncRetry(Box<DocumentSyncStepMachine>),
    RefreshProjectionAfterDocSync(Box<FetchVerifiedProjectionStep>),
    HydrateKeksAfterDocSync(Box<HydrateContainerKeksStep>),
}

/// Work queue distinguishing user-authored pending uploads from in-memory
/// holder-side missing-blob repair uploads.
pub(in crate::sync) enum UploadWork {
    Pending(VecDeque<PendingAttachmentRecord>),
    Repair(VecDeque<RepairAttachmentTask>),
}

/// Resumable sub-machine uploading and binding all pending attachments for a document.
pub(in crate::sync) struct UploadPendingAttachmentsStep {
    pub(in crate::sync) local_id: String,
    pub(in crate::sync) document_id: String,
    pub(in crate::sync) doc_projection: Value,
    pub(in crate::sync) access: AttachmentAccessMaterial,
    pub(in crate::sync) version_round: u32,
    pub(in crate::sync) existing_bindings: StringMap<String>,
    pub(in crate::sync) existing_binding_missing: StringMap<bool>,
    pub(in crate::sync) work: UploadWork,
    pub(in crate::sync) retry_after_sync_repairs: Vec<RepairAttachmentTask>,
    pub(in crate::sync) active_repair_task: Option<RepairAttachmentTask>,
    pub(in crate::sync) deferred_slot_error: Option<SyncError>,
    pub(in crate::sync) settled_with_slot_error: bool,
    pub(in crate::sync) need_doc_sync_retry: bool,
    pub(in crate::sync) phase: UploadPhase,
}

impl fmt::Debug for UploadPendingAttachmentsStep {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let remaining = match &self.work {
            UploadWork::Pending(q) => q.len(),
            UploadWork::Repair(q) => q.len(),
        };
        f.debug_struct("UploadPendingAttachmentsStep")
            .field("local_id", &self.local_id)
            .field("document_id", &self.document_id)
            .field("version_round", &self.version_round)
            .field("remaining", &remaining)
            .finish_non_exhaustive()
    }
}

impl UploadPendingAttachmentsStep {
    #[must_use]
    pub(in crate::sync) fn new(
        local_id: String,
        document_id: String,
        doc_projection: Value,
        access: AttachmentAccessMaterial,
    ) -> Self {
        Self::build(
            local_id,
            document_id,
            doc_projection,
            access,
            UploadWork::Pending(VecDeque::new()),
        )
    }

    #[must_use]
    pub(in crate::sync) fn for_repair(
        local_id: String,
        document_id: String,
        doc_projection: Value,
        access: AttachmentAccessMaterial,
        tasks: Vec<RepairAttachmentTask>,
    ) -> Self {
        Self::build(
            local_id,
            document_id,
            doc_projection,
            access,
            UploadWork::Repair(tasks.into_iter().collect()),
        )
    }

    pub(in crate::sync) const fn is_repair_mode(&self) -> bool {
        matches!(self.work, UploadWork::Repair(_))
    }

    pub(in crate::sync) const fn settled_with_slot_error(&self) -> bool {
        self.settled_with_slot_error
    }

    #[inline(never)]
    pub(in crate::sync) fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut StringSet,
    ) -> Result<SyncStepProgress<UploadPendingOutcome>, SyncError> {
        loop {
            match self.step_phase(deps, incoming.take(), warmed_users) {
                Ok(Some(progress)) => return Ok(progress),
                Ok(None) => {}
                Err(err)
                    if self.is_repair_mode()
                        && self.active_repair_task.is_some()
                        && !is_retryable_repair_error(&err)
                        && !is_forbidden_error(&err) =>
                {
                    self.record_slot_repair_error(deps, err);
                }
                Err(err) => return Err(err),
            }
        }
    }

    #[inline(never)]
    fn step_phase<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut StringSet,
    ) -> Result<Option<SyncStepProgress<UploadPendingOutcome>>, SyncError> {
        match std::mem::replace(&mut self.phase, UploadPhase::StartRound) {
            UploadPhase::StartRound => self.step_start_round(deps),
            UploadPhase::AwaitExistingBindings { pending_rows } => {
                let raw = require_incoming_response(incoming, "upload_list_bindings")?;
                let resp = decode_step_json_response(raw)?;
                let listed = parse_document_attachments_list(&resp)?;
                self.existing_bindings = StringMap::from_pairs(
                    listed
                        .iter()
                        .map(|b| (b.slot_id.clone(), b.binding_id.clone())),
                );
                self.existing_binding_missing =
                    StringMap::from_pairs(listed.into_iter().map(|b| (b.slot_id, b.bytes_missing)));
                if let UploadWork::Pending(ref mut queue) = self.work {
                    *queue = pending_rows.into_iter().collect();
                }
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
            other @ (UploadPhase::DriveParts { .. }
            | UploadPhase::AwaitPartGrant { .. }
            | UploadPhase::AwaitPartPut { .. }
            | UploadPhase::StartBind { .. }
            | UploadPhase::AwaitBindPost { .. }
            | UploadPhase::AwaitVerifyRepairConflict { .. }) => {
                self.step_parts_and_bind(deps, other, incoming)
            }
            other => self.step_retry_phases(deps, other, incoming, warmed_users),
        }
    }

    pub(in crate::sync) fn finished(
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
        let pending_rows = match &mut self.work {
            UploadWork::Repair(queue) => {
                queue.extend(self.retry_after_sync_repairs.drain(..));
                if queue.is_empty() {
                    return Ok(Some(self.finished(OutgoingWrites::Send)));
                }
                Vec::new()
            }
            UploadWork::Pending(_) => {
                let rows = list_pending_attachments(deps.storage, &self.local_id)?;
                if rows.is_empty() {
                    return Ok(Some(self.finished(OutgoingWrites::Send)));
                }
                rows
            }
        };
        let outgoing = outgoing_attachments(
            deps,
            &self.local_id,
            &self.document_id,
            VerifiedDocumentHeadRef::from_verified(&self.doc_projection),
        )?;
        if outgoing != OutgoingWrites::Send {
            return Ok(Some(self.finished(outgoing)));
        }
        self.assert_folder_keys_current(deps)?;
        self.need_doc_sync_retry = false;
        if !self.is_repair_mode() && self.all_pending_fresh(deps, &pending_rows)? {
            self.existing_bindings.clear();
            self.existing_binding_missing.clear();
            if let UploadWork::Pending(ref mut queue) = self.work {
                *queue = pending_rows.into_iter().collect();
            }
            self.phase = UploadPhase::NextPending;
            return Ok(None);
        }
        let req = build_list_attachments_request(deps, &self.document_id)?;
        self.phase = UploadPhase::AwaitExistingBindings { pending_rows };
        Ok(Some(SyncStepProgress::NeedHttp(req)))
    }

    /// Refuses to go on, until the next pass, if the key of a folder is outdated.
    pub(in crate::sync) fn assert_folder_keys_current<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<(), SyncError> {
        let groups = deps.exec.group_policies();
        let stale = StaleDocumentFolders::of(
            deps.storage,
            crate::sync::mutations::DocumentProjectionWire::from_wire(&self.doc_projection),
            groups,
        )?;
        let linked_check = parse_linked_folder_keys_check(&self.doc_projection)?;
        assert_linked_folder_keys_current(&linked_check, stale)
    }

    fn step_next_pending<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<Option<SyncStepProgress<UploadPendingOutcome>>, SyncError> {
        self.active_repair_task = None;
        let prepared = match &mut self.work {
            UploadWork::Repair(queue) => {
                let Some(task) = queue.pop_front() else {
                    return self.finish_or_retry_round(deps);
                };
                self.active_repair_task = Some(task.clone());
                prepare_repair_upload_start(
                    deps,
                    &self.local_id,
                    &self.document_id,
                    &self.access,
                    &self.existing_bindings,
                    &self.existing_binding_missing,
                    task,
                )?
            }
            UploadWork::Pending(queue) => {
                let Some(pending) = queue.pop_front() else {
                    return self.finish_or_retry_round(deps);
                };
                let expected = self.existing_bindings.get(&pending.slot_id).cloned();
                prepare_pending_upload_start(
                    deps,
                    &self.local_id,
                    &self.document_id,
                    &self.access,
                    expected,
                    pending,
                )?
            }
        };
        match prepared {
            PreparedStageStart::SkipSlot => {
                self.active_repair_task = None;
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
                let req = build_list_attachments_request(deps, &self.document_id)?;
                self.phase = UploadPhase::AwaitAdoptBindings { active };
                Ok(Some(SyncStepProgress::NeedHttp(req)))
            }
            Err(err) => Err(err),
        }
    }
}
