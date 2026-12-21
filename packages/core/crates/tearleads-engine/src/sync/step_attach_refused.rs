//! Write-access verification and 403 refusal handling for
//! [`super::step_attach::AttachmentSyncStepMachine`].
//!
//! Mirrors [`super::step_doc_refused`] so pending attachment uploads and
//! removed-slot detaches never block hydrating newer remote attachments when
//! write access is revoked (even if `sync_failure` is still `None`), and a
//! 403 only persists `write_access_denied` once signed folder/group state
//! confirms read-only access.

use serde_json::Value;
use tearleads_client::ports::{HttpResponse, PortError, StoragePort};
use tearleads_client::repos::attachments::list_pending_attachments;
use tearleads_client::repos::documents::{
    DocumentSyncFailure, WRITE_ACCESS_DENIED_REFUSAL_CODE, get_document, set_document_sync_failure,
};
use tearleads_client::repos::waiting_moves::OutgoingWrites;

use super::SyncError;
use super::executor_keys::build_attachment_access_material;
use super::mutations::wire_types::is_forbidden_error;
use super::step_attach::{AttachPhase, AttachmentSyncStepMachine, FolderKeys};
use super::step_attach_detach::has_outgoing_detach;
use super::step_attach_upload::UploadPendingAttachmentsStep;
use super::step_doc_refused::{
    WRITE_ACCESS_DENIED_MESSAGE, is_unread_group_error, may_write, write_groups_to_refresh,
};
use super::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use super::step_projection::FetchVerifiedProjectionStep;
use super::step_recipient_refresh::RecipientRefreshStep;
use super::step_repair::RepairDocumentAncestorsStep;
use super::step_repair_targets::{RepairStepError, needs_repair};

/// Whether the current verified document projection came from the executor cache
/// or from a fresh network fetch in this pass.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum ProjectionOrigin {
    Cached,
    Fresh,
}

/// Whether write-granting group policies have been refreshed for the current
/// fresh document projection.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum GroupCheck {
    Unchecked,
    Refreshed,
}

/// Explicit refusal-verification state for one `AttachmentSync` pass.
pub(super) enum WriteCheckState {
    Idle,
    VerifyingRefusal(Box<SyncError>),
    RefusalVerified,
}

impl WriteCheckState {
    pub(super) const fn is_idle(&self) -> bool {
        matches!(self, Self::Idle)
    }

    pub(super) fn take_verifying_refusal(&mut self) -> Option<Box<SyncError>> {
        if matches!(self, Self::VerifyingRefusal(_)) {
            match std::mem::replace(self, Self::RefusalVerified) {
                Self::VerifyingRefusal(err) => Some(err),
                Self::Idle | Self::RefusalVerified => None,
            }
        } else {
            None
        }
    }
}

fn record_attach_write_access_denied<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    now_iso: &str,
) -> Result<(), SyncError> {
    if get_document(storage, app_kind, local_id)?
        .is_some_and(|note| matches!(note.sync_failure, DocumentSyncFailure::None))
    {
        let refused = DocumentSyncFailure::Failed {
            code: Some(WRITE_ACCESS_DENIED_REFUSAL_CODE.to_owned()),
            message: WRITE_ACCESS_DENIED_MESSAGE.to_owned(),
            attempted_at: now_iso.to_owned(),
        };
        let _ = set_document_sync_failure(storage, app_kind, local_id, &refused, now_iso)?;
    }
    Ok(())
}

fn forget_lost_attach_access<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    now_iso: &str,
) -> Result<(), SyncError> {
    if get_document(storage, app_kind, local_id)?
        .is_some_and(|note| note.sync_failure.is_write_access_denied())
    {
        let _ = set_document_sync_failure(
            storage,
            app_kind,
            local_id,
            &DocumentSyncFailure::None,
            now_iso,
        )?;
    }
    Ok(())
}

impl AttachmentSyncStepMachine {
    /// Starts one fresh verified projection/group check after a server 403 refusal.
    pub(super) fn begin_refusal_check(&mut self, err: SyncError) -> Option<SyncStepProgress<()>> {
        self.write_check = WriteCheckState::VerifyingRefusal(Box::new(err));
        self.phase = AttachPhase::FetchInitialProjection(Box::new(
            FetchVerifiedProjectionStep::document(self.document_id.clone()),
        ));
        None
    }

    pub(super) fn step_repair_ancestors<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut sub: Box<RepairDocumentAncestorsStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<SyncStepProgress<()>>, SyncError> {
        match sub.step_classified(deps, incoming, &mut self.warmed_users) {
            Ok(SyncStepProgress::NeedHttp(req)) => {
                self.phase = AttachPhase::RepairAncestors(sub);
                Ok(Some(SyncStepProgress::NeedHttp(req)))
            }
            Ok(SyncStepProgress::Done(proj)) => {
                self.phase =
                    AttachPhase::hydrate_keks(proj, FolderKeys::Repaired, ProjectionOrigin::Fresh);
                Ok(None)
            }
            Err(RepairStepError::PossibleWriteRefusal(err)) if self.write_check.is_idle() => {
                Ok(self.begin_refusal_check(err))
            }
            Err(RepairStepError::Other(err))
                if is_forbidden_error(&err) && self.write_check.is_idle() =>
            {
                Ok(self.begin_refusal_check(err))
            }
            Err(RepairStepError::PossibleWriteRefusal(err) | RepairStepError::Other(err)) => {
                Err(err)
            }
        }
    }

