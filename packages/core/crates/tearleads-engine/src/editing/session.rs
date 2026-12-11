//! Stateful in-memory interactive CRDT document sessions keyed by `local_id`
//! (`DocumentSessionManager`), avoiding full SQLite reconstruction on every
//! keystroke while preserving atomic SQLite history + projection commits,
//! queued-write coalescing, `defer_initial_update` hold/settlement, and
//! `relinked_elsewhere` read-only guards.

use std::collections::BTreeMap;

use loro::{LoroDoc, PeerID};
use tearleads_client::ports::{RngPort, StoragePort};
use tearleads_client::repos::documents::{DocumentRecord, DocumentSyncFailure, get_document};

use crate::crdt::document_shape::{list_document_attachments, list_document_rows, read_seed_tag};
use crate::crdt::{encode_version_vector, satisfies_version_vector};
use crate::materializer::ProjectionSliceChanges;
use crate::projectors::project_loro_document_with_rows;

use super::error::EditingError;
use super::session_ops::apply_edit_to_doc;
use super::session_persist::{
    DeltaPersistInput, create_and_persist_session, load_existing_session_parts,
    persist_session_delta, refresh_session_from_storage,
};
use super::session_types::{
    DocumentSessionCommitMode, DocumentSessionEdit, DocumentSessionSnapshot,
    DocumentSessionWriteAccess, OpenDocumentSessionOptions, can_write_effective_access_level,
    normalize_effective_access_level, read_stored_document_icon,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InitialUpdateHold {
    Ready,
    Deferred,
}

/// One live in-memory interactive CRDT document editing session.
pub struct DocumentSession {
    app_kind: String,
    local_id: String,
    peer_id: PeerID,
    doc: LoroDoc,
    record: DocumentRecord,
    container_id: Option<String>,
    organization_id: Option<String>,
    initial_update_hold: InitialUpdateHold,
    relinked_elsewhere: bool,
    pending_base_version: String,
    last_durable_version: String,
    unsaved_local_edits: bool,
    has_queued_updates: bool,
}

impl std::fmt::Debug for DocumentSession {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DocumentSession")
            .field("app_kind", &self.app_kind)
            .field("local_id", &self.local_id)
            .field("peer_id", &self.peer_id)
            .field("document_id", &self.record.document_id)
            .field("initial_update_hold", &self.initial_update_hold)
            .field("relinked_elsewhere", &self.relinked_elsewhere)
            .field("unsaved_local_edits", &self.unsaved_local_edits)
            .finish_non_exhaustive()
    }
}

impl DocumentSession {
    /// Returns the explicit write-authorization state for this session.
    #[must_use]
    pub fn write_access(&self) -> DocumentSessionWriteAccess {
        if self.relinked_elsewhere {
            DocumentSessionWriteAccess::RelinkedElsewhere
        } else if matches!(
            self.record.sync_failure,
            DocumentSyncFailure::RemotelyPurged { .. }
        ) {
            DocumentSessionWriteAccess::RemotelyPurged
        } else if can_write_effective_access_level(&self.record.effective_access_level) {
            DocumentSessionWriteAccess::Writable
        } else {
            DocumentSessionWriteAccess::ReadOnly
        }
    }

    /// Returns `true` when this session currently authorizes writes.
    #[must_use]
    pub fn can_write(&self) -> bool {
        self.write_access().can_write()
    }

    /// Returns `true` when unsaved in-memory edits, an unsettled deferred tail,
    /// or durable queued updates exist for this document.
    #[must_use]
    pub fn has_pending_local_writes(&self) -> bool {
        if self.unsaved_local_edits || self.has_queued_updates {
            return true;
        }
        let current_vv = encode_version_vector(&self.doc);
        !satisfies_version_vector(Some(&self.pending_base_version), &current_vv).unwrap_or(false)
    }

    /// Borrows the underlying live [`LoroDoc`] for read inspection.
    #[must_use]
    pub const fn doc(&self) -> &LoroDoc {
        &self.doc
    }

    /// Returns `true` when in-memory edits have not yet been flushed to SQLite.
    #[must_use]
    pub const fn unsaved_local_edits(&self) -> bool {
        self.unsaved_local_edits
    }

