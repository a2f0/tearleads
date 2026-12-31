//! Explicit resumable step-phase state machine for `AttachmentSync`
//! ([`AttachmentSyncStepMachine`]): verified projection + KEK hydration,
//! pending upload/bind, removed-slot detach reconciliation, and verified
//! Loro-driven attachment hydration.

use serde_json::Value;
use std::fmt;
use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_client::repos::checkpoints::get_document_purge_checkpoint;
use tearleads_client::repos::waiting_moves::OutgoingWrites;
use tearleads_core::canonical::StringSet;

use super::step_attach_detach::{DetachRemovedSlotsStep, DetachStepOutcome};
use super::step_attach_hydrate::HydrateAttachmentsStep;
use super::step_attach_hydrate_download::HydrateDownloadLimits;
pub use super::step_attach_hydrate_download::{HydratedAttachmentDownload, MAX_HYDRATE_BLOB_BYTES};
use super::step_attach_refused::{AttachWriteCheck, DetachAfterPrune};
use super::step_attach_repair::{RepairAttachmentTask, is_retryable_repair_error};
use super::step_attach_upload::{UploadPendingAttachmentsStep, UploadPendingOutcome};
use crate::sync::SyncError;
use crate::sync::crawl::places::places_parse::parse_signed_projection_places;
use crate::sync::crawl::signed_places::CachedDocPlaceCheck;
use crate::sync::held_placements::VerifiedDocumentHeadRef as HeadRef;
use crate::sync::ids::DocumentId;
use crate::sync::mutations::wire_types::is_forbidden_error;
use crate::sync::runner::executor_doc_adopt_cleanup::{HeldNote, leave_foreign_document_in_pass};
use crate::sync::steps::doc::step_doc_refused::has_refused_pending_attachments;
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::repair::step_repair::RepairDocumentAncestorsStep;
use crate::sync::steps::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use crate::sync::steps::step_key_logs::HydrateContainerKeksStep;

pub(in crate::sync) enum AttachPhase {
    Init,
    FetchInitialProjection(Box<FetchVerifiedProjectionStep>),
    HydrateInitialKeks {
        doc_projection: Value,
        sub: Box<HydrateContainerKeksStep>,
        folders: FolderKeys,
        from_cache: bool,
    },
    CheckWriteAccess(Box<AttachWriteCheck>),
    RepairAncestors(Box<RepairDocumentAncestorsStep>),
    UploadPending(Box<UploadPendingAttachmentsStep>),
    DetachRemoved {
        sub: Box<DetachRemovedSlotsStep>,
        after_prune: DetachAfterPrune,
    },
    HydrateMissing {
        sub: Box<HydrateAttachmentsStep>,
        after_error: Option<Box<SyncError>>,
    },
    Done,
}

impl AttachPhase {
    pub(in crate::sync) fn hydrate_keks(
        doc_projection: Value,
        folders: FolderKeys,
        from_cache: bool,
    ) -> Self {
        Self::HydrateInitialKeks {
            sub: Box::new(HydrateContainerKeksStep::new(
                doc_projection.clone(),
                false,
                false,
            )),
            doc_projection,
            folders,
            from_cache,
        }
    }
}

/// Whether this pass has tried to renew the outdated keys of the folders above.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(in crate::sync) enum FolderKeys {
    AsServed,
    Repaired,
}

/// Resumable step-phase state machine for one `AttachmentSync` lane pass.
pub struct AttachmentSyncStepMachine {
    pub(in crate::sync) local_id: String,
    pub(in crate::sync) document_id: String,
    pub(in crate::sync) warmed_users: StringSet,
    download_limits: HydrateDownloadLimits,
    pub(in crate::sync) outgoing: OutgoingWrites,
    pub(in crate::sync) hydrate_only: bool,
    pub(in crate::sync) check_repair: bool,
    pub(in crate::sync) captured_repair_token: Option<String>,
    pub(in crate::sync) pending_repairs: Vec<RepairAttachmentTask>,
    pub(in crate::sync) pending_missing_blob_message: Option<String>,
    pub(in crate::sync) completed_downloads: Vec<HydratedAttachmentDownload>,
    pub(in crate::sync) phase: AttachPhase,
}

impl fmt::Debug for AttachmentSyncStepMachine {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AttachmentSyncStepMachine")
            .field("local_id", &self.local_id)
            .field("document_id", &self.document_id)
            .finish_non_exhaustive()
    }
}