    pub(super) fn advance_after_kek_hydration<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        doc_projection: Value,
        folders: FolderKeys,
        origin: ProjectionOrigin,
        group_check: GroupCheck,
    ) -> Result<(), SyncError> {
        if self.outgoing == OutgoingWrites::ReadOnly {
            self.phase = self.hydrate_missing(doc_projection, None);
            return Ok(());
        }
        let uploads = !list_pending_attachments(deps.storage, &self.local_id)?.is_empty();
        if !may_write(deps.exec, &doc_projection)? {
            return self.handle_read_only_projection(
                deps,
                doc_projection,
                folders,
                origin,
                group_check,
                uploads,
            );
        }
        if matches!(self.write_check, WriteCheckState::VerifyingRefusal(_)) {
            if group_check == GroupCheck::Unchecked {
                let groups = write_groups_to_refresh(deps.exec, &doc_projection, true)?;
                if !groups.is_empty() {
                    self.phase = AttachPhase::RefreshWriteGroups {
                        doc_projection,
                        folders,
                        sub: Box::new(RecipientRefreshStep::new(groups)),
                    };
                    return Ok(());
                }
            }
            if let Some(refusal) = self.write_check.take_verifying_refusal() {
                let app_kind = deps.exec.default_app_kind().to_owned();
                forget_lost_attach_access(
                    deps.storage,
                    &app_kind,
                    &self.local_id,
                    deps.env.now_iso,
                )?;
                self.outgoing = OutgoingWrites::ReadOnly;
                self.phase = self.hydrate_missing(doc_projection, Some(refusal));
                return Ok(());
            }
        }
        // While a move holds the files back, nothing needs a new key.
        if uploads
            && folders == FolderKeys::AsServed
            && needs_repair(deps, &doc_projection)?
            && self.outgoing.after_document_moves(
                deps.storage,
                &self.local_id,
                &self.document_id,
            )? == OutgoingWrites::Send
        {
            self.phase = AttachPhase::RepairAncestors(Box::new(RepairDocumentAncestorsStep::new(
                self.document_id.clone(),
                doc_projection,
            )));
        } else {
            let access = build_attachment_access_material(&doc_projection, &self.document_id)?;
            self.phase = AttachPhase::UploadPending(Box::new(UploadPendingAttachmentsStep::new(
                self.local_id.clone(),
                self.document_id.clone(),
                doc_projection,
                access,
            )));
        }
        Ok(())
    }

    fn handle_read_only_projection<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        doc_projection: Value,
        folders: FolderKeys,
        origin: ProjectionOrigin,
        group_check: GroupCheck,
        uploads: bool,
    ) -> Result<(), SyncError> {
        let app_kind = deps.exec.default_app_kind().to_owned();
        let has_outgoing =
            uploads || has_outgoing_detach(deps, &app_kind, &self.local_id, &self.document_id)?;
        let verifying_refusal = matches!(self.write_check, WriteCheckState::VerifyingRefusal(_));
        if !has_outgoing && !verifying_refusal {
            self.outgoing = OutgoingWrites::ReadOnly;
            self.phase = self.hydrate_missing(doc_projection, None);
            return Ok(());
        }
        if self
            .outgoing
            .after_document_moves(deps.storage, &self.local_id, &self.document_id)?
            != OutgoingWrites::Send
        {
            let _ = self.write_check.take_verifying_refusal();
            self.outgoing = OutgoingWrites::HeldByMove;
            self.phase = self.hydrate_missing(doc_projection, None);
            return Ok(());
        }
        if origin == ProjectionOrigin::Cached {
            self.phase = AttachPhase::FetchInitialProjection(Box::new(
                FetchVerifiedProjectionStep::document(self.document_id.clone()),
            ));
            return Ok(());
        }
        if group_check == GroupCheck::Unchecked {
            let groups = write_groups_to_refresh(deps.exec, &doc_projection, verifying_refusal)?;
            if !groups.is_empty() {
                self.phase = AttachPhase::RefreshWriteGroups {
                    doc_projection,
                    folders,
                    sub: Box::new(RecipientRefreshStep::new(groups)),
                };
                return Ok(());
            }
        }
        let _ = self.write_check.take_verifying_refusal();
        record_attach_write_access_denied(
            deps.storage,
            &app_kind,
            &self.local_id,
            deps.env.now_iso,
        )?;
        self.outgoing = OutgoingWrites::ReadOnly;
        self.phase = self.hydrate_missing(doc_projection, None);
        Ok(())
    }

    pub(super) fn step_refresh_write_groups<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        doc_projection: Value,
        folders: FolderKeys,
        mut sub: Box<RecipientRefreshStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<SyncStepProgress<()>>, SyncError> {
        match sub.step(deps, incoming) {
            Ok(SyncStepProgress::NeedHttp(req)) => {
                self.phase = AttachPhase::RefreshWriteGroups {
                    doc_projection,
                    folders,
                    sub,
                };
                Ok(Some(SyncStepProgress::NeedHttp(req)))
            }
            Ok(SyncStepProgress::Done(())) => {
                self.advance_after_kek_hydration(
                    deps,
                    doc_projection,
                    folders,
                    ProjectionOrigin::Fresh,
                    GroupCheck::Refreshed,
                )?;
                Ok(None)
            }
            Err(err) if is_unread_group_error(&err) => {
                let deferred = self
                    .write_check
                    .take_verifying_refusal()
                    .unwrap_or_else(|| Box::new(err));
                self.outgoing = OutgoingWrites::ReadOnly;
                self.phase = self.hydrate_missing(doc_projection, Some(deferred));
                Ok(None)
            }
            Err(err) => Err(err),
        }
    }
}