    /// Returns `true` when creation's initial update is currently deferred.
    #[must_use]
    pub fn defer_initial_update(&self) -> bool {
        self.initial_update_hold == InitialUpdateHold::Deferred
    }

    /// Transitions this live session into the read-only `relinked_elsewhere`
    /// state after another local record took over its server document ID.
    pub fn mark_relinked_elsewhere(&mut self) {
        self.relinked_elsewhere = true;
    }

    /// Projects a complete [`DocumentSessionSnapshot`] from the live in-memory
    /// `LoroDoc` without touching SQLite.
    #[must_use]
    pub fn snapshot(
        &self,
        queued_update_id: Option<String>,
        slice_changes: ProjectionSliceChanges,
    ) -> DocumentSessionSnapshot {
        let rows = list_document_rows(&self.doc);
        let projected = project_loro_document_with_rows(&self.doc, &rows);
        DocumentSessionSnapshot {
            local_id: self.local_id.clone(),
            document_id: self.record.document_id.clone(),
            container_id: self.container_id.clone(),
            document_kind: projected.document_kind,
            title: projected.title,
            icon: read_stored_document_icon(&self.doc),
            seed_tag: read_seed_tag(&self.doc),
            text: projected.text,
            structured_fields: projected.structured_fields,
            rows,
            attachments: list_document_attachments(&self.doc),
            field_validation_issues: projected.field_validation_issues,
            effective_access_level: normalize_effective_access_level(
                &self.record.effective_access_level,
            )
            .to_owned(),
            write_access: self.write_access(),
            defer_initial_update: self.initial_update_hold == InitialUpdateHold::Deferred,
            has_pending_local_writes: self.has_pending_local_writes(),
            unsaved_local_edits: self.unsaved_local_edits,
            version_vector: encode_version_vector(&self.doc),
            pending_base_version: self.pending_base_version.clone(),
            queued_update_id,
            slice_changes,
        }
    }

    fn check_writable(&self) -> Result<(), EditingError> {
        match self.write_access() {
            DocumentSessionWriteAccess::Writable => Ok(()),
            DocumentSessionWriteAccess::RelinkedElsewhere => {
                Err(EditingError::RelinkedElsewhere(self.local_id.clone()))
            }
            DocumentSessionWriteAccess::RemotelyPurged => {
                Err(EditingError::RemotelyPurged(self.local_id.clone()))
            }
            DocumentSessionWriteAccess::ReadOnly => {
                Err(EditingError::ReadOnlyAccess(self.local_id.clone()))
            }
        }
    }

    fn refresh_from_storage<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
    ) -> Result<bool, EditingError> {
        let Some(refreshed) = refresh_session_from_storage(
            storage,
            &self.doc,
            &self.app_kind,
            &self.local_id,
            &self.last_durable_version,
            &self.pending_base_version,
            self.initial_update_hold == InitialUpdateHold::Deferred,
        )?
        else {
            return Ok(false);
        };
        self.record = refreshed.record;
        self.pending_base_version = refreshed.pending_base_version;
        self.last_durable_version = refreshed.last_durable_version;
        self.has_queued_updates = refreshed.has_queued_updates;
        Ok(true)
    }

    fn persist_dirty_delta<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
        &mut self,
        storage: &mut S,
        rng: &mut R,
        defer_remote_sync: bool,
        now_iso: &str,
    ) -> Result<(Option<String>, ProjectionSliceChanges), EditingError> {
        let effective_defer =
            defer_remote_sync || self.initial_update_hold == InitialUpdateHold::Deferred;
        let result = persist_session_delta(
            storage,
            rng,
            &DeltaPersistInput {
                doc: &self.doc,
                app_kind: &self.app_kind,
                local_id: &self.local_id,
                container_id: self.container_id.as_deref(),
                organization_id: self.organization_id.as_deref(),
                pending_base_version: &self.pending_base_version,
                last_durable_version: &self.last_durable_version,
                unsaved_local_edits: self.unsaved_local_edits,
                effective_defer,
                now_iso,
            },
        )?;
        self.has_queued_updates = result.has_queued_updates;
        if let Some(updated_record) = result.updated_record {
            self.record = updated_record;
            self.last_durable_version.clone_from(&result.current_vv);
            if !effective_defer {
                self.pending_base_version = result.current_vv;
            }
            self.unsaved_local_edits = false;
        }
        Ok((result.queued_update_id, result.slice_changes))
    }
}

