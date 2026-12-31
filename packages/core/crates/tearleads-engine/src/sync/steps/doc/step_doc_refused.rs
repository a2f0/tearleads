//! What a pass does with queued edits that their user may no longer send.
//!
//! Such an edit must not keep newer text away, and it stays until its user decides.
//! The notice that the stored reason brings up offers to discard the edit. A 403 is
//! not signed, so the reason is stored only if the folders and groups that this
//! device has verified give the user less than "write".

use serde_json::Value;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError, StoragePort};
use tearleads_client::repos::attachments::list_pending_attachments;
use tearleads_client::repos::documents::{
    DocumentSyncFailure, WRITE_ACCESS_DENIED_REFUSAL_CODE, get_document, set_document_sync_failure,
};
use tearleads_client::repos::history::has_queued_history_updates;
use tearleads_client::repos::waiting_moves::OutgoingWrites;

use crate::sync::SyncError;
use crate::sync::documents::document_link_set_authority::{
    groups_without_author, may_write_directly_to_one_of, may_write_to_one_of,
    write_groups_for_refusal,
};
use crate::sync::documents::document_link_set_load::VerifiedFolderSlice;
use crate::sync::documents::document_stale_heal_seal::extract_doc_org_id;
use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::mutations::wire_types::is_forbidden_error;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::doc::step_doc::{
    DocSyncPhase, DocumentSyncStepMachine, PassEntry, PullFinishAction,
};
use crate::sync::steps::doc::step_doc_purge::is_authoritative_doc_not_found;
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::policy::step_projection_checkpoints::linked_folder_paths;
use crate::sync::steps::repair::step_recipient_refresh::{
    OutdatedRecipients, RecipientRefreshStep,
};
use crate::sync::steps::repair::step_repair::RepairDocumentAncestorsStep;
use crate::sync::steps::repair::step_repair_targets::RepairStepError;
use crate::sync::steps::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};

/// Finds out whether the user may still write to a document.
pub(in crate::sync) struct WriteAccessCheck {
    /// What the server said to an edit. `None` if this device did not send it.
    refusal: Option<SyncError>,
    evidence: EvidenceRead,
}

