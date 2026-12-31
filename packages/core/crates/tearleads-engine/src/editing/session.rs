//! One live in-memory interactive CRDT document editing session
//! ([`DocumentSession`]) backed by an explicit [`DocumentSessionLifecycle`]
//! state machine, avoiding full SQLite reconstruction on every keystroke.

use loro::{LoroDoc, PeerID};
use tearleads_client::ports::{RngPort, StoragePort};
use tearleads_client::repos::attachments::AttachmentBlobProjectionRecord;
use tearleads_client::repos::documents::{DocumentRecord, DocumentSyncFailure, get_document};
use tearleads_core::canonical::StringMap;

use crate::crdt::document_shape::{list_document_attachments, list_document_rows, read_seed_tag};
use crate::crdt::{encode_version_vector, satisfies_version_vector};
use crate::materializer::{
    ProjectionSliceChanges, SearchIndexMode, sync_document_search_index_from_doc,
};
use crate::projectors::project_loro_document_with_rows;
use crate::sync::tail_settlement::reconstruct_document_from_storage;

use super::error::EditingError;
use super::session_persist::LoadedSessionParts;
use super::session_refresh::{
    DeltaPersistInput, DeltaPersistResult, SessionRefreshState, persist_session_delta,
    refresh_session_from_storage,
};
use super::session_state::{
    DocumentSessionLifecycle, DocumentSessionStateEvent, SessionSearchIndexEvent,
    SessionSearchIndexState, transition_session_lifecycle, transition_session_search_index,
};
use super::session_types::{
    DOCUMENTS_APP_KIND, DocumentSessionSnapshot, DocumentSessionWriteAccess,
    OpenDocumentSessionOptions, can_write_effective_access_level, normalize_effective_access_level,
    read_stored_document_icon,
};

pub use super::session_manager::DocumentSessionManager;

/// One live in-memory interactive CRDT document editing session.
pub struct DocumentSession {
    app_kind: String,
    local_id: String,
    peer_id: PeerID,
    peer_claim_signer: Option<crate::sync::peer_claim::PeerClaimSigner>,
    pub(super) doc: LoroDoc,
    record: DocumentRecord,
    pub(super) container_id: Option<String>,
    organization_id: Option<String>,
    pub(super) lifecycle: DocumentSessionLifecycle,
    pub(super) search_index: SessionSearchIndexState,
    pending_base_version: String,
    last_durable_version: String,
    pub(super) pending_attachment_projections: StringMap<AttachmentBlobProjectionRecord>,
    pub(super) staged_attachment_edits: bool,
}

impl std::fmt::Debug for DocumentSession {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DocumentSession")
            .field("app_kind", &self.app_kind)
            .field("local_id", &self.local_id)
            .field("peer_id", &self.peer_id)
            .field("document_id", &self.record.document_id)
            .field("container_id", &self.container_id)
            .field("lifecycle", &self.lifecycle)
            .field("search_index", &self.search_index)
            .finish_non_exhaustive()
    }
}

impl DocumentSession {
    pub(super) fn from_loaded(
        options: &OpenDocumentSessionOptions,
        loaded: LoadedSessionParts,
        explicit_defer_initial_update: bool,
    ) -> Self {
        let current_vv = encode_version_vector(&loaded.doc);
        let lifecycle = DocumentSessionLifecycle::derive_initial(
            &loaded.record,
            &loaded.pending_base_version,
            &current_vv,
            loaded.has_queued_updates,
            explicit_defer_initial_update,
        );
        Self {
            app_kind: options.app_kind.clone(),
            local_id: options.local_id.clone(),
            peer_id: options.peer_id,
            peer_claim_signer: options.peer_claim_signer.clone(),
            doc: loaded.doc,
            record: loaded.record,
            container_id: loaded.container_id,
            organization_id: loaded.organization_id,
            lifecycle,
            pending_base_version: loaded.pending_base_version,
            last_durable_version: loaded.last_durable_version,
            pending_attachment_projections: StringMap::new(),
            staged_attachment_edits: false,
            search_index: SessionSearchIndexState::Fresh,
        }
    }

    /// Returns the explicit deferred-search-index state for this session.
    #[must_use]
    pub const fn search_index_state(&self) -> SessionSearchIndexState {
        self.search_index
    }

    /// Returns the explicit lifecycle state for this session.
    #[must_use]
    pub const fn lifecycle(&self) -> DocumentSessionLifecycle {
        self.lifecycle
    }

    /// Returns the primary container ID associated with this session, if any.
    #[must_use]
    pub fn container_id(&self) -> Option<&str> {
        self.container_id.as_deref()
    }