/// Manages open in-memory [`DocumentSession`] instances keyed by `local_id`,
/// keeping live `LoroDoc`s hot across rapid interactive edits.
#[derive(Debug, Default)]
pub struct DocumentSessionManager {
    sessions: BTreeMap<String, DocumentSession>,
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

    /// Refreshes all open sessions against SQLite after a sync pull/push,
    /// merging remote CRDT ops into live `LoroDoc`s, refreshing sync-owned
    /// metadata and live queue state, and dropping sessions whose DB rows were
    /// deleted.
    ///
    /// # Errors
    /// Returns [`EditingError`] on SQLite or CRDT import failure.
    pub fn sync_refresh_all<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
    ) -> Result<(), EditingError> {
        let mut deleted = Vec::new();
        for (local_id, session) in &mut self.sessions {
            if !session.refresh_from_storage(storage)? {
                deleted.push(local_id.clone());
            }
        }
        for local_id in deleted {
            self.sessions.remove(&local_id);
        }
        Ok(())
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
            let session = Self::build_session(options, loaded, false);
            let snap = session.snapshot(None, ProjectionSliceChanges::default());
            self.sessions.insert(options.local_id.clone(), session);
            return Ok(snap);
        }
        if !options.create_if_missing {
            return Err(EditingError::DocumentNotFound(options.local_id.clone()));
        }

        let created = create_and_persist_session(storage, rng, options)?;
        let session = Self::build_session(options, created.loaded, options.defer_initial_update);
        let snap = session.snapshot(created.queued_update_id, created.slice_changes);
        self.sessions.insert(options.local_id.clone(), session);
        Ok(snap)
    }

    fn build_session(
        options: &OpenDocumentSessionOptions,
        loaded: super::session_persist::LoadedSessionParts,
        defer_initial_update: bool,
    ) -> DocumentSession {
        DocumentSession {
            app_kind: options.app_kind.clone(),
            local_id: options.local_id.clone(),
            peer_id: options.peer_id,
            doc: loaded.doc,
            record: loaded.record,
            container_id: loaded.container_id,
            organization_id: loaded.organization_id,
            initial_update_hold: if defer_initial_update {
                InitialUpdateHold::Deferred
            } else {
                InitialUpdateHold::Ready
            },
            relinked_elsewhere: false,
            pending_base_version: loaded.pending_base_version,
            last_durable_version: loaded.last_durable_version,
            unsaved_local_edits: false,
            has_queued_updates: loaded.has_queued_updates,
        }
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
        let session = self.get_writable_refreshed(storage, local_id)?;
        let outcome = apply_edit_to_doc(&session.doc, edit)?;
        if outcome.mutated {
            session.unsaved_local_edits = true;
        }
        if outcome.settle_deferred && session.initial_update_hold == InitialUpdateHold::Deferred {
            session.initial_update_hold = InitialUpdateHold::Ready;
        }

        let (queued_update_id, slice_changes) = match commit_mode {
            DocumentSessionCommitMode::StageOnly => (None, ProjectionSliceChanges::default()),
            DocumentSessionCommitMode::DeferRemoteSync => {
                session.persist_dirty_delta(storage, rng, true, now_iso)?
            }
            DocumentSessionCommitMode::Immediate => {
                session.persist_dirty_delta(storage, rng, false, now_iso)?
            }
        };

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
        if session.initial_update_hold != InitialUpdateHold::Deferred {
            return Ok(session.snapshot(None, ProjectionSliceChanges::default()));
        }
        session.initial_update_hold = InitialUpdateHold::Ready;
        let (queued_update_id, slice_changes) =
            session.persist_dirty_delta(storage, rng, false, now_iso)?;
        Ok(session.snapshot(queued_update_id, slice_changes))
    }
}
