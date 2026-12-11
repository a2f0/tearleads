//! Stateful in-memory interactive CRDT document sessions keyed by `local_id`
//! (`DocumentSessionManager`), avoiding full SQLite reconstruction on every
//! keystroke while preserving atomic SQLite history + projection commits,
//! queued-write coalescing, `defer_initial_update` hold/settlement, and
//! `relinked_elsewhere` read-only guards.

use std::collections::BTreeMap;

use loro::{LoroDoc, PeerID};
use tearleads_client::ports::{RngPort, StoragePort};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, get_document, get_document_projection,
};
use tearleads_client::repos::history::list_queued_history_updates;

use crate::crdt::document_shape::{list_document_attachments, list_document_rows, read_seed_tag};
use crate::crdt::{encode_version_vector, satisfies_version_vector};
use crate::materializer::ProjectionSliceChanges;
use crate::projectors::project_loro_document_with_rows;
use crate::sync::tail_settlement::reconstruct_document_from_storage;

use super::error::EditingError;
use super::session_ops::apply_edit_to_doc;
use super::session_persist::{
    DeltaPersistInput, create_and_persist_session, persist_session_delta,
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
        let attachments = list_document_attachments(&self.doc);
        let icon = read_stored_document_icon(&self.doc);
        let seed_tag = read_seed_tag(&self.doc);
        let version_vector = encode_version_vector(&self.doc);

        DocumentSessionSnapshot {
            local_id: self.local_id.clone(),
            document_id: self.record.document_id.clone(),
            container_id: self.container_id.clone(),
            document_kind: projected.document_kind,
            title: projected.title,
            icon,
            seed_tag,
            text: projected.text,
            structured_fields: projected.structured_fields,
            rows,
            attachments,
            field_validation_issues: projected.field_validation_issues,
            effective_access_level: normalize_effective_access_level(
                &self.record.effective_access_level,
            )
            .to_owned(),
            write_access: self.write_access(),
            defer_initial_update: self.initial_update_hold == InitialUpdateHold::Deferred,
            has_pending_local_writes: self.has_pending_local_writes(),
            unsaved_local_edits: self.unsaved_local_edits,
            version_vector,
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
                record: &self.record,
                container_id: self.container_id.as_deref(),
                organization_id: self.organization_id.as_deref(),
                pending_base_version: &self.pending_base_version,
                last_durable_version: &self.last_durable_version,
                unsaved_local_edits: self.unsaved_local_edits,
                effective_defer,
                now_iso,
            },
        )?;
        if let Some(updated_record) = result.updated_record {
            self.record = updated_record;
            self.last_durable_version.clone_from(&result.current_vv);
            if !effective_defer {
                self.pending_base_version = result.current_vv;
                if result.queued_update_id.is_some() {
                    self.has_queued_updates = true;
                }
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

    /// Opens an existing document into memory (reusing an already-open session
    /// if present), or creates and persists a new document when
    /// `options.create_if_missing` is `true`.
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
        if let Some(existing) = self.sessions.get(&options.local_id) {
            return Ok(existing.snapshot(None, ProjectionSliceChanges::default()));
        }

        if let Some(record) = get_document(storage, &options.app_kind, &options.local_id)? {
            return self.open_existing_session(storage, options, record);
        }
        if !options.create_if_missing {
            return Err(EditingError::DocumentNotFound(options.local_id.clone()));
        }

        let created = create_and_persist_session(storage, rng, options)?;
        let has_queued = created.queued_update_id.is_some();
        let session = DocumentSession {
            app_kind: options.app_kind.clone(),
            local_id: options.local_id.clone(),
            peer_id: options.peer_id,
            doc: created.doc,
            record: created.record,
            container_id: created.container_id,
            organization_id: options.organization_id.clone(),
            initial_update_hold: if options.defer_initial_update {
                InitialUpdateHold::Deferred
            } else {
                InitialUpdateHold::Ready
            },
            relinked_elsewhere: false,
            pending_base_version: created.pending_base_version,
            last_durable_version: created.last_durable_version,
            unsaved_local_edits: false,
            has_queued_updates: has_queued,
        };
        let snap = session.snapshot(created.queued_update_id, created.slice_changes);
        self.sessions.insert(options.local_id.clone(), session);
        Ok(snap)
    }

    fn open_existing_session<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        options: &OpenDocumentSessionOptions,
        record: DocumentRecord,
    ) -> Result<DocumentSessionSnapshot, EditingError> {
        let reconstructed = reconstruct_document_from_storage(
            storage,
            &options.app_kind,
            &options.local_id,
            options.peer_id,
        )?;
        let current_vv = encode_version_vector(&reconstructed.doc);
        let pending_base_version = record
            .pending_base_version
            .clone()
            .unwrap_or_else(|| current_vv.clone());
        let queued = list_queued_history_updates(storage, &options.app_kind, &options.local_id)?;
        let projection = get_document_projection(storage, &options.local_id)?;
        let container_id = options
            .container_id
            .clone()
            .or_else(|| projection.as_ref().and_then(|p| p.container_id.clone()));
        let organization_id = options
            .organization_id
            .clone()
            .or_else(|| projection.as_ref().and_then(|p| p.organization_id.clone()));

        let session = DocumentSession {
            app_kind: options.app_kind.clone(),
            local_id: options.local_id.clone(),
            peer_id: options.peer_id,
            doc: reconstructed.doc,
            record,
            container_id,
            organization_id,
            initial_update_hold: InitialUpdateHold::Ready,
            relinked_elsewhere: false,
            pending_base_version,
            last_durable_version: current_vv,
            unsaved_local_edits: false,
            has_queued_updates: !queued.is_empty(),
        };
        let snap = session.snapshot(None, ProjectionSliceChanges::default());
        self.sessions.insert(options.local_id.clone(), session);
        Ok(snap)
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
        let session = self
            .sessions
            .get_mut(local_id)
            .ok_or_else(|| EditingError::SessionNotOpen(local_id.to_owned()))?;
        session.check_writable()?;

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
        let session = self
            .sessions
            .get_mut(local_id)
            .ok_or_else(|| EditingError::SessionNotOpen(local_id.to_owned()))?;
        session.check_writable()?;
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
        let session = self
            .sessions
            .get_mut(local_id)
            .ok_or_else(|| EditingError::SessionNotOpen(local_id.to_owned()))?;
        session.check_writable()?;
        if session.initial_update_hold != InitialUpdateHold::Deferred {
            return Ok(session.snapshot(None, ProjectionSliceChanges::default()));
        }
        session.initial_update_hold = InitialUpdateHold::Ready;
        let (queued_update_id, slice_changes) =
            session.persist_dirty_delta(storage, rng, false, now_iso)?;
        Ok(session.snapshot(queued_update_id, slice_changes))
    }
}