    pub(super) fn app_kind(&self) -> &str {
        &self.app_kind
    }

    pub(super) fn document_id(&self) -> Option<&str> {
        self.record.document_id.as_deref()
    }

    /// Returns the explicit write-authorization state for this session.
    #[must_use]
    pub fn write_access(&self) -> DocumentSessionWriteAccess {
        if self.lifecycle.is_relinked_elsewhere() {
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
        if self.lifecycle.unsaved_local_edits() || self.lifecycle.has_queued_updates() {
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
        self.lifecycle.unsaved_local_edits()
    }

    /// Returns `(unsaved_local_edits, pending_base_version, current_version_vector)`
    /// without running document projectors, for detecting whether an edit/flush
    /// mutated durable state.
    #[must_use]
    pub fn persistence_fingerprint(&self) -> (bool, String, String) {
        (
            self.lifecycle.unsaved_local_edits(),
            self.pending_base_version.clone(),
            encode_version_vector(&self.doc),
        )
    }

    /// Returns `true` when creation's initial update is currently deferred.
    #[must_use]
    pub const fn defer_initial_update(&self) -> bool {
        self.lifecycle.is_deferred_birth()
    }

    /// Transitions this live session into the read-only `relinked_elsewhere`
    /// state after another local record took over its server document ID.
    pub fn mark_relinked_elsewhere(&mut self) {
        self.lifecycle = transition_session_lifecycle(
            self.lifecycle,
            DocumentSessionStateEvent::MarkRelinkedElsewhere,
        );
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
            defer_initial_update: self.lifecycle.is_deferred_birth(),
            has_pending_local_writes: self.has_pending_local_writes(),
            unsaved_local_edits: self.lifecycle.unsaved_local_edits(),
            version_vector: encode_version_vector(&self.doc),
            pending_base_version: self.pending_base_version.clone(),
            queued_update_id,
            slice_changes,
        }
    }

    pub(super) fn check_writable(&self) -> Result<(), EditingError> {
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

    pub(super) fn refresh_from_storage<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
    ) -> Result<bool, EditingError> {
        let Some(refreshed) = refresh_session_from_storage(
            storage,
            &self.doc,
            &SessionRefreshState {
                peer_id: self.peer_id,
                prev_peer_salt: self.record.peer_salt.as_deref(),
                app_kind: &self.app_kind,
                local_id: &self.local_id,
                last_durable_version: &self.last_durable_version,
                pending_base_version: &self.pending_base_version,
                defer_initial_update: self.lifecycle.is_deferred_birth(),
                unsaved_local_edits: self.lifecycle.unsaved_local_edits(),
            },
        )?
        else {
            return Ok(false);
        };
        if let Some(next_doc) = refreshed.replaced_doc {
            self.doc = next_doc;
        }
        if let Some(next_peer) = refreshed.updated_peer_id {
            self.peer_id = next_peer;
        }
        self.record = refreshed.record;
        self.container_id = refreshed.container_id;
        self.organization_id = refreshed.organization_id;
        self.pending_base_version = refreshed.pending_base_version;
        self.last_durable_version = refreshed.last_durable_version;
        self.lifecycle = transition_session_lifecycle(
            self.lifecycle,
            DocumentSessionStateEvent::StorageRefreshed {
                has_queued_updates: refreshed.has_queued_updates,
                birth_settled: refreshed.birth_settled,
            },
        );
        // Keep `self.search_index` as `Deferred` across refreshes: peer-refusal
        // recovery (`commit_peer_recovery_cas`) advances `peer_salt` and
        // `snapshot_end_version` without materializing FTS5, and flushing an
        // already-current FTS5 row is idempotent and cheap.
        Ok(true)
    }

    pub(super) fn flush_deferred_search_index<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
    ) -> Result<bool, EditingError> {
        if !self.search_index.is_deferred() || self.app_kind != DOCUMENTS_APP_KIND {
            return Ok(false);
        }
        let Some(record) = get_document(storage, &self.app_kind, &self.local_id)? else {
            self.search_index = transition_session_search_index(
                self.search_index,
                SessionSearchIndexEvent::SearchIndexSynced,
            );
            return Ok(false);
        };
        if !self.unsaved_local_edits() && record.snapshot_end_version == self.last_durable_version {
            // Live in-memory LoroDoc matches durable storage exactly: index
            // directly without reconstructing history from SQLite.
            let _ = sync_document_search_index_from_doc(
                storage,
                &self.local_id,
                &self.doc,
                &self.last_durable_version,
            )?;
        } else {
            // Uncommitted `StageOnly` edits or an advanced storage row exist:
            // reconstruct durable storage so uncommitted edits never leak into FTS5.
            let reconstructed =
                reconstruct_document_from_storage(storage, &self.app_kind, &self.local_id, 1)?;
            let _ = sync_document_search_index_from_doc(
                storage,
                &self.local_id,
                &reconstructed.doc,
                &record.snapshot_end_version,
            )?;
        }
        self.search_index = transition_session_search_index(
            self.search_index,
            SessionSearchIndexEvent::SearchIndexSynced,
        );
        Ok(true)
    }