impl AttachmentSyncStepMachine {
    /// Creates a new resumable `AttachmentSync` step machine for `(local_id, document_id)`.
    #[must_use]
    pub fn new(local_id: impl Into<String>, document_id: impl Into<String>) -> Self {
        Self {
            local_id: local_id.into(),
            document_id: document_id.into(),
            warmed_users: StringSet::new(),
            download_limits: HydrateDownloadLimits::default(),
            outgoing: OutgoingWrites::Send,
            hydrate_only: false,
            check_repair: false,
            captured_repair_token: None,
            pending_repairs: Vec::new(),
            pending_missing_blob_message: None,
            completed_downloads: Vec::new(),
            phase: AttachPhase::Init,
        }
    }

    /// Enables holder-side missing-blob repair inspection during hydration.
    #[must_use]
    pub const fn with_check_repair(mut self, check_repair: bool) -> Self {
        self.check_repair = check_repair;
        self
    }

    /// True if a repair check was requested and has not yet settled cleanly.
    #[must_use]
    pub fn needs_repair_retry(&self) -> bool {
        self.check_repair || !self.pending_repairs.is_empty()
    }

    /// Whether this pass left files behind that wait for a move or for the user.
    #[must_use]
    pub const fn is_held(&self) -> bool {
        self.outgoing.is_held()
    }

    /// Drains first-time attachment downloads persisted during hydration in this pass.
    pub fn take_completed_downloads(&mut self) -> Vec<HydratedAttachmentDownload> {
        std::mem::take(&mut self.completed_downloads)
    }

    /// Configures read-only hydration mode (skips uploads, detaches, and repair).
    #[must_use]
    pub const fn with_hydrate_only(mut self, hydrate_only: bool) -> Self {
        self.hydrate_only = hydrate_only;
        self.outgoing = OutgoingWrites::read_only(hydrate_only);
        self
    }

    /// Configures total downloaded blob size cap for constrained hosts.
    #[must_use]
    pub const fn with_max_download_bytes(mut self, max_bytes: u64) -> Self {
        self.download_limits.max_download_bytes = Some(max_bytes);
        self
    }

    /// Configures single-GET API blob download cap across the HTTP bridge.
    #[must_use]
    pub const fn with_max_unranged_download_bytes(mut self, max_bytes: u64) -> Self {
        self.download_limits.unranged_byte_cap = Some(max_bytes);
        self
    }

    /// Configures per-request `Range` chunk size for signed object-storage URLs.
    #[must_use]
    pub const fn with_range_chunk_bytes(mut self, chunk_bytes: u64) -> Self {
        self.download_limits.range_chunk_bytes = if chunk_bytes == 0 { 1 } else { chunk_bytes };
        self
    }

    /// Advances the machine until the next HTTP boundary or completion.
    ///
    /// # Errors
    /// Returns [`SyncError`] on purge, verification, HTTP, crypto, blob, or SQLite failure.
    pub fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<()>, SyncError> {
        loop {
            if let Some(progress) = self.step_phase(deps, incoming.take())? {
                return Ok(progress);
            }
        }
    }

    fn step_init<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<Option<SyncStepProgress<()>>, SyncError> {
        if get_document_purge_checkpoint(deps.storage, &self.document_id)?.is_some() {
            return Err(SyncError::Protocol(format!(
                "refusing attachment sync for terminally purged document {}",
                self.document_id
            )));
        }
        self.capture_durable_repair_request(deps)?;
        // Refused notes with waiting uploads always fetch a fresh verified
        // projection so restored access is never masked by a cached read-only copy.
        let app_kind = deps.exec.default_app_kind().to_owned();
        if (self.outgoing == OutgoingWrites::ReadOnly
            || !has_refused_pending_attachments(deps.storage, &app_kind, &self.local_id)?)
            && let Some(proj) = deps
                .exec
                .cached_document_projection(deps.storage, &self.document_id)?
        {
            let check = CachedDocPlaceCheck {
                outgoing: self.outgoing,
                has_queued_edits: false,
                app_kind: &app_kind,
                local_id: &self.local_id,
                document_id: DocumentId::new(&self.document_id),
            };
            if !check.has_unsent_work(deps.storage)?
                || !check.cached_place_needs_refresh(
                    deps.exec,
                    deps.storage,
                    &parse_signed_projection_places(&proj, None)?,
                )?
            {
                self.enter_with_projection(deps, proj, true)?;
                return Ok(None);
            }
        }
        self.phase = AttachPhase::FetchInitialProjection(Box::new(
            FetchVerifiedProjectionStep::document(self.document_id.clone()),
        ));
        Ok(None)
    }

