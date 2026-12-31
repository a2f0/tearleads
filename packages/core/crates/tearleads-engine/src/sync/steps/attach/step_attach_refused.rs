//! Closed write-access verification and 403 refusal handling for
//! [`crate::sync::steps::attach::step_attach::AttachmentSyncStepMachine`].
//!
//! Mirrors [`crate::sync::steps::doc::step_doc_refused`] with a single `AttachPhase::CheckWriteAccess`
//! state: pending local attachment uploads never block hydrating remote files
//! when write access is revoked (even if `sync_failure` is still `None`), a 403
//! only persists `write_access_denied` once signed folder/group state confirms
//! read-only access with pending uploads, and read-only readers prune already-
//! detached remote slots without ever posting `detach` or storing refusals.

use serde_json::Value;
use tearleads_client::ports::{HttpResponse, PortError, StoragePort};
use tearleads_client::repos::attachments::list_pending_attachments;
use tearleads_client::repos::documents::{
    DocumentSyncFailure, WRITE_ACCESS_DENIED_REFUSAL_CODE, get_document, set_document_sync_failure,
};
use tearleads_client::repos::waiting_moves::OutgoingWrites;

use super::step_attach::{AttachPhase, AttachmentSyncStepMachine, FolderKeys};
use super::step_attach_detach::DetachRemovedSlotsStep;
use super::step_attach_upload::{UploadPendingAttachmentsStep, outgoing_attachments};
use crate::sync::SyncError;
use crate::sync::held_placements::VerifiedDocumentHeadRef as HeadRef;
use crate::sync::mutations::wire_types::is_forbidden_error;
use crate::sync::runner::executor_keys::build_attachment_access_material;
use crate::sync::steps::doc::step_doc_refused::{
    WRITE_ACCESS_DENIED_MESSAGE, is_unread_group_error, may_write, may_write_with_complete_links,
    write_groups_to_refresh,
};
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::repair::step_recipient_refresh::RecipientRefreshStep;
use crate::sync::steps::repair::step_repair::RepairDocumentAncestorsStep;
use crate::sync::steps::repair::step_repair_targets::{RepairStepError, needs_repair};
use crate::sync::steps::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use crate::sync::steps::step_key_logs::HydrateContainerKeksStep;

/// What to do after `AttachPhase::DetachRemoved` finishes.
#[derive(Clone, Copy)]
pub(in crate::sync) enum DetachAfterPrune {
    Hydrate,
    CheckWriteIfActive {
        folders: FolderKeys,
        from_cache: bool,
    },
}

/// Closed state for verifying write access on `AttachmentSync` (either before
/// holding back pending uploads on `!may_write` or after a server 403 refusal).
pub(in crate::sync) struct AttachWriteCheck {
    refusal: Option<Box<SyncError>>,
    folders: FolderKeys,
    is_repair: bool,
    evidence: AttachEvidenceRead,
}

impl AttachWriteCheck {
    pub(in crate::sync) fn for_repair(document_id: String) -> Self {
        Self::repair(document_id, None)
    }

    pub(in crate::sync) fn for_repair_refusal(document_id: String, refusal: SyncError) -> Self {
        Self::repair(document_id, Some(Box::new(refusal)))
    }

    fn repair(document_id: String, refusal: Option<Box<SyncError>>) -> Self {
        Self {
            refusal,
            folders: FolderKeys::AsServed,
            is_repair: true,
            evidence: AttachEvidenceRead::Document(Box::new(
                FetchVerifiedProjectionStep::document(document_id),
            )),
        }
    }
}

enum AttachEvidenceRead {
    Document(Box<FetchVerifiedProjectionStep>),
    HydrateKeks {
        doc_projection: Value,
        sub: Box<HydrateContainerKeksStep>,
    },
    Groups {
        doc_projection: Value,
        sub: Box<RecipientRefreshStep>,
    },
}

pub(in crate::sync) enum AttachWriteAccess {
    Held,
    Lost,
    Unproven(SyncError),
}