#[cfg(test)]
impl WriteAccessCheck {
    pub(in crate::sync) fn document_for_test(document_id: &str) -> Self {
        Self {
            refusal: None,
            evidence: EvidenceRead::Document(Box::new(FetchVerifiedProjectionStep::document(
                document_id,
            ))),
        }
    }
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

/// Whether an error from reading a group policy only leaves membership unproven
/// (network failure or ordinary HTTP status refusal), rather than signalling
/// verification/crypto tampering, storage errors, auth, or billing challenges.
pub(in crate::sync) fn is_unread_group_error(err: &SyncError) -> bool {
    match err {
        SyncError::HttpStatus(http) if matches!(http.status, 401 | 402) => false,
        SyncError::HttpStatus(http)
            if http.status == 403
                && http.code.as_deref() == Some("organization_two_factor_required") =>
        {
            false
        }
        SyncError::Port(PortError::Network(_))
        | SyncError::HttpStatus(_)
        | SyncError::PreparationExhausted(_)
        | SyncError::AmbiguousPreparationOutcome(_) => true,
        _ => false,
    }
}

#[inline(never)]
fn all_linked_folders_served(doc_proj: &Value) -> bool {
    let Some(linked) = doc_proj
        .pointer("/documentManifest/state/linkedContainerIds")
        .and_then(Value::as_array)
    else {
        return true;
    };
    linked.iter().filter_map(Value::as_str).all(|cid| {
        linked_folder_paths(doc_proj).any(|folder| {
            folder
                .get("path")
                .and_then(Value::as_array)
                .and_then(|p| p.last())
                .and_then(|leaf| leaf.pointer("/state/containerId"))
                .and_then(Value::as_str)
                == Some(cid)
        })
    })
}

fn check_doc_write(
    exec: &DefaultSyncLaneExecutor,
    head: VerifiedDocumentHeadRef<'_>,
    direct_only: bool,
) -> Result<bool, SyncError> {
    let org = extract_doc_org_id(head.as_projection())?;
    let slices = VerifiedFolderSlice::linked_of(head);
    if direct_only {
        may_write_directly_to_one_of(exec, &slices, &org)
    } else {
        may_write_to_one_of(exec, &slices, &org)
    }
}

#[inline(never)]
pub(in crate::sync) fn may_write(
    exec: &DefaultSyncLaneExecutor,
    doc_proj: &Value,
) -> Result<bool, SyncError> {
    check_doc_write(
        exec,
        VerifiedDocumentHeadRef::from_verified(doc_proj),
        false,
    )
}

/// Whether the author holds verified write access with all linked container
/// heads served. Returns `false` when write access is only group-backed and at
/// least one linked container head is omitted (the signature of a read-only
/// multi-linked projection after a group-membership revocation before folder
/// rekey), so callers refresh write groups instead of aborting on missing heads.
#[inline(never)]
pub(in crate::sync) fn may_write_with_complete_links(
    exec: &DefaultSyncLaneExecutor,
    doc_proj: &Value,
) -> Result<bool, SyncError> {
    if !may_write(exec, doc_proj)? {
        return Ok(false);
    }
    if all_linked_folders_served(doc_proj) {
        return Ok(true);
    }
    check_doc_write(exec, VerifiedDocumentHeadRef::from_verified(doc_proj), true)
}

/// Returns write-granting groups that must be refreshed before settling write
/// access on `doc_proj`. When verifying a server 403 (`verifying_refusal`) or
/// an incomplete multi-linked projection, and no direct user/owner grant covers
/// the author, refreshes all write-granting groups so a membership revocation
/// before folder rekey is detected.
#[inline(never)]
pub(in crate::sync) fn write_groups_to_refresh(
    exec: &DefaultSyncLaneExecutor,
    doc_proj: &Value,
    verifying_refusal: bool,
) -> Result<OutdatedRecipients, SyncError> {
    let org = extract_doc_org_id(doc_proj)?;
    let slices = VerifiedFolderSlice::linked_of(VerifiedDocumentHeadRef::from_verified(doc_proj));
    if may_write(exec, doc_proj)? {
        let suspect_group_revocation = verifying_refusal || !all_linked_folders_served(doc_proj);
        if !suspect_group_revocation || may_write_directly_to_one_of(exec, &slices, &org)? {
            return Ok(OutdatedRecipients::default());
        }
        return Ok(write_groups_for_refusal(exec, &slices, &org));
    }
    Ok(groups_without_author(exec, &slices, &org))
}

pub(in crate::sync) const WRITE_ACCESS_DENIED_MESSAGE: &str =
    "The edits on this device were not sent. Their user may only read the document.";

/// Whether `(app_kind, local_id)` is a non-metadata document with at least one
/// pending attachment upload waiting.
pub(in crate::sync) fn has_pending_attachments<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Result<bool, SyncError> {
    if app_kind == crate::editing::CONTAINER_METADATA_APP_KIND {
        return Ok(false);
    }
    Ok(!list_pending_attachments(storage, local_id)?.is_empty())
}

/// Whether `(app_kind, local_id)` is a non-metadata document marked
/// `write_access_denied` with at least one pending attachment still waiting.
pub(in crate::sync) fn has_refused_pending_attachments<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Result<bool, SyncError> {
    Ok(has_pending_attachments(storage, app_kind, local_id)?
        && get_document(storage, app_kind, local_id)?
            .is_some_and(|doc| doc.sync_failure.is_write_access_denied()))
}

impl DocumentSyncStepMachine {
    /// Whether the queued edits wait until it is known that they may be sent. Asks
    /// once in a run; after that the server decides.
    pub(in crate::sync) fn must_check_write_access(
        &mut self,
        exec: &DefaultSyncLaneExecutor,
        doc_proj: &Value,
    ) -> Result<bool, SyncError> {
        let is_open =
            !self.budget.write_access_checked && !may_write_with_complete_links(exec, doc_proj)?;
        if is_open {
            self.check_write_access(None);
        }
        Ok(is_open)
    }

    /// Whether an attachment-only note (`queued.is_empty()`) with pending
    /// uploads needs a fresh document/group write-access check before deciding
    /// whether to store or clear `write_access_denied`.
    pub(in crate::sync) fn must_check_attachment_write_access<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        doc_proj: &Value,
    ) -> Result<bool, SyncError> {
        if self.budget.write_access_checked
            || !has_pending_attachments(deps.storage, &self.app_kind, &self.local_id)?
            || self.edits_wait(deps)?
        {
            return Ok(false);
        }
        self.must_check_write_access(deps.exec, doc_proj)
    }