    pub(in crate::sync) fn leave_foreign_if_needed<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
        doc_projection: HeadRef<'_>,
    ) -> Result<bool, SyncError> {
        let app_kind = deps.exec.default_app_kind().to_owned();
        let held = HeldNote {
            app_kind: &app_kind,
            local_id: &self.local_id,
            document_id: &self.document_id,
        };
        leave_foreign_document_in_pass(deps, held, doc_projection.as_projection())
    }

    /// Goes on with the keys of the document's folders. A note held for somebody
    /// else's document is freed first: those folders may not open for this user.
    fn enter_with_projection<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        doc_projection: Value,
        from_cache: bool,
    ) -> Result<(), SyncError> {
        if self.leave_foreign_if_needed(deps, HeadRef::from_verified(&doc_projection))? {
            return Ok(());
        }
        self.phase = AttachPhase::hydrate_keks(doc_projection, FolderKeys::AsServed, from_cache);
        Ok(())
    }

    pub(in crate::sync) fn hydrate_missing(
        &self,
        doc_projection: Value,
        after_error: Option<Box<SyncError>>,
    ) -> AttachPhase {
        AttachPhase::HydrateMissing {
            sub: Box::new(
                HydrateAttachmentsStep::new(
                    self.local_id.clone(),
                    self.document_id.clone(),
                    doc_projection,
                    self.download_limits,
                )
                .with_check_repair(self.check_repair && !self.hydrate_only),
            ),
            after_error,
        }
    }

    fn step_hydrate_missing<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut sub: Box<HydrateAttachmentsStep>,
        after_error: Option<Box<SyncError>>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<SyncStepProgress<()>>, SyncError> {
        match sub.step(deps, incoming, &mut self.warmed_users) {
            Ok(SyncStepProgress::NeedHttp(req)) => {
                self.phase = AttachPhase::HydrateMissing { sub, after_error };
                Ok(Some(SyncStepProgress::NeedHttp(req)))
            }
            Ok(SyncStepProgress::Done(())) => {
                let downloads = sub.take_completed_downloads();
                let missing_blob_message = sub.take_missing_blob_bytes_message();
                let repair_tasks = sub.take_repair_tasks();
                if let Some(err) = after_error {
                    self.completed_downloads.extend(downloads);
                    return Err(*err);
                }
                if !self.hydrate_only && !repair_tasks.is_empty() {
                    self.completed_downloads.extend(downloads);
                    self.settle_hydrate_missing_failure(deps, missing_blob_message)?;
                    self.pending_repairs = repair_tasks;
                    self.phase = AttachPhase::CheckWriteAccess(Box::new(
                        AttachWriteCheck::for_repair(self.document_id.clone()),
                    ));
                    return Ok(None);
                }
                if self.check_repair && !self.hydrate_only {
                    self.check_repair = false;
                    self.clear_durable_repair_request(deps)?;
                }
                self.finish_hydrate_missing(deps, downloads, missing_blob_message)
            }
            Err(err) => {
                self.completed_downloads
                    .extend(sub.take_completed_downloads());
                Err(err)
            }
        }
    }

    #[inline(never)]
    fn step_detach_removed<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut sub: Box<DetachRemovedSlotsStep>,
        after_prune: DetachAfterPrune,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<SyncStepProgress<()>>, SyncError> {
        match sub.step(deps, incoming, &mut self.warmed_users) {
            Ok(SyncStepProgress::NeedHttp(req)) => {
                self.phase = AttachPhase::DetachRemoved { sub, after_prune };
                Ok(Some(SyncStepProgress::NeedHttp(req)))
            }
            Ok(SyncStepProgress::Done(DetachStepOutcome::AccessLost(proj))) => {
                self.check_refreshed_projection(proj, FolderKeys::AsServed, false);
                Ok(None)
            }
            Ok(SyncStepProgress::Done(DetachStepOutcome::Done {
                doc_projection,
                outgoing,
                has_active_removed_binding,
            })) => {
                self.outgoing = outgoing;
                if has_active_removed_binding
                    && let DetachAfterPrune::CheckWriteIfActive {
                        folders,
                        from_cache,
                    } = after_prune
                {
                    self.start_pre_check(deps, doc_projection, folders, from_cache)?;
                } else {
                    self.phase = self.hydrate_missing(doc_projection, None);
                }
                Ok(None)
            }
            Err(err) if sub.is_write_mode() && is_forbidden_error(&err) => {
                Ok(self.begin_refusal_check(err))
            }
            Err(err) => Err(err),
        }
    }

    fn step_phase<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<SyncStepProgress<()>>, SyncError> {
        match std::mem::replace(&mut self.phase, AttachPhase::Done) {
            AttachPhase::Init => self.step_init(deps),
            AttachPhase::FetchInitialProjection(mut sub) => {
                match sub.step(deps, incoming, &mut self.warmed_users)? {
                    SyncStepProgress::NeedHttp(req) => {
                        self.phase = AttachPhase::FetchInitialProjection(sub);
                        Ok(Some(SyncStepProgress::NeedHttp(req)))
                    }
                    SyncStepProgress::Done(proj) => {
                        self.enter_with_projection(deps, proj, false)?;
                        Ok(None)
                    }
                }
            }
            AttachPhase::HydrateInitialKeks {
                doc_projection,
                mut sub,
                folders,
                from_cache,
            } => match sub.step(deps, incoming)? {
                SyncStepProgress::NeedHttp(req) => {
                    self.phase = AttachPhase::HydrateInitialKeks {
                        doc_projection,
                        sub,
                        folders,
                        from_cache,
                    };
                    Ok(Some(SyncStepProgress::NeedHttp(req)))
                }
                SyncStepProgress::Done(()) => {
                    self.advance_after_kek_hydration(deps, doc_projection, folders, from_cache)?;
                    Ok(None)
                }
            },
            AttachPhase::CheckWriteAccess(check) => {
                self.step_check_write_access(deps, check, incoming)
            }
            AttachPhase::RepairAncestors(sub) => self.step_repair_ancestors(deps, sub, incoming),
            AttachPhase::UploadPending(sub) => self.step_upload_pending(deps, sub, incoming),
            AttachPhase::DetachRemoved { sub, after_prune } => {
                self.step_detach_removed(deps, sub, after_prune, incoming)
            }
            AttachPhase::HydrateMissing { sub, after_error } => {
                self.step_hydrate_missing(deps, sub, after_error, incoming)
            }
            AttachPhase::Done => Ok(Some(SyncStepProgress::Done(()))),
        }
    }

    fn step_upload_pending<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut sub: Box<UploadPendingAttachmentsStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<SyncStepProgress<()>>, SyncError> {
        let is_repair = sub.is_repair_mode();
        match sub.step(deps, incoming, &mut self.warmed_users) {
            Ok(SyncStepProgress::NeedHttp(req)) => {
                self.phase = AttachPhase::UploadPending(sub);
                Ok(Some(SyncStepProgress::NeedHttp(req)))
            }
            Ok(SyncStepProgress::Done(UploadPendingOutcome::AccessLost(proj))) if is_repair => {
                self.pending_repairs = sub.take_remaining_repair_tasks();
                self.check_refreshed_projection(proj, FolderKeys::AsServed, true);
                Ok(None)
            }
            Ok(SyncStepProgress::Done(UploadPendingOutcome::Ready { outgoing, .. }))
                if is_repair =>
            {
                self.outgoing = outgoing;
                if outgoing == OutgoingWrites::Send {
                    self.check_repair = false;
                    self.clear_durable_repair_request(deps)?;
                }
                deps.exec.stats_mut().incr_attachment_sync();
                Ok(Some(SyncStepProgress::Done(())))
            }
            Err(err) if is_repair && is_forbidden_error(&err) => {
                self.pending_repairs = sub.take_remaining_repair_tasks();
                Ok(self.begin_repair_refusal_check(err))
            }
            Err(err) if is_repair => {
                if sub.settled_with_slot_error() || !is_retryable_repair_error(&err) {
                    self.check_repair = false;
                    self.clear_durable_repair_request(deps)?;
                }
                Err(err)
            }
            Ok(SyncStepProgress::Done(UploadPendingOutcome::AccessLost(proj))) => {
                self.check_refreshed_projection(proj, FolderKeys::AsServed, false);
                Ok(None)
            }
            Ok(SyncStepProgress::Done(UploadPendingOutcome::Ready {
                doc_projection,
                outgoing,
                ..
            })) if outgoing != OutgoingWrites::Send => {
                self.outgoing = outgoing;
                self.phase = self.hydrate_missing(doc_projection, None);
                Ok(None)
            }
            Ok(SyncStepProgress::Done(UploadPendingOutcome::Ready {
                doc_projection,
                access,
                ..
            })) => {
                let next = DetachRemovedSlotsStep::new(
                    self.local_id.clone(),
                    self.document_id.clone(),
                    doc_projection,
                    *access,
                );
                self.phase = AttachPhase::DetachRemoved {
                    sub: Box::new(next),
                    after_prune: DetachAfterPrune::Hydrate,
                };
                Ok(None)
            }
            Err(err) if is_forbidden_error(&err) => Ok(self.begin_refusal_check(err)),
            Err(err) => Err(err),
        }
    }
}
