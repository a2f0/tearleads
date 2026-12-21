//! What a pass does with queued edits that their user may no longer send.
//!
//! Such an edit must not keep newer text away, and it stays until its user decides.
//! The notice that the stored reason brings up offers to discard the edit. A 403 is
//! not signed, so the reason is stored only if the folders and groups that this
//! device has verified give the user less than "write".

use std::collections::BTreeSet;

use serde_json::Value;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::attachments::list_pending_attachments;
use tearleads_client::repos::documents::{
    DocumentSyncFailure, WRITE_ACCESS_DENIED_REFUSAL_CODE, get_document, set_document_sync_failure,
};
use tearleads_client::repos::history::has_queued_history_updates;
use tearleads_client::repos::waiting_moves::OutgoingWrites;

use super::SyncError;
use super::document_link_set_authority::{groups_without_author, may_write_to_one_of};
use super::document_stale_heal_seal::extract_doc_org_id;
use super::executor::DefaultSyncLaneExecutor;
use super::mutations::wire_types::is_forbidden_error;
use super::step_doc::{DocSyncPhase, DocumentSyncStepMachine, PassEntry, PullFinishAction};
use super::step_doc_purge::is_authoritative_doc_not_found;
use super::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use super::step_projection::FetchVerifiedProjectionStep;
use super::step_projection_checkpoints::{linked_folder_leaf_id, linked_folder_paths};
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

/// Whether the server gave verified current states for every folder named in the
/// signed `documentManifest.state.linkedContainerIds`. Without all of them, an
/// omitted folder could still grant `"write"` to this user.
fn all_linked_folders_served(doc_proj: &Value) -> Result<bool, SyncError> {
    let linked = doc_proj
        .pointer("/documentManifest/state/linkedContainerIds")
        .and_then(Value::as_array)
        .and_then(|ids| ids.iter().map(Value::as_str).collect::<Option<Vec<_>>>())
        .ok_or_else(|| SyncError::protocol("documentManifest missing linkedContainerIds"))?;
    let served: BTreeSet<&str> = linked_folder_paths(doc_proj)
        .filter_map(linked_folder_leaf_id)
        .collect();
    Ok(linked.iter().all(|id| served.contains(id)))
}

fn missing_linked_folder_error() -> SyncError {
    SyncError::protocol("document projection omitted a linked container")
}

/// Whether an error from reading a group policy only leaves membership unproven
/// (network failure or ordinary HTTP status refusal), rather than signalling
/// verification/crypto tampering, storage errors, auth, or billing challenges.
fn is_unread_group_error(err: &SyncError) -> bool {
    match err {
        SyncError::HttpStatus {
            status: 401 | 402, ..
        } => false,
        SyncError::HttpStatus {
            status: 403, code, ..
        } if code.as_deref() == Some("organization_two_factor_required") => false,
        SyncError::Port(PortError::Network(_)) | SyncError::HttpStatus { .. } => true,
        _ => false,
    }
}

pub(super) fn may_write(
    exec: &DefaultSyncLaneExecutor,
    doc_proj: &Value,
) -> Result<bool, SyncError> {
    let organization_id = extract_doc_org_id(doc_proj)?;
    may_write_to_one_of(exec, linked_folder_paths(doc_proj), &organization_id)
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
                                linked_folder_paths(&doc_proj),
                                &extract_doc_org_id(&doc_proj)?,
                            );
                            let all_served = all_linked_folders_served(&doc_proj)?;
                            self.doc_projection = Some(doc_proj);
                            if is_allowed {
                                WriteAccess::Held
                            } else if !groups.is_empty() {
                                let read = RecipientRefreshStep::new(groups);
                                check.evidence = EvidenceRead::Groups(Box::new(read));
                                continue;
                            } else if all_served {
                                WriteAccess::Lost
                            } else {
                                WriteAccess::Unproven(missing_linked_folder_error())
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
                        let doc_proj = self.current_projection()?;
                        if may_write(deps.exec, doc_proj)? {
                            WriteAccess::Held
                        } else if all_linked_folders_served(doc_proj)? {
                            WriteAccess::Lost
                        } else {
                            WriteAccess::Unproven(missing_linked_folder_error())
                        }
                    }
                    Err(err) if is_unread_group_error(&err) => WriteAccess::Unproven(err),
                    Err(err) => return Err(err),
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

    /// Whether `finalize_sync` may clear any prior `sync_failure`.
    ///
    /// Keeps `write_access_denied` when pending attachments still wait on a note
    /// that did not push an edit and does not hold verified write access.
    pub(super) fn should_clear_sync_failure<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
        proj: &Value,
    ) -> Result<bool, SyncError> {
        if self.outgoing != OutgoingWrites::Send
            && has_queued_history_updates(deps.storage, &self.app_kind, &self.local_id)?
        {
            return Ok(false);
        }
        if self.budget.pushed_edit || self.app_kind == crate::editing::CONTAINER_METADATA_APP_KIND {
            return Ok(true);
        }
        let waiting_files = !list_pending_attachments(deps.storage, &self.local_id)?.is_empty();
        let is_refused = get_document(deps.storage, &self.app_kind, &self.local_id)?
            .is_some_and(|doc| doc.sync_failure.is_write_access_denied());
        if waiting_files && is_refused {
            return Ok(self.outgoing == OutgoingWrites::Send
                && may_write(deps.exec, proj).unwrap_or(false));
        }
        Ok(true)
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
