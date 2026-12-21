//! Explicit resumable step-phase state machine for `AttachmentSync`
//! ([`AttachmentSyncStepMachine`]): verified projection + KEK hydration,
//! pending upload/bind, removed-slot detach reconciliation, and verified
//! Loro-driven attachment hydration.

use std::collections::BTreeSet;
use std::fmt;

use serde_json::Value;
use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_client::repos::attachments::list_pending_attachments;
use tearleads_client::repos::checkpoints::get_document_purge_checkpoint;
use tearleads_client::repos::document_runtime::restore_attachment_slots;
use tearleads_client::repos::documents::{
    DocumentSyncFailure, get_document, set_document_sync_failure,
};
use tearleads_client::repos::history::has_queued_history_updates;
use tearleads_client::repos::waiting_moves::OutgoingWrites;

use super::SyncError;
use super::document_link_set_authority::groups_without_author;
use super::document_stale_heal_seal::extract_doc_org_id;
use super::executor_doc_adopt_cleanup::{HeldNote, leave_foreign_document_in_pass};
use super::executor_keys::build_attachment_access_material;
use super::step_attach_detach::DetachRemovedSlotsStep;
use super::step_attach_hydrate::HydrateAttachmentsStep;
use super::step_attach_hydrate_download::HydrateDownloadLimits;
pub use super::step_attach_hydrate_download::{HydratedAttachmentDownload, MAX_HYDRATE_BLOB_BYTES};
use super::step_attach_upload::UploadPendingAttachmentsStep;
use super::step_doc_refused::{has_refused_pending_attachments, is_unread_group_error, may_write};
use super::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use super::step_key_logs::HydrateContainerKeksStep;
use super::step_projection::FetchVerifiedProjectionStep;
use super::step_projection_checkpoints::linked_folder_paths;
use super::step_recipient_refresh::RecipientRefreshStep;
use super::step_repair::RepairDocumentAncestorsStep;
use super::step_repair_targets::needs_repair;
use crate::editing::DOCUMENTS_APP_KIND;

enum AttachPhase {
    Init,
    FetchInitialProjection(Box<FetchVerifiedProjectionStep>),
    HydrateInitialKeks {
        doc_projection: Value,
        sub: Box<HydrateContainerKeksStep>,
        folders: FolderKeys,
    },
    RefreshWriteGroups {
        doc_projection: Value,
        folders: FolderKeys,
        sub: Box<RecipientRefreshStep>,
    },
    RepairAncestors(Box<RepairDocumentAncestorsStep>),
    UploadPending(Box<UploadPendingAttachmentsStep>),
    DetachRemoved(Box<DetachRemovedSlotsStep>),
    HydrateMissing {
        sub: Box<HydrateAttachmentsStep>,
        after_error: Option<Box<SyncError>>,
    },
    Done,
}

impl AttachPhase {
    fn hydrate_keks(doc_projection: Value, folders: FolderKeys) -> Self {
        Self::HydrateInitialKeks {
            sub: Box::new(HydrateContainerKeksStep::new(
                doc_projection.clone(),
                false,
                false,
            )),
            doc_projection,
            folders,
        }
    }
}

/// Whether this pass has tried to renew the outdated keys of the folders above.
#[derive(Clone, Copy, PartialEq, Eq)]
enum FolderKeys {
    AsServed,
    Repaired,
}

