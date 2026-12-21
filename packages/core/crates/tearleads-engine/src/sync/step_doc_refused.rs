//! What a pass does with queued edits that their user may no longer send.
//!
//! Such an edit must not keep newer text away, and it stays until its user decides.
//! The notice that the stored reason brings up offers to discard the edit. A 403 is
//! not signed, so the reason is stored only if the folders and groups that this
//! device has verified give the user less than "write".

use serde_json::Value;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::documents::{
    DocumentSyncFailure, WRITE_ACCESS_DENIED_REFUSAL_CODE, get_document, set_document_sync_failure,
};

use super::SyncError;
use super::document_link_set_authority::{groups_without_author, may_write_to_one_of};
use super::document_stale_heal_seal::extract_doc_org_id;
use super::executor::DefaultSyncLaneExecutor;
use super::mutations::wire_types::is_forbidden_error;
use super::step_doc::{DocSyncPhase, DocumentSyncStepMachine, PassEntry, PullFinishAction};
use super::step_doc_purge::is_authoritative_doc_not_found;
use super::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use super::step_projection::FetchVerifiedProjectionStep;
use super::step_recipient_refresh::RecipientRefreshStep;
use super::step_repair::RepairDocumentAncestorsStep;

/// Finds out whether the user may still write to a document.
pub(super) struct WriteAccessCheck {
    /// What the server said to an edit. `None` if this device did not send it.
    refusal: Option<SyncError>,
    evidence: EvidenceRead,
}

/// What is being read again, as access may have been given since.
enum EvidenceRead {
    Document(Box<FetchVerifiedProjectionStep>),
    Groups(Box<RecipientRefreshStep>),
}

/// What the evidence says about edits that wait to be sent.
enum WriteAccess {
    Held,
    Lost,
    /// Some of it could not be read.
    Unproven(SyncError),
}

/// Every folder that `doc_proj` is in. The second list names those that the user
/// cannot open, as far as the server says.
fn folders_of(doc_proj: &Value) -> impl Iterator<Item = &Value> {
    ["authorizingContainerPaths", "linkedContainerPublicPaths"]
        .into_iter()
        .filter_map(|name| doc_proj.get(name).and_then(Value::as_array))
        .flatten()
}

pub(super) fn may_write(
    exec: &DefaultSyncLaneExecutor,
    doc_proj: &Value,
) -> Result<bool, SyncError> {
    let organization_id = extract_doc_org_id(doc_proj)?;
    may_write_to_one_of(exec, folders_of(doc_proj), &organization_id)
}

impl DocumentSyncStepMachine {
    /// Whether the queued edits wait until it is known that they may be sent. Asks
    /// once in a run; after that the server decides.
    pub(super) fn must_check_write_access(
        &mut self,
        exec: &DefaultSyncLaneExecutor,
        doc_proj: &Value,
    ) -> bool {
        let is_open =
            !self.budget.write_access_checked && matches!(may_write(exec, doc_proj), Ok(false));
        if is_open {
            self.check_write_access(None);
        }
        is_open
    }

    /// What a request that sends something came to, or `None` if the server refused
    /// it and the access is checked now.
    pub(super) fn unless_refused<T>(
        &mut self,
        sent: Result<T, SyncError>,
    ) -> Result<Option<T>, SyncError> {
        match sent {
            Err(refusal) if is_forbidden_error(&refusal) => {
                self.check_write_access(Some(refusal));
                Ok(None)
            }
            sent => sent.map(Some),
        }
    }