fn record_attach_write_access_denied<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    now_iso: &str,
) -> Result<(), SyncError> {
    if get_document(storage, app_kind, local_id)?.is_some_and(|note| {
        matches!(note.sync_failure, DocumentSyncFailure::None)
            || note.sync_failure.is_blob_bytes_missing()
    }) {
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
    /// Starts one fresh verified projection + KEK + group check after a server 403 refusal.
    ///
    /// A refusal check (`refusal: Some(_)`) always settles into `prune_then_hydrate`
    /// or `hydrate_missing`, so it can never re-enter an outgoing write phase.
    pub(in crate::sync) fn begin_refusal_check(
        &mut self,
        err: SyncError,
    ) -> Option<SyncStepProgress<()>> {
        self.phase = AttachPhase::CheckWriteAccess(Box::new(AttachWriteCheck {
            refusal: Some(Box::new(err)),
            folders: FolderKeys::AsServed,
            is_repair: false,
            evidence: AttachEvidenceRead::Document(Box::new(
                FetchVerifiedProjectionStep::document(self.document_id.clone()),
            )),
        }));
        None
    }

    pub(in crate::sync) fn step_repair_ancestors<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut sub: Box<RepairDocumentAncestorsStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<SyncStepProgress<()>>, SyncError> {
        let is_repair = !self.pending_repairs.is_empty();
        match sub.step_classified(deps, incoming, &mut self.warmed_users) {
            Ok(SyncStepProgress::NeedHttp(req)) => {
                self.phase = AttachPhase::RepairAncestors(sub);
                Ok(Some(SyncStepProgress::NeedHttp(req)))
            }
            Ok(SyncStepProgress::Done(proj)) => {
                self.phase = AttachPhase::hydrate_keks(proj, FolderKeys::Repaired, false);
                Ok(None)
            }
            Err(RepairStepError::PossibleWriteRefusal(err)) => Ok(if is_repair {
                self.begin_repair_refusal_check(err)
            } else {
                self.begin_refusal_check(err)
            }),
            Err(RepairStepError::Other(err)) if is_forbidden_error(&err) => Ok(if is_repair {
                self.begin_repair_refusal_check(err)
            } else {
                self.begin_refusal_check(err)
            }),
            Err(RepairStepError::Other(err)) => Err(err),
        }
    }

    pub(in crate::sync) fn check_refreshed_projection(
        &mut self,
        doc_projection: Value,
        folders: FolderKeys,
        is_repair: bool,
    ) {
        self.phase = AttachPhase::CheckWriteAccess(Box::new(AttachWriteCheck {
            refusal: None,
            folders,
            is_repair,
            evidence: AttachEvidenceRead::HydrateKeks {
                sub: Box::new(HydrateContainerKeksStep::new(
                    doc_projection.clone(),
                    false,
                    false,
                )),
                doc_projection,
            },
        }));
    }

    pub(in crate::sync) fn prune_then_hydrate(
        &self,
        doc_projection: Value,
        after_prune: DetachAfterPrune,
    ) -> AttachPhase {
        AttachPhase::DetachRemoved {
            sub: Box::new(DetachRemovedSlotsStep::prune_only(
                self.local_id.clone(),
                self.document_id.clone(),
                doc_projection,
            )),
            after_prune,
        }
    }

    fn enter_writable_upload<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        doc_projection: Value,
        folders: FolderKeys,
    ) -> Result<(), SyncError> {
        let uploads = !list_pending_attachments(deps.storage, &self.local_id)?.is_empty();
        let head = HeadRef::from_verified(&doc_projection);
        // While something holds the files back, nothing needs a new key.
        if uploads
            && folders == FolderKeys::AsServed
            && needs_repair(deps, head)?
            && outgoing_attachments(deps, &self.local_id, &self.document_id, head)?
                == OutgoingWrites::Send
        {
            self.phase = AttachPhase::RepairAncestors(Box::new(RepairDocumentAncestorsStep::new(
                self.document_id.clone(),
                doc_projection,
            )));
        } else {
            let access = build_attachment_access_material(
                crate::sync::executor::VerifiedDocumentHeadRef::from_verified(&doc_projection),
                &self.document_id,
            )?;
            self.phase = AttachPhase::UploadPending(Box::new(UploadPendingAttachmentsStep::new(
                self.local_id.clone(),
                self.document_id.clone(),
                doc_projection,
                access,
            )));
        }
        Ok(())
    }

    #[inline(never)]
    pub(in crate::sync) fn advance_after_kek_hydration<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        doc_projection: Value,
        folders: FolderKeys,
        from_cache: bool,
    ) -> Result<(), SyncError> {
        let head = HeadRef::from_verified(&doc_projection);
        if !self.pending_repairs.is_empty() {
            if !may_write_with_complete_links(deps.exec, head)? {
                self.check_refreshed_projection(doc_projection, folders, true);
            } else if !self.enter_repair_upload(deps, doc_projection, folders)? {
                deps.exec.stats_mut().incr_attachment_sync();
                self.phase = AttachPhase::Done;
            }
            return Ok(());
        }
        if self.outgoing == OutgoingWrites::ReadOnly {
            self.phase = self.hydrate_missing(doc_projection, None);
            return Ok(());
        }
        if may_write_with_complete_links(deps.exec, head)? {
            return self.enter_writable_upload(deps, doc_projection, folders);
        }
        let uploads = !list_pending_attachments(deps.storage, &self.local_id)?.is_empty();
        if !uploads {
            // Reconcile already-detached remote slots read-only first; only if
            // an active server binding remains for a removed slot do we check
            // whether write access has returned (stale cache or joined group).
            self.outgoing = OutgoingWrites::ReadOnly;
            self.phase = self.prune_then_hydrate(
                doc_projection,
                DetachAfterPrune::CheckWriteIfActive {
                    folders,
                    from_cache,
                },
            );
            return Ok(());
        }
        let outgoing = outgoing_attachments(deps, &self.local_id, &self.document_id, head)?;
        if outgoing != OutgoingWrites::Send {
            self.outgoing = outgoing;
            self.phase = self.hydrate_missing(doc_projection, None);
            return Ok(());
        }
        self.start_pre_check(deps, doc_projection, folders, from_cache)
    }

    pub(in crate::sync) fn start_pre_check<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        doc_projection: Value,
        folders: FolderKeys,
        from_cache: bool,
    ) -> Result<(), SyncError> {
        if from_cache {
            self.phase = AttachPhase::CheckWriteAccess(Box::new(AttachWriteCheck {
                refusal: None,
                folders,
                is_repair: false,
                evidence: AttachEvidenceRead::Document(Box::new(
                    FetchVerifiedProjectionStep::document(self.document_id.clone()),
                )),
            }));
            return Ok(());
        }
        let groups =
            write_groups_to_refresh(deps.exec, HeadRef::from_verified(&doc_projection), false)?;
        if !groups.is_empty() {
            self.phase = AttachPhase::CheckWriteAccess(Box::new(AttachWriteCheck {
                refusal: None,
                folders,
                is_repair: false,
                evidence: AttachEvidenceRead::Groups {
                    doc_projection,
                    sub: Box::new(RecipientRefreshStep::new(groups)),
                },
            }));
            return Ok(());
        }
        self.settle_write_access_check(
            deps,
            AttachWriteAccess::Lost,
            None,
            folders,
            false,
            doc_projection,
        )
    }

    #[inline(never)]
    pub(in crate::sync) fn step_check_write_access<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut check: Box<AttachWriteCheck>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<SyncStepProgress<()>>, SyncError> {
        loop {
            let (access, doc_projection) = match check.evidence {
                AttachEvidenceRead::Document(mut read) => {
                    match read.step(deps, incoming.take(), &mut self.warmed_users)? {
                        SyncStepProgress::NeedHttp(req) => {
                            check.evidence = AttachEvidenceRead::Document(read);
                            self.phase = AttachPhase::CheckWriteAccess(check);
                            return Ok(Some(SyncStepProgress::NeedHttp(req)));
                        }
                        SyncStepProgress::Done(doc_projection) => {
                            let head = HeadRef::from_verified(&doc_projection);
                            if self.leave_foreign_if_needed(deps, head)? {
                                return Ok(None);
                            }
                            let sub = Box::new(HydrateContainerKeksStep::new(
                                doc_projection.clone(),
                                false,
                                false,
                            ));
                            check.evidence = AttachEvidenceRead::HydrateKeks {
                                doc_projection,
                                sub,
                            };
                            continue;
                        }
                    }
                }
                AttachEvidenceRead::HydrateKeks {
                    doc_projection,
                    mut sub,
                } => match sub.step(deps, incoming.take())? {
                    SyncStepProgress::NeedHttp(req) => {
                        check.evidence = AttachEvidenceRead::HydrateKeks {
                            doc_projection,
                            sub,
                        };
                        self.phase = AttachPhase::CheckWriteAccess(check);
                        return Ok(Some(SyncStepProgress::NeedHttp(req)));
                    }
                    SyncStepProgress::Done(()) => {
                        let head = HeadRef::from_verified(&doc_projection);
                        let groups =
                            write_groups_to_refresh(deps.exec, head, check.refusal.is_some())?;
                        if !groups.is_empty() {
                            check.evidence = AttachEvidenceRead::Groups {
                                doc_projection,
                                sub: Box::new(RecipientRefreshStep::new(groups)),
                            };
                            continue;
                        }
                        let access = if may_write(deps.exec, head)? {
                            AttachWriteAccess::Held
                        } else {
                            AttachWriteAccess::Lost
                        };
                        (access, doc_projection)
                    }
                },
                AttachEvidenceRead::Groups {
                    doc_projection,
                    mut sub,
                } => match sub.step(deps, incoming.take()) {
                    Ok(SyncStepProgress::NeedHttp(req)) => {
                        check.evidence = AttachEvidenceRead::Groups {
                            doc_projection,
                            sub,
                        };
                        self.phase = AttachPhase::CheckWriteAccess(check);
                        return Ok(Some(SyncStepProgress::NeedHttp(req)));
                    }
                    Ok(SyncStepProgress::Done(())) => {
                        let access =
                            if may_write(deps.exec, HeadRef::from_verified(&doc_projection))? {
                                AttachWriteAccess::Held
                            } else {
                                AttachWriteAccess::Lost
                            };
                        (access, doc_projection)
                    }
                    Err(err) if is_unread_group_error(&err) => {
                        (AttachWriteAccess::Unproven(err), doc_projection)
                    }
                    Err(err) => return Err(err),
                },
            };
            self.settle_write_access_check(
                deps,
                access,
                check.refusal,
                check.folders,
                check.is_repair,
                doc_projection,
            )?;
            return Ok(None);
        }
    }

    #[inline(never)]
    fn settle_write_access_check<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        access: AttachWriteAccess,
        refusal: Option<Box<SyncError>>,
        folders: FolderKeys,
        is_repair: bool,
        doc_projection: Value,
    ) -> Result<(), SyncError> {
        if is_repair {
            return self.settle_repair_write_access(deps, access, refusal, doc_projection, folders);
        }
        let app_kind = deps.exec.default_app_kind().to_owned();
        let has_uploads = !list_pending_attachments(deps.storage, &self.local_id)?.is_empty();
        let (lid, now) = (&self.local_id, deps.env.now_iso);
        match (access, refusal) {
            (AttachWriteAccess::Held, None) => {
                self.outgoing = OutgoingWrites::Send;
                self.enter_writable_upload(deps, doc_projection, folders)?;
            }
            (AttachWriteAccess::Lost, _) => {
                self.outgoing = OutgoingWrites::ReadOnly;
                if has_uploads {
                    record_attach_write_access_denied(deps.storage, &app_kind, lid, now)?;
                    self.phase = self.prune_then_hydrate(doc_projection, DetachAfterPrune::Hydrate);
                } else {
                    self.phase = self.hydrate_missing(doc_projection, None);
                }
            }
            (AttachWriteAccess::Held, Some(refusal)) => {
                forget_lost_attach_access(deps.storage, &app_kind, lid, now)?;
                self.outgoing = OutgoingWrites::ReadOnly;
                self.phase = self.hydrate_missing(doc_projection, Some(refusal));
            }
            (AttachWriteAccess::Unproven(_), Some(refusal)) => {
                self.outgoing = OutgoingWrites::ReadOnly;
                self.phase = self.hydrate_missing(doc_projection, Some(refusal));
            }
            (AttachWriteAccess::Unproven(err), None) => {
                self.outgoing = OutgoingWrites::ReadOnly;
                let after = has_uploads.then(|| Box::new(err));
                self.phase = self.hydrate_missing(doc_projection, after);
            }
        }
        Ok(())
    }
}
