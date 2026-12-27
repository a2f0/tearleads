//! Registry and lifecycle coordinator for open interactive CRDT document
//! sessions keyed by `local_id` ([`DocumentSessionManager`]).

use tearleads_client::ports::{RngPort, StoragePort};
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, list_pending_attachments,
};
use tearleads_client::repos::document_runtime::record_attachment_slots;
use tearleads_client::repos::documents::get_document;
use tearleads_core::canonical::StringMap;

use crate::crdt::document_shape::list_document_attachments;
use crate::crdt::{encode_version_vector, version_vectors_equal};

use crate::materializer::ProjectionSliceChanges;

use super::backfill::is_backfill_document_decode_error;
use super::error::EditingError;
use super::session::DocumentSession;
use super::session_ops::apply_edit_to_doc;
use super::session_ops_validate::collect_removed_attachment_slots;
use super::session_persist::{create_and_persist_session, load_existing_session_parts};
use super::session_refresh::DeltaPersistResult;
use super::session_state::{DocumentSessionStateEvent, transition_session_lifecycle};
use super::session_types::{
    DocumentSessionCommitMode, DocumentSessionEdit, DocumentSessionSnapshot,
    OpenDocumentSessionOptions, SessionEditOutcome,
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
    /// Version vector of the snapshot that the edit was made for. An edit that
    /// replaces a whole value needs it, or it removes what arrived meanwhile.
    pub base_version: Option<&'a str>,
    /// ISO-8601 timestamp for persisted history/projection metadata.
    pub now_iso: &'a str,
    /// Optional host timestamp (ms) used to schedule idle FTS5 search flushing.
    pub now_ms: Option<u64>,
}

/// Persisted delta staged inside a remote-purge savepoint awaiting commit
/// confirmation before updating in-memory session lifecycle state.
pub(crate) struct StagedPurgeSessionPersist {
    local_id: String,
    result: DeltaPersistResult,
}

/// Manages open in-memory [`DocumentSession`] instances keyed by `local_id`,
/// keeping live `LoroDoc`s hot across rapid interactive edits.
#[derive(Debug, Default)]
pub struct DocumentSessionManager {
    pub(super) sessions: StringMap<DocumentSession>,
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

    /// Records that `local_id` has unflushed attachment edits so the matching
    /// flush can clear attachment lane backoff.
    pub fn mark_staged_attachment_edits(&mut self, local_id: &str) {
        if let Some(session) = self.sessions.get_mut(local_id) {
            session.staged_attachment_edits = true;
        }
    }

    /// Consumes and returns whether `local_id` had staged attachment edits.
    pub fn take_staged_attachment_edits(&mut self, local_id: &str) -> bool {
        self.sessions
            .get_mut(local_id)
            .is_some_and(|session| std::mem::take(&mut session.staged_attachment_edits))
    }

    /// Whether an open document has an edit that attaches the local file `storage_key`
    /// and is not saved yet. No row names the file until then.
    #[must_use]
    pub fn holds_unsaved_file(&self, storage_key: &str) -> bool {
        self.sessions.values().any(|session| {
            session
                .pending_attachment_projections
                .values()
                .any(|row| row.storage_key == storage_key)
        })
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

    /// Stages any unsaved in-memory edits on an open session matching
    /// `(app_kind, local_id)` into `tx` so a verified remote purge detaches the
    /// edits into Recovery instead of wiping them.
    pub(crate) fn stage_dirty_for_purge_in_tx<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
        &mut self,
        tx: &mut S,
        rng: &mut R,
        app_kind: &str,
        local_id: &str,
        now_iso: &str,
    ) -> Result<Option<StagedPurgeSessionPersist>, EditingError> {
        let Some(session) = self.sessions.get_mut(local_id) else {
            return Ok(None);
        };
        if session.app_kind() != app_kind || !session.unsaved_local_edits() {
            return Ok(None);
        }
        Ok(session
            .stage_dirty_for_purge_in_tx(tx, rng, now_iso)?
            .map(|result| StagedPurgeSessionPersist {
                local_id: local_id.to_owned(),
                result,
            }))
    }