/// Resumable step-phase state machine for one `AttachmentSync` lane pass.
pub struct AttachmentSyncStepMachine {
    local_id: String,
    document_id: String,
    warmed_users: BTreeSet<String>,
    download_limits: HydrateDownloadLimits,
    outgoing: OutgoingWrites,
    completed_downloads: Vec<HydratedAttachmentDownload>,
    phase: AttachPhase,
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
            warmed_users: BTreeSet::new(),
            download_limits: HydrateDownloadLimits::default(),
            outgoing: OutgoingWrites::Send,
            completed_downloads: Vec::new(),
            phase: AttachPhase::Init,
        }
    }

    /// Whether this pass left attachments alone because of a waiting move.
    #[must_use]
    pub fn is_held_by_move(&self) -> bool {
        self.outgoing == OutgoingWrites::HeldByMove
    }

    /// Drains first-time attachment downloads persisted during hydration in this pass.
    pub fn take_completed_downloads(&mut self) -> Vec<HydratedAttachmentDownload> {
        std::mem::take(&mut self.completed_downloads)
    }

    /// Configures read-only hydration mode: skips pending local attachment
    /// uploads and removed-slot detaches so read/backup commands only download
    /// missing remote blobs.
    #[must_use]
    pub const fn with_hydrate_only(mut self, hydrate_only: bool) -> Self {
        self.outgoing = OutgoingWrites::read_only(hydrate_only);
        self
    }

    /// Configures the upper bound in bytes for total downloaded blob size on
    /// constrained hosts (e.g. browser OPFS `256 MiB` blob limit).
    #[must_use]
    pub const fn with_max_download_bytes(mut self, max_bytes: u64) -> Self {
        self.download_limits.max_download_bytes = Some(max_bytes);
        self
    }

    /// Configures the upper bound in bytes for unranged single-GET API blob
    /// downloads (e.g. `GET /blobs/{id}/bytes` across the WASM HTTP bridge).
    #[must_use]
    pub const fn with_max_unranged_download_bytes(mut self, max_bytes: u64) -> Self {
        self.download_limits.unranged_byte_cap = Some(max_bytes);
        self
    }

    /// Configures the per-request byte chunk size for HTTP `Range` downloads
    /// from signed object-storage URLs (defaults to `8 MiB`).
    #[must_use]
    pub const fn with_range_chunk_bytes(mut self, chunk_bytes: u64) -> Self {
        self.download_limits.range_chunk_bytes = if chunk_bytes == 0 { 1 } else { chunk_bytes };
        self
    }

    /// Advances the machine until the next HTTP boundary or completion.
    ///
    /// # Errors
    /// Returns [`SyncError`] on purge refusal, verification failure, HTTP error,
    /// crypto failure, blob I/O error, or SQLite error.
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
        // Refused notes with waiting uploads always fetch a fresh verified
        // projection so restored access is never masked by a cached read-only copy.
        let use_cache = self.outgoing == OutgoingWrites::ReadOnly
            || !has_refused_pending_attachments(deps.storage, DOCUMENTS_APP_KIND, &self.local_id)?;
        if use_cache
            && let Some(proj) = deps
                .exec
                .cached_document_projection(deps.storage, &self.document_id)?
        {
            self.enter_with_projection(deps, proj)?;
            return Ok(None);
        }
        self.phase = AttachPhase::FetchInitialProjection(Box::new(
            FetchVerifiedProjectionStep::document(self.document_id.clone()),
        ));
        Ok(None)
    }

    /// Goes on with the keys of the document's folders. A note held for somebody
    /// else's document is freed first: those folders may not open for this user.
    fn enter_with_projection<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        doc_projection: Value,
    ) -> Result<(), SyncError> {
        let held = HeldNote {
            app_kind: DOCUMENTS_APP_KIND,
            local_id: &self.local_id,
            document_id: &self.document_id,
        };
        if leave_foreign_document_in_pass(deps, held, &doc_projection)? {
            return Ok(());
        }
        self.phase = AttachPhase::hydrate_keks(doc_projection, FolderKeys::AsServed);
        Ok(())
    }

    fn hydrate_missing(
        &self,
        doc_projection: Value,
        after_error: Option<Box<SyncError>>,
    ) -> AttachPhase {
        AttachPhase::HydrateMissing {
            sub: Box::new(HydrateAttachmentsStep::new(
                self.local_id.clone(),
                self.document_id.clone(),
                doc_projection,
                self.download_limits,
            )),
            after_error,
        }
    }

    fn advance_after_kek_hydration<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        doc_projection: Value,
        folders: FolderKeys,
        groups_refreshed: bool,
    ) -> Result<(), SyncError> {
        let uploads = !list_pending_attachments(deps.storage, &self.local_id)?.is_empty();
        // New files reach a reader also while an own one waits to be sent.
        // Decide write access from the verified projection (refreshing any
        // write-granting groups first when outgoing attachment work exists),
        // never the unsigned SQLite listing column.
        let is_refused = self.outgoing != OutgoingWrites::ReadOnly
            && get_document(deps.storage, DOCUMENTS_APP_KIND, &self.local_id)?
                .is_some_and(|note| note.sync_failure.is_write_access_denied());
        if is_refused && !may_write(deps.exec, &doc_projection)? {
            let has_outgoing = uploads
                || deps.exec.has_removed_slot_states(&self.document_id)
                || !restore_attachment_slots(
                    deps.storage,
                    DOCUMENTS_APP_KIND,
                    &self.local_id,
                    &self.document_id,
                )?
                .is_empty();
            if has_outgoing && !groups_refreshed {
                let org_id = extract_doc_org_id(&doc_projection)?;
                let groups =
                    groups_without_author(deps.exec, linked_folder_paths(&doc_projection), &org_id);
                if !groups.is_empty() {
                    self.phase = AttachPhase::RefreshWriteGroups {
                        doc_projection,
                        folders,
                        sub: Box::new(RecipientRefreshStep::new(groups)),
                    };
                    return Ok(());
                }
            }
            self.outgoing = OutgoingWrites::ReadOnly;
        }
        if self.outgoing == OutgoingWrites::ReadOnly {
            self.phase = self.hydrate_missing(doc_projection, None);
            return Ok(());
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

    fn finish_hydrate_missing<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        downloads: Vec<HydratedAttachmentDownload>,
    ) -> Result<Option<SyncStepProgress<()>>, SyncError> {
        self.completed_downloads.extend(downloads);
        if self.outgoing == OutgoingWrites::Send
            && list_pending_attachments(deps.storage, &self.local_id)?.is_empty()
            && !has_queued_history_updates(deps.storage, DOCUMENTS_APP_KIND, &self.local_id)?
            && get_document(deps.storage, DOCUMENTS_APP_KIND, &self.local_id)?
                .is_some_and(|note| note.sync_failure.is_write_access_denied())
        {
            let _ = set_document_sync_failure(
                deps.storage,
                DOCUMENTS_APP_KIND,
                &self.local_id,
                &DocumentSyncFailure::None,
                deps.env.now_iso,
            )?;
        }
        deps.exec.stats_mut().incr_attachment_sync();
        Ok(Some(SyncStepProgress::Done(())))
    }

    fn step_refresh_write_groups<P: StepPorts>(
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
                self.advance_after_kek_hydration(deps, doc_projection, folders, true)?;
                Ok(None)
            }
            Err(err) if is_unread_group_error(&err) => {
                self.outgoing = OutgoingWrites::ReadOnly;
                self.phase = self.hydrate_missing(doc_projection, Some(Box::new(err)));
                Ok(None)
            }
            Err(err) => Err(err),
        }
    }

    fn step_hydrate_missing<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut sub: Box<HydrateAttachmentsStep>,
        after_error: Option<Box<SyncError>>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<SyncStepProgress<()>>, SyncError> {
        match sub.step(deps, incoming, &mut self.warmed_users)? {
            SyncStepProgress::NeedHttp(req) => {
                self.phase = AttachPhase::HydrateMissing { sub, after_error };
                Ok(Some(SyncStepProgress::NeedHttp(req)))
            }
            SyncStepProgress::Done(()) => {
                let downloads = sub.take_completed_downloads();
                if let Some(err) = after_error {
                    self.completed_downloads.extend(downloads);
                    return Err(*err);
                }
                self.finish_hydrate_missing(deps, downloads)
            }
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
                        self.enter_with_projection(deps, proj)?;
                        Ok(None)
                    }
                }
            }
            AttachPhase::HydrateInitialKeks {
                doc_projection,
                mut sub,
                folders,
            } => match sub.step(deps, incoming)? {
                SyncStepProgress::NeedHttp(req) => {
                    self.phase = AttachPhase::HydrateInitialKeks {
                        doc_projection,
                        sub,
                        folders,
                    };
                    Ok(Some(SyncStepProgress::NeedHttp(req)))
                }
                SyncStepProgress::Done(()) => {
                    self.advance_after_kek_hydration(deps, doc_projection, folders, false)?;
                    Ok(None)
                }
            },
            AttachPhase::RefreshWriteGroups {
                doc_projection,
                folders,
                sub,
            } => self.step_refresh_write_groups(deps, doc_projection, folders, sub, incoming),
            AttachPhase::RepairAncestors(mut sub) => {
                match sub.step(deps, incoming, &mut self.warmed_users)? {
                    SyncStepProgress::NeedHttp(req) => {
                        self.phase = AttachPhase::RepairAncestors(sub);
                        Ok(Some(SyncStepProgress::NeedHttp(req)))
                    }
                    SyncStepProgress::Done(proj) => {
                        self.phase = AttachPhase::hydrate_keks(proj, FolderKeys::Repaired);
                        Ok(None)
                    }
                }
            }
            AttachPhase::UploadPending(mut sub) => {
                match sub.step(deps, incoming, &mut self.warmed_users)? {
                    SyncStepProgress::NeedHttp(req) => {
                        self.phase = AttachPhase::UploadPending(sub);
                        Ok(Some(SyncStepProgress::NeedHttp(req)))
                    }
                    SyncStepProgress::Done(out) if out.outgoing != OutgoingWrites::Send => {
                        self.outgoing = out.outgoing;
                        self.phase = self.hydrate_missing(out.doc_projection, None);
                        Ok(None)
                    }
                    SyncStepProgress::Done(out) => {
                        let next = DetachRemovedSlotsStep::new(
                            self.local_id.clone(),
                            self.document_id.clone(),
                            out.doc_projection,
                            out.access,
                        );
                        self.phase = AttachPhase::DetachRemoved(Box::new(next));
                        Ok(None)
                    }
                }
            }
            AttachPhase::DetachRemoved(mut sub) => {
                match sub.step(deps, incoming, &mut self.warmed_users)? {
                    SyncStepProgress::NeedHttp(req) => {
                        self.phase = AttachPhase::DetachRemoved(sub);
                        Ok(Some(SyncStepProgress::NeedHttp(req)))
                    }
                    SyncStepProgress::Done(proj) => {
                        self.outgoing = sub.outgoing;
                        self.phase = self.hydrate_missing(proj, None);
                        Ok(None)
                    }
                }
            }
            AttachPhase::HydrateMissing { sub, after_error } => {
                self.step_hydrate_missing(deps, sub, after_error, incoming)
            }
            AttachPhase::Done => Ok(Some(SyncStepProgress::Done(()))),
        }
    }
}
