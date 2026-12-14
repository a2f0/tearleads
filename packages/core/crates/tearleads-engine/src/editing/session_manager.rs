//! Registry and lifecycle coordinator for open interactive CRDT document
//! sessions keyed by `local_id` ([`DocumentSessionManager`]).

use std::collections::BTreeSet;

use tearleads_client::ports::{RngPort, StoragePort};
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, list_pending_attachments,
};
use tearleads_client::repos::document_runtime::record_attachment_slots;
use tearleads_client::repos::documents::{get_document, get_document_projection};
use tearleads_core::canonical::StringMap;

use crate::crdt::document_shape::list_document_attachments;

use crate::materializer::ProjectionSliceChanges;

use super::backfill::is_backfill_document_decode_error;
use super::error::EditingError;
use super::session::DocumentSession;
use super::session_ops::apply_edit_to_doc;
use super::session_ops_validate::collect_removed_attachment_slots;
use super::session_persist::{create_and_persist_session, load_existing_session_parts};
use super::session_state::{DocumentSessionStateEvent, transition_session_lifecycle};
use super::session_types::{
    DocumentSessionCommitMode, DocumentSessionEdit, DocumentSessionSnapshot,
    OpenDocumentSessionOptions,
};

/// Parameters for applying one edit with optional verified local attachment
/// blob projections to an open session.
#[derive(Debug, Clone, Copy)]
pub struct ApplySessionEditRequest<'a> {
    /// Target local document identifier.
    pub local_id: &'a str,
    /// CRDT edit operation (or `Batch`) to apply.
    pub edit: &'a DocumentSessionEdit,
    /// Verified local blob projection records to upsert atomically on commit.
    pub attachment_projections: &'a [AttachmentBlobProjectionRecord],
    /// Durability strategy (`Immediate`, `DeferRemoteSync`, or `StageOnly`).
    pub commit_mode: DocumentSessionCommitMode,
    /// ISO-8601 timestamp for persisted history/projection metadata.
    pub now_iso: &'a str,
}

/// Manages open in-memory [`DocumentSession`] instances keyed by `local_id`,
/// keeping live `LoroDoc`s hot across rapid interactive edits.
#[derive(Debug, Default)]
pub struct DocumentSessionManager {
    sessions: StringMap<DocumentSession>,
}

impl DocumentSessionManager {
    /// Creates an empty session manager.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns the number of currently open sessions.
    #[must_use]
    pub fn len(&self) -> usize {
        self.sessions.len()
    }