    /// Commits staged in-memory lifecycle updates after the remote-purge
    /// savepoint commits, and refreshes the session against its Recovery row.
    pub(crate) fn commit_staged_purge_persist<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        staged: StagedPurgeSessionPersist,
    ) {
        if let Some(session) = self.sessions.get_mut(&staged.local_id) {
            session.finish_staged_purge_persist(storage, staged.result);
        }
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
                base_version: None,
                now_iso,
                now_ms: None,
            },
        )
        .map(SessionEditOutcome::into_snapshot)
    }

    /// Applies one fine-grained [`DocumentSessionEdit`] along with locally
    /// verified [`AttachmentBlobProjectionRecord`]s persisted atomically inside
    /// the same savepoint as the CRDT history update and document projections.
    ///
    /// Edits nothing if the document is no longer at `base_version`.
    ///
    /// # Errors
    /// Returns [`EditingError`] if the session is closed, read-only, relinked
    /// elsewhere, remotely purged, or if the CRDT/storage write fails.
    pub fn apply_edit_request<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
        &mut self,
        storage: &mut S,
        rng: &mut R,
        req: &ApplySessionEditRequest<'_>,
    ) -> Result<SessionEditOutcome, EditingError> {
        let session = self.get_writable_refreshed(storage, req.local_id)?;
        if let Some(base) = req.base_version
            && !version_vectors_equal(Some(base), Some(&encode_version_vector(&session.doc)))?
        {
            let now = session.snapshot(None, ProjectionSliceChanges::default());
            return Ok(SessionEditOutcome::Overtaken(now));
        }
        let mut removed_slots = Vec::new();
        collect_removed_attachment_slots(req.edit, &mut removed_slots);
        let previously_live_removed: Vec<String> =
            if !removed_slots.is_empty() && session.document_id().is_some() {
                let pending_slot_ids = tearleads_core::canonical::StringSet::from_iter(
                    list_pending_attachments(storage, req.local_id)
                        .unwrap_or_default()
                        .into_iter()
                        .map(|p| p.slot_id),
                );
                let live_before = tearleads_core::canonical::StringSet::from_iter(
                    list_document_attachments(&session.doc)
                        .into_iter()
                        .map(|s| s.slot_id),
                );
                removed_slots
                    .iter()
                    .filter(|s| live_before.contains(s) && !pending_slot_ids.contains(s))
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
                session.persist_dirty_delta(storage, rng, true, req.now_iso, req.now_ms)?
            }
            DocumentSessionCommitMode::Immediate => {
                session.persist_dirty_delta(storage, rng, false, req.now_iso, req.now_ms)?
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

        let edited = session.snapshot(queued_update_id, slice_changes);
        Ok(SessionEditOutcome::Applied(edited))
    }

    fn persist_session_delta_at<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
        &mut self,
        storage: &mut S,
        rng: &mut R,
        local_id: &str,
        now_iso: &str,
        at_ms: Option<u64>,
        lift_deferred_birth: bool,
    ) -> Result<DocumentSessionSnapshot, EditingError> {
        let session = self.get_writable_refreshed(storage, local_id)?;
        if lift_deferred_birth {
            if !session.lifecycle.is_deferred_birth() {
                return Ok(session.snapshot(None, ProjectionSliceChanges::default()));
            }
            session.lifecycle = transition_session_lifecycle(
                session.lifecycle,
                DocumentSessionStateEvent::LiftDeferredBirth,
            );
        }
        let (queued_update_id, slice_changes) =
            session.persist_dirty_delta(storage, rng, false, now_iso, at_ms)?;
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
        self.persist_session_delta_at(storage, rng, local_id, now_iso, None, false)
    }

    /// Like [`Self::flush_session`], recording `at_ms` for idle FTS5 flush scheduling.
    ///
    /// # Errors
    /// Returns [`EditingError`] if the session is not open, read-only, or SQLite fails.
    pub fn flush_session_at<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
        &mut self,
        storage: &mut S,
        rng: &mut R,
        local_id: &str,
        now_iso: &str,
        at_ms: Option<u64>,
    ) -> Result<DocumentSessionSnapshot, EditingError> {
        self.persist_session_delta_at(storage, rng, local_id, now_iso, at_ms, false)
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
        self.persist_session_delta_at(storage, rng, local_id, now_iso, None, true)
    }

    /// Like [`Self::settle_deferred_initial_update`], recording `at_ms` for
    /// idle FTS5 flush scheduling.
    ///
    /// # Errors
    /// Returns [`EditingError`] if the session is closed, read-only, or SQLite fails.
    pub fn settle_deferred_initial_update_at<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
        &mut self,
        storage: &mut S,
        rng: &mut R,
        local_id: &str,
        now_iso: &str,
        at_ms: Option<u64>,
    ) -> Result<DocumentSessionSnapshot, EditingError> {
        self.persist_session_delta_at(storage, rng, local_id, now_iso, at_ms, true)
    }
}