    pub(super) fn persist_dirty_delta<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
        &mut self,
        storage: &mut S,
        rng: &mut R,
        defer_remote_sync: bool,
        now_iso: &str,
        at_ms: Option<u64>,
    ) -> Result<(Option<String>, ProjectionSliceChanges), EditingError> {
        let effective_defer = defer_remote_sync || self.lifecycle.is_deferred_birth();
        let result = self.persist_delta_in_storage(
            storage,
            rng,
            effective_defer,
            SearchIndexMode::Defer,
            now_iso,
        )?;
        let queued_update_id = result.queued_update_id.clone();
        let slice_changes = result.slice_changes;
        self.apply_persist_result(result, effective_defer, at_ms);
        Ok((queued_update_id, slice_changes))
    }

    fn persist_delta_in_storage<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
        &self,
        storage: &mut S,
        rng: &mut R,
        effective_defer: bool,
        search_index_mode: SearchIndexMode,
        now_iso: &str,
    ) -> Result<DeltaPersistResult, EditingError> {
        if self.lifecycle.unsaved_local_edits()
            && let (Some(signer), Some(salt), Some(scope_doc_id)) = (
                self.peer_claim_signer.as_ref(),
                self.record.peer_salt.as_deref(),
                crate::sync::peer_claim::resolve_peer_claim_document_id(
                    &self.app_kind,
                    &self.local_id,
                    self.record.document_id.as_deref(),
                    self.record.recovery_document_id.as_deref(),
                ),
            )
            && crate::sync::peer_claim::ensure_peer_claim_in_doc(
                &self.doc,
                rng,
                self.peer_id,
                &scope_doc_id,
                salt,
                signer,
                now_iso,
            )?
        {
            self.doc.commit();
        }
        let staged_attachments: Vec<AttachmentBlobProjectionRecord> = self
            .pending_attachment_projections
            .values()
            .cloned()
            .collect();
        persist_session_delta(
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
                unsaved_local_edits: self.lifecycle.unsaved_local_edits(),
                effective_defer,
                search_index_mode,
                attachment_projections: &staged_attachments,
                now_iso,
            },
        )
    }

    fn apply_persist_result(
        &mut self,
        result: DeltaPersistResult,
        effective_defer: bool,
        at_ms: Option<u64>,
    ) {
        let cleared_unsaved = result.updated_record.is_some();
        let search_index_deferred = result.search_index_deferred;
        if let Some(updated_record) = result.updated_record {
            self.record = updated_record;
            self.container_id = result.container_id;
            self.organization_id = result.organization_id;
            self.last_durable_version.clone_from(&result.current_vv);
            if !effective_defer {
                self.pending_base_version = result.current_vv;
            }
            self.pending_attachment_projections.clear();
        }
        self.lifecycle = transition_session_lifecycle(
            self.lifecycle,
            DocumentSessionStateEvent::Persisted {
                has_queued_updates: result.has_queued_updates,
                cleared_unsaved,
            },
        );
        if search_index_deferred {
            self.search_index = transition_session_search_index(
                self.search_index,
                SessionSearchIndexEvent::DeferredEditPersisted { at_ms },
            );
        } else if cleared_unsaved {
            self.search_index = transition_session_search_index(
                self.search_index,
                SessionSearchIndexEvent::SearchIndexSynced,
            );
        }
    }

    pub(super) fn stage_dirty_for_purge_in_tx<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
        &mut self,
        tx: &mut S,
        rng: &mut R,
        now_iso: &str,
    ) -> Result<Option<DeltaPersistResult>, EditingError> {
        if !self.unsaved_local_edits() {
            return Ok(None);
        }
        if !self.refresh_from_storage(tx)? {
            return Ok(None);
        }
        let result =
            self.persist_delta_in_storage(tx, rng, false, SearchIndexMode::Immediate, now_iso)?;
        Ok(Some(result))
    }

    pub(super) fn finish_staged_purge_persist<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        result: DeltaPersistResult,
    ) {
        self.apply_persist_result(result, false, None);
        let _ = self.refresh_from_storage(storage);
    }
}