    /// Returns `true` when no sessions are open.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.sessions.is_empty()
    }

    /// Returns sorted `local_id`s of all currently open sessions.
    #[must_use]
    pub fn open_local_ids(&self) -> Vec<String> {
        self.sessions.keys().cloned().collect()
    }

    /// Returns `true` if a live session is open for `local_id`.
    #[must_use]
    pub fn is_open(&self, local_id: &str) -> bool {
        self.sessions.contains_key(local_id)
    }

    /// Borrows an open [`DocumentSession`] by `local_id`.
    #[must_use]
    pub fn get(&self, local_id: &str) -> Option<&DocumentSession> {
        self.sessions.get(local_id)
    }

    /// Closes and drops the live session for `local_id`, returning `true` if it was open.
    pub fn close_session(&mut self, local_id: &str) -> bool {
        self.sessions.remove(local_id).is_some()
    }

    /// Drops all open sessions (e.g., on `clearSession` / logout).
    pub fn clear(&mut self) {
        self.sessions.clear();
    }

    /// Marks an open session as `relinked_elsewhere` (read-only). Returns `true`
    /// if a matching session was open.
    pub fn mark_relinked_elsewhere(&mut self, local_id: &str) -> bool {
        if let Some(session) = self.sessions.get_mut(local_id) {
            session.mark_relinked_elsewhere();
            true
        } else {
            false
        }
    }

    /// Refreshes every open session independently against SQLite after a sync
    /// pull/push, merging remote CRDT ops into live `LoroDoc`s, refreshing
    /// sync-owned metadata and live queue state, and dropping sessions whose
    /// DB rows were deleted.
    ///
    /// A failure on one session is collected and returned without interrupting
    /// refreshes of sibling open sessions. Clean sessions (`!unsaved_local_edits`)
    /// are closed only on decode/corruption failures (never on transient storage
    /// errors like `PortError::Busy`); dirty sessions always remain open so
    /// staged user edits are never dropped silently.
    pub fn sync_refresh_all<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
    ) -> Vec<(String, EditingError)> {
        let mut to_close = Vec::new();
        let mut failures = Vec::new();
        self.sessions.for_each_mut(|local_id, session| {
            match session.refresh_from_storage(storage) {
                Ok(true) => {}
                Ok(false) => to_close.push(local_id.to_owned()),
                Err(err) => {
                    if !session.unsaved_local_edits() && is_backfill_document_decode_error(&err) {
                        to_close.push(local_id.to_owned());
                    }
                    failures.push((local_id.to_owned(), err));
                }
            }
        });
        for local_id in to_close {
            self.sessions.remove(&local_id);
        }
        failures
    }

    /// Reconciles open sessions after `deleted_container_ids` were removed:
    /// sessions in unrelated containers stay open untouched; sessions whose
    /// `container_id` was deleted refresh from storage, reload their updated
    /// placement, flush any staged edits, and close ONLY when those steps
    /// succeed (leaving a session open on flush failure or read-only/relinked
    /// refusal so staged edits are never silently dropped).
    pub fn reconcile_deleted_containers<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
        &mut self,
        storage: &mut S,
        rng: &mut R,
        deleted_container_ids: &BTreeSet<String>,
        now_iso: &str,
    ) -> Vec<(String, EditingError)> {
        let affected: Vec<String> = self
            .sessions
            .iter()
            .filter(|(_, s)| {
                s.container_id()
                    .is_some_and(|cid| deleted_container_ids.contains(cid))
            })
            .map(|(lid, _)| lid.clone())
            .collect();
        let mut failures = Vec::new();
        for local_id in affected {
            let mut should_close = true;
            if let Some(session) = self.sessions.get_mut(&local_id) {
                match session.refresh_from_storage(storage) {
                    Ok(false) => {}
                    Err(err) => {
                        failures.push((local_id.clone(), err));
                        should_close = false;
                    }
                    Ok(true) => match get_document_projection(storage, &local_id) {
                        Err(err) => {
                            failures.push((local_id.clone(), EditingError::Repo(err)));
                            should_close = false;
                        }
                        Ok(proj) => {
                            session.container_id = proj.and_then(|p| p.container_id);
                            if session.unsaved_local_edits() {
                                let flush_res = session.check_writable().and_then(|()| {
                                    session
                                        .persist_dirty_delta(storage, rng, false, now_iso)
                                        .map(|_| ())
                                });
                                if let Err(err) = flush_res {
                                    failures.push((local_id.clone(), err));
                                    should_close = false;
                                }
                            }
                        }
                    },
                }
            }
            if should_close {
                self.sessions.remove(&local_id);
            }
        }
        failures
    }

    /// Opens an existing document into memory (refreshing an already-open
    /// session against SQLite if present), or creates and persists a new
    /// document when `options.create_if_missing` is `true`.
    ///
    /// # Errors
    /// Returns [`EditingError`] on missing document (when `create_if_missing`
    /// is `false`), invalid input, CRDT error, or storage failure.
    pub fn open_session<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
        &mut self,
        storage: &mut S,
        rng: &mut R,
        options: &OpenDocumentSessionOptions,
    ) -> Result<DocumentSessionSnapshot, EditingError> {
        if options.local_id.is_empty() {
            return Err(EditingError::InvalidInput(
                "local_id must not be empty".to_owned(),
            ));
        }
        if let Some(existing) = self.sessions.get_mut(&options.local_id) {
            if existing.refresh_from_storage(storage)? {
                return Ok(existing.snapshot(None, ProjectionSliceChanges::default()));
            }
            self.sessions.remove(&options.local_id);
        }

        if let Some(record) = get_document(storage, &options.app_kind, &options.local_id)? {
            let loaded = load_existing_session_parts(storage, options, record)?;
            let session = DocumentSession::from_loaded(options, loaded, false);
            let snap = session.snapshot(None, ProjectionSliceChanges::default());
            self.sessions.insert(options.local_id.clone(), session);
            return Ok(snap);
        }
        if !options.create_if_missing {
            return Err(EditingError::DocumentNotFound(options.local_id.clone()));
        }

        let created = create_and_persist_session(storage, rng, options)?;
        let session =
            DocumentSession::from_loaded(options, created.loaded, options.defer_initial_update);
        let snap = session.snapshot(created.queued_update_id, created.slice_changes);
        self.sessions.insert(options.local_id.clone(), session);
        Ok(snap)
    }

    fn get_writable_refreshed<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        local_id: &str,
    ) -> Result<&mut DocumentSession, EditingError> {
        let exists = {
            let session = self
                .sessions
                .get_mut(local_id)
                .ok_or_else(|| EditingError::SessionNotOpen(local_id.to_owned()))?;
            session.refresh_from_storage(storage)?
        };
        if !exists {
            self.sessions.remove(local_id);
            return Err(EditingError::DocumentNotFound(local_id.to_owned()));
        }
        let session = self
            .sessions
            .get_mut(local_id)
            .ok_or_else(|| EditingError::SessionNotOpen(local_id.to_owned()))?;
        session.check_writable()?;
        Ok(session)
    }

    /// Applies one fine-grained [`DocumentSessionEdit`] to an open session
    /// without reconstructing its [`LoroDoc`] from SQLite.
    ///
    /// # Errors
    /// Returns [`EditingError`] if the session is closed, read-only, relinked
    /// elsewhere, remotely purged, or if the CRDT/storage write fails.
    pub fn apply_edit<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
        &mut self,
        storage: &mut S,
        rng: &mut R,
        local_id: &str,
        edit: &DocumentSessionEdit,
        commit_mode: DocumentSessionCommitMode,
        now_iso: &str,
    ) -> Result<DocumentSessionSnapshot, EditingError> {
        self.apply_edit_request(
            storage,
            rng,
            &ApplySessionEditRequest {
                local_id,
                edit,
                attachment_projections: &[],
                commit_mode,
                now_iso,
            },
        )
    }

    /// Applies one fine-grained [`DocumentSessionEdit`] along with locally
    /// verified [`AttachmentBlobProjectionRecord`]s persisted atomically inside
    /// the same savepoint as the CRDT history update and document projections.
    ///
    /// # Errors
    /// Returns [`EditingError`] if the session is closed, read-only, relinked
    /// elsewhere, remotely purged, or if the CRDT/storage write fails.
    pub fn apply_edit_request<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
        &mut self,
        storage: &mut S,
        rng: &mut R,
        req: &ApplySessionEditRequest<'_>,
    ) -> Result<DocumentSessionSnapshot, EditingError> {
        let session = self.get_writable_refreshed(storage, req.local_id)?;
        let mut removed_slots = Vec::new();
        collect_removed_attachment_slots(req.edit, &mut removed_slots);
        let previously_live_removed: Vec<String> =
            if !removed_slots.is_empty() && session.document_id().is_some() {
                let pending_slot_ids = tearleads_core::canonical::collect_btree_set(
                    list_pending_attachments(storage, req.local_id)
                        .unwrap_or_default()
                        .into_iter()
                        .map(|p| p.slot_id),
                );
                let live_before = tearleads_core::canonical::collect_btree_set(
                    list_document_attachments(&session.doc)
                        .into_iter()
                        .map(|s| s.slot_id),
                );
                removed_slots
                    .iter()
                    .filter(|s| live_before.contains(*s) && !pending_slot_ids.contains(*s))
                    .cloned()
                    .collect()
            } else {
                Vec::new()
            };
        let outcome = apply_edit_to_doc(&mut session.doc, req.edit)?;
        for att in req.attachment_projections {
            session
                .pending_attachment_projections
                .insert(att.slot_id.clone(), att.clone());
        }
        for slot_id in &removed_slots {
            session.pending_attachment_projections.remove(slot_id);
        }
        if outcome.mutated {
            session.lifecycle = transition_session_lifecycle(
                session.lifecycle,
                DocumentSessionStateEvent::LocalEditStaged,
            );
        }
        if outcome.settle_deferred {
            session.lifecycle = transition_session_lifecycle(
                session.lifecycle,
                DocumentSessionStateEvent::LiftDeferredBirth,
            );
        }

        let (queued_update_id, slice_changes) = match req.commit_mode {
            DocumentSessionCommitMode::StageOnly => (None, ProjectionSliceChanges::default()),
            DocumentSessionCommitMode::DeferRemoteSync => {
                session.persist_dirty_delta(storage, rng, true, req.now_iso)?
            }
            DocumentSessionCommitMode::Immediate => {
                session.persist_dirty_delta(storage, rng, false, req.now_iso)?
            }
        };
        if !previously_live_removed.is_empty()
            && !matches!(req.commit_mode, DocumentSessionCommitMode::StageOnly)
            && let Some(doc_id) = session.document_id().filter(|id| !id.is_empty())
        {
            let _ = record_attachment_slots(
                storage,
                session.app_kind(),
                req.local_id,
                doc_id,
                &previously_live_removed,
                req.now_iso,
            )?;
        }

        Ok(session.snapshot(queued_update_id, slice_changes))
    }

    /// Flushes any coalesced in-memory edits (`StageOnly`) on `local_id` into
    /// SQLite history + projections atomically in one savepoint.
    ///
    /// # Errors
    /// Returns [`EditingError`] if the session is not open, read-only, or SQLite fails.
    pub fn flush_session<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
        &mut self,
        storage: &mut S,
        rng: &mut R,
        local_id: &str,
        now_iso: &str,
    ) -> Result<DocumentSessionSnapshot, EditingError> {
        let session = self.get_writable_refreshed(storage, local_id)?;
        let (queued_update_id, slice_changes) =
            session.persist_dirty_delta(storage, rng, false, now_iso)?;
        Ok(session.snapshot(queued_update_id, slice_changes))
    }

    /// Lifts an active `defer_initial_update` hold on `local_id` and enqueues
    /// any deferred birth/edit tail so the document can sync cleanly.
    ///
    /// # Errors
    /// Returns [`EditingError`] if the session is closed, read-only, or SQLite fails.
    pub fn settle_deferred_initial_update<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
        &mut self,
        storage: &mut S,
        rng: &mut R,
        local_id: &str,
        now_iso: &str,
    ) -> Result<DocumentSessionSnapshot, EditingError> {
        let session = self.get_writable_refreshed(storage, local_id)?;
        if !session.lifecycle.is_deferred_birth() {
            return Ok(session.snapshot(None, ProjectionSliceChanges::default()));
        }
        session.lifecycle = transition_session_lifecycle(
            session.lifecycle,
            DocumentSessionStateEvent::LiftDeferredBirth,
        );
        let (queued_update_id, slice_changes) =
            session.persist_dirty_delta(storage, rng, false, now_iso)?;
        Ok(session.snapshot(queued_update_id, slice_changes))
    }
}