    /// What a request that sends something came to, or `None` if the server refused
    /// it and the access is checked now.
    pub(in crate::sync) fn unless_refused<T>(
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

    pub(in crate::sync) fn step_repair_ancestors<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        after_409_repair: bool,
        mut sub: Box<RepairDocumentAncestorsStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let repaired = match sub.step_classified(deps, incoming, &mut self.warmed_users) {
            Err(RepairStepError::PossibleWriteRefusal(err)) => {
                self.check_write_access(Some(err));
                return Ok(None);
            }
            Err(RepairStepError::Other(err)) => Err(err),
            Ok(progress) => Ok(progress),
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
                if sub.did_refetch_document() {
                    self.budget.rewind_audit.note_live_projection();
                }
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

    /// The repair of the folders that `projection`, the copy held of the document, names.
    pub(in crate::sync) fn ancestor_repair(
        &self,
        projection: Value,
    ) -> Box<RepairDocumentAncestorsStep> {
        let repair = RepairDocumentAncestorsStep::new(self.document_id.clone(), projection);
        Box::new(repair.stored_as(&self.app_kind, &self.local_id))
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

    pub(in crate::sync) fn step_check_write_access<P: StepPorts>(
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
                            self.require_own_name(&doc_proj)?;
                            self.budget.rewind_audit.note_live_projection();
                            // Read-only projections intentionally omit `linkedContainerPublicPaths`
                            // for unshared co-linked folders (`writerProjection.ts`), so write
                            // access is decided from all served verified paths and their groups.
                            let groups = write_groups_to_refresh(
                                deps.exec,
                                &doc_proj,
                                check.refusal.is_some(),
                            )?;
                            if !groups.is_empty() {
                                self.doc_projection = Some(doc_proj);
                                let read = RecipientRefreshStep::new(groups);
                                check.evidence = EvidenceRead::Groups(Box::new(read));
                                continue;
                            }
                            let is_allowed = may_write(deps.exec, &doc_proj)?;
                            self.doc_projection = Some(doc_proj);
                            if is_allowed {
                                WriteAccess::Held
                            } else {
                                WriteAccess::Lost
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
    pub(in crate::sync) fn should_clear_sync_failure<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
        proj: &Value,
    ) -> Result<bool, SyncError> {
        if get_document(deps.storage, &self.app_kind, &self.local_id)?
            .is_some_and(|doc| doc.sync_failure.is_blob_bytes_missing())
        {
            return Ok(false);
        }
        if self.outgoing != OutgoingWrites::Send
            && has_queued_history_updates(deps.storage, &self.app_kind, &self.local_id)?
        {
            return Ok(false);
        }
        if self.budget.pushed_edit {
            return Ok(true);
        }
        if has_refused_pending_attachments(deps.storage, &self.app_kind, &self.local_id)? {
            return Ok(self.outgoing == OutgoingWrites::Send && may_write(deps.exec, proj)?);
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
    pub(in crate::sync) fn keep_refused_edits<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<(), SyncError> {
        self.finalize_sync_with_failure(
            deps,
            Some((
                WRITE_ACCESS_DENIED_REFUSAL_CODE,
                WRITE_ACCESS_DENIED_MESSAGE,
            )),
        )
    }

    pub(in crate::sync) fn refresh_metadata_projection<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
        doc_peer_id: u64,
    ) -> Result<(), SyncError> {
        if self.app_kind == crate::editing::CONTAINER_METADATA_APP_KIND {
            let _ = crate::editing::refresh_container_projection_from_metadata(
                deps.storage,
                &self.local_id,
                doc_peer_id,
                deps.env.now_iso,
            )
            .map_err(|err| SyncError::Protocol(err.to_string()))?;
        }
        Ok(())
    }

    pub(in crate::sync) fn refresh_metadata_projection_best_effort<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) {
        if self.app_kind == crate::editing::CONTAINER_METADATA_APP_KIND
            && let Ok(doc_peer_id) =
                deps.exec
                    .peer_id_for_document(deps.storage, &self.app_kind, &self.local_id)
        {
            let _ = self.refresh_metadata_projection(deps, doc_peer_id);
        }
    }
}