    pub(super) fn step_repair_ancestors<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        after_409_repair: bool,
        mut sub: Box<RepairDocumentAncestorsStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let repaired = match sub.step(deps, incoming, &mut self.warmed_users) {
            Err(err @ SyncError::ContainerKekRepairInaccessible { .. })
                if sub.may_be_write_refusal() =>
            {
                self.check_write_access(Some(err));
                return Ok(None);
            }
            other => other,
        };
        let Some(progress) = self.unless_refused(repaired)? else {
            return Ok(None);
        };
        match progress {
            SyncStepProgress::NeedHttp(req) => {
                self.phase = DocSyncPhase::RepairAncestors {
                    after_409_repair,
                    sub,
                };
                Ok(Some(req))
            }
            SyncStepProgress::Done(refreshed) => {
                self.doc_projection = Some(refreshed);
                self.phase = DocSyncPhase::StartPass(if after_409_repair {
                    PassEntry::After409Repair
                } else {
                    PassEntry::AfterRepair
                });
                Ok(None)
            }
        }
    }

    /// Reads the document, its folders, and their groups again.
    fn check_write_access(&mut self, refusal: Option<SyncError>) {
        self.budget.write_access_checked = true;
        let read = FetchVerifiedProjectionStep::document(self.document_id.clone());
        self.phase = DocSyncPhase::CheckWriteAccess(Box::new(WriteAccessCheck {
            refusal,
            evidence: EvidenceRead::Document(Box::new(read)),
        }));
    }

    pub(super) fn step_check_write_access<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut check: Box<WriteAccessCheck>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        loop {
            let access = match &mut check.evidence {
                EvidenceRead::Document(read) => {
                    match read.step(deps, incoming.take(), &mut self.warmed_users) {
                        Ok(SyncStepProgress::NeedHttp(request)) => {
                            self.phase = DocSyncPhase::CheckWriteAccess(check);
                            return Ok(Some(request));
                        }
                        Ok(SyncStepProgress::Done(doc_proj)) => {
                            let is_allowed = may_write(deps.exec, &doc_proj)?;
                            let groups = groups_without_author(
                                deps.exec,
                                folders_of(&doc_proj),
                                &extract_doc_org_id(&doc_proj)?,
                            );
                            self.doc_projection = Some(doc_proj);
                            if is_allowed {
                                WriteAccess::Held
                            } else if groups.is_empty() {
                                WriteAccess::Lost
                            } else {
                                let read = RecipientRefreshStep::new(groups);
                                check.evidence = EvidenceRead::Groups(Box::new(read));
                                continue;
                            }
                        }
                        Err(err) if is_authoritative_doc_not_found(&err) => {
                            self.enter_purge_recovery();
                            return Ok(None);
                        }
                        Err(err) => return Err(err),
                    }
                }
                EvidenceRead::Groups(read) => match read.step(deps, incoming.take()) {
                    Ok(SyncStepProgress::NeedHttp(request)) => {
                        self.phase = DocSyncPhase::CheckWriteAccess(check);
                        return Ok(Some(request));
                    }
                    Ok(SyncStepProgress::Done(())) => {
                        if may_write(deps.exec, self.current_projection()?)? {
                            WriteAccess::Held
                        } else {
                            WriteAccess::Lost
                        }
                    }
                    Err(err)
                        if matches!(
                            &err,
                            SyncError::Keying(_)
                                | SyncError::AccountSuspended(_)
                                | SyncError::TwoFactorRequired { .. }
                                | SyncError::SessionActorChanged { .. }
                        ) || matches!(
                            &err,
                            SyncError::HttpStatus { status: 403, code, .. }
                                if code.as_deref() == Some("organization_two_factor_required")
                        ) =>
                    {
                        return Err(err);
                    }
                    Err(err) => WriteAccess::Unproven(err),
                },
            };
            let after = match (access, check.refusal) {
                (WriteAccess::Held, None) => {
                    self.phase = DocSyncPhase::StartPass(PassEntry::Fresh);
                    return Ok(None);
                }
                (WriteAccess::Lost, _) => PullFinishAction::KeepRefusedEdits,
                // It is tried again later, and newer text arrives all the same.
                (WriteAccess::Held, Some(refusal)) => {
                    self.forget_lost_access(deps)?;
                    PullFinishAction::Fail(Box::new(refusal))
                }
                (WriteAccess::Unproven(_), Some(refusal)) => {
                    PullFinishAction::Fail(Box::new(refusal))
                }
                (WriteAccess::Unproven(err), None) => PullFinishAction::Fail(Box::new(err)),
            };
            self.enter_pull_all(after)?;
            return Ok(None);
        }
    }

    /// Takes back a reason that an earlier pass stored: the user may write again, so
    /// nobody is to be asked to discard the edits, even if the server still refuses.
    fn forget_lost_access<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<(), SyncError> {
        let document = get_document(deps.storage, &self.app_kind, &self.local_id)?;
        if document.is_some_and(|document| document.sync_failure.is_write_access_denied()) {
            let _ = set_document_sync_failure(
                deps.storage,
                &self.app_kind,
                &self.local_id,
                &DocumentSyncFailure::None,
                deps.env.now_iso,
            )?;
        }
        Ok(())
    }

    /// Ends a pass whose edits stay here because their user may no longer write.
    pub(super) fn keep_refused_edits<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<(), SyncError> {
        self.finalize_sync_with_failure(
            deps,
            Some((
                WRITE_ACCESS_DENIED_REFUSAL_CODE,
                "The edits on this device were not sent. Their user may only read the document.",
            )),
        )
    }
}
