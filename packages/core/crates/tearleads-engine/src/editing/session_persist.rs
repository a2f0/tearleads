//! Atomic SQLite persistence and storage-refresh helpers for
//! [`DocumentSession`] creation, sync reconciliation, and dirty-delta commits.

use std::collections::BTreeMap;

use loro::LoroDoc;
use tearleads_client::ports::{RngPort, StoragePort};
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, upsert_attachment_blob_projection,
};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, get_document, get_document_projection,
    list_document_container_links, replace_document_container_links, upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange, SettledTailOrigin,
    append_history_updates, get_history_checkpoint, list_history_tail_updates,
    list_queued_history_updates,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};
use zeroize::{Zeroize as _, Zeroizing};

use crate::crdt::document_shape::{
    initialize_document_kind, set_document_text, upsert_document_row, write_seed_tag,
    write_structured_fields,
};
use crate::crdt::{
    create_document_with_peer_id, decode_base64, empty_version_vector, encode_base64,
    encode_version_vector, export_updates_since, import_snapshot, import_updates,
    merge_version_vectors, satisfies_version_vector,
};
use crate::materializer::{
    DocumentMaterializationInput, ProjectionSliceChanges, materialize_document_projections,
};
use crate::sync::document_write::random_uuid_v4;
use crate::sync::tail_settlement::reconstruct_document_from_storage;

use super::error::EditingError;
use super::session_types::{
    DOCUMENTS_APP_KIND, OpenDocumentSessionOptions, normalize_effective_access_level,
    read_stored_document_icon, write_stored_document_icon,
};

pub(super) struct CreatedSessionParts {
    pub loaded: LoadedSessionParts,
    pub queued_update_id: Option<String>,
    pub slice_changes: ProjectionSliceChanges,
}

struct HistoryRowSpec<'a> {
    app_kind: &'a str,
    local_id: &'a str,
    start_vv: &'a str,
    end_vv: &'a str,
    defer_sync: bool,
    now_iso: &'a str,
}

fn build_history_row<R: RngPort + ?Sized>(
    rng: &mut R,
    delta: &mut Vec<u8>,
    spec: &HistoryRowSpec<'_>,
) -> Result<(Option<DocumentHistoryUpdate>, Option<String>), EditingError> {
    if delta.is_empty() {
        return Ok((None, None));
    }
    let update_b64 = encode_base64(delta);
    delta.zeroize();
    let row_uuid = random_uuid_v4(rng)?;
    if spec.defer_sync {
        Ok((
            Some(DocumentHistoryUpdate {
                id: format!("local:{row_uuid}"),
                app_kind: spec.app_kind.to_owned(),
                local_id: spec.local_id.to_owned(),
                update_data: update_b64,
                created_at: spec.now_iso.to_owned(),
                state: HistoryUpdateState::SettledTail {
                    origin: SettledTailOrigin::Local,
                    rekey_count: 0,
                },
            }),
            None,
        ))
    } else {
        Ok((
            Some(DocumentHistoryUpdate {
                id: format!("local:{row_uuid}"),
                app_kind: spec.app_kind.to_owned(),
                local_id: spec.local_id.to_owned(),
                update_data: update_b64,
                created_at: spec.now_iso.to_owned(),
                state: HistoryUpdateState::QueuedLocal {
                    update_id: row_uuid.clone(),
                    partial: Some(PartialVersionRange {
                        start_version_vector: spec.start_vv.to_owned(),
                        end_version_vector: spec.end_vv.to_owned(),
                    }),
                    rekey_count: 0,
                },
            }),
            Some(row_uuid),
        ))
    }
}

fn build_initial_session_doc(
    options: &OpenDocumentSessionOptions,
) -> Result<LoroDoc, EditingError> {
    let doc = create_document_with_peer_id(options.peer_id)?;
    initialize_document_kind(&doc, &options.document_kind)?;
    if let Some(ref text) = options.initial_text
        && !text.is_empty()
    {
        set_document_text(&doc, text)?;
    }
    if !options.initial_fields.is_empty() {
        let patch: BTreeMap<String, Option<String>> = options
            .initial_fields
            .iter()
            .map(|(k, v)| (k.clone(), Some(v.clone())))
            .collect();
        write_structured_fields(&doc, &patch)?;
    }
    for (row_id, fields, attr) in &options.initial_rows {
        upsert_document_row(&doc, row_id, fields, attr)?;
    }
    if let Some(ref icon) = options.initial_icon {
        let _ = write_stored_document_icon(&doc, Some(icon))?;
    }
    if let Some(ref seed_tag) = options.initial_seed_tag {
        write_seed_tag(&doc, seed_tag)?;
    }
    Ok(doc)
}

pub(super) fn create_and_persist_session<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
    storage: &mut S,
    rng: &mut R,
    options: &OpenDocumentSessionOptions,
) -> Result<CreatedSessionParts, EditingError> {
    let doc = build_initial_session_doc(options)?;
    let empty_vv = empty_version_vector();
    let end_vv = encode_version_vector(&doc);
    let mut birth_bytes = export_updates_since(&doc, None)?;
    let (history_row, queued_update_id) = build_history_row(
        rng,
        &mut birth_bytes,
        &HistoryRowSpec {
            app_kind: &options.app_kind,
            local_id: &options.local_id,
            start_vv: &empty_vv,
            end_vv: &end_vv,
            defer_sync: options.defer_initial_update,
            now_iso: &options.now_iso,
        },
    )?;

    let pending_base_version = if options.defer_initial_update {
        empty_vv
    } else {
        end_vv.clone()
    };

    let record = DocumentRecord {
        app_kind: options.app_kind.clone(),
        local_id: options.local_id.clone(),
        document_id: options.document_id.clone(),
        access_epoch: 1,
        access_state_hash: None,
        effective_access_level: normalize_effective_access_level(&options.effective_access_level)
            .to_owned(),
        last_commit_lsn: None,
        pending_base_version: Some(pending_base_version.clone()),
        pull_continuation: None,
        peer_salt: None,
        committed_version: None,
        recovery_generation: 0,
        recovery_document_id: None,
        snapshot_end_version: end_vv.clone(),
        restored_from_backup: false,
        sync_failure: DocumentSyncFailure::None,
        updated_at: options.now_iso.clone(),
    };

    let is_documents_app = options.app_kind == DOCUMENTS_APP_KIND;
    let icon = read_stored_document_icon(&doc);
    let link_key = record.document_id.as_deref().unwrap_or(&options.local_id);
    let existing_links = if is_documents_app {
        list_document_container_links(storage, link_key)?
    } else {
        Vec::new()
    };
    let effective_container = options
        .container_id
        .as_deref()
        .or_else(|| existing_links.first().map(String::as_str));

    let slice_changes = run_in_savepoint(storage, "doc_session_create", |tx| {
        let _ = upsert_document(tx, &record)?;
        if let Some(ref row) = history_row {
            append_history_updates(tx, std::slice::from_ref(row))?;
        }
        if !is_documents_app {
            return Ok(ProjectionSliceChanges::default());
        }
        let mat = materialize_document_projections(
            tx,
            &doc,
            &DocumentMaterializationInput {
                local_id: &options.local_id,
                document_id: record.document_id.as_deref(),
                container_id: effective_container,
                organization_id: options.organization_id.as_deref(),
                icon: icon.as_deref(),
                updated_at: &options.now_iso,
            },
        )?;
        if let Some(cid) = options.container_id.as_deref() {
            let mut links = existing_links.clone();
            if !links.iter().any(|item| item == cid) {
                links.push(cid.to_owned());
            }
            let link_refs: Vec<&str> = links.iter().map(String::as_str).collect();
            replace_document_container_links(tx, link_key, &link_refs, &options.now_iso)?;
        }
        Ok(mat.slice_changes)
    })?;

    Ok(CreatedSessionParts {
        loaded: LoadedSessionParts {
            doc,
            record,
            container_id: effective_container.map(str::to_owned),
            organization_id: options.organization_id.clone(),
            pending_base_version,
            last_durable_version: end_vv,
            has_queued_updates: queued_update_id.is_some(),
        },
        queued_update_id,
        slice_changes,
    })
}

pub(super) struct LoadedSessionParts {
    pub doc: LoroDoc,
    pub record: DocumentRecord,
    pub container_id: Option<String>,
    pub organization_id: Option<String>,
    pub pending_base_version: String,
    pub last_durable_version: String,
    pub has_queued_updates: bool,
}

pub(super) fn load_existing_session_parts<S: StoragePort + ?Sized>(
    storage: &mut S,
    options: &OpenDocumentSessionOptions,
    record: DocumentRecord,
) -> Result<LoadedSessionParts, EditingError> {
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
    // Existing documents preserve their stored placement; never let open options
    // rewrite container_id/organization_id without a link update and placement intent.
    let container_id = projection.as_ref().and_then(|p| p.container_id.clone());
    let organization_id = projection.as_ref().and_then(|p| p.organization_id.clone());
    Ok(LoadedSessionParts {
        doc: reconstructed.doc,
        record,
        container_id,
        organization_id,
        pending_base_version,
        last_durable_version: current_vv,
        has_queued_updates: !queued.is_empty(),
    })
}

pub(super) struct StorageRefreshOutcome {
    pub record: DocumentRecord,
    pub pending_base_version: String,
    pub last_durable_version: String,
    pub has_queued_updates: bool,
    pub birth_settled: bool,
}

fn merge_storage_history_into_doc<S: StoragePort + ?Sized>(
    storage: &mut S,
    doc: &LoroDoc,
    app_kind: &str,
    local_id: &str,
) -> Result<(), EditingError> {
    if let Some(cp) = get_history_checkpoint(storage, app_kind, local_id)?
        && !cp.snapshot.is_empty()
    {
        let bytes = Zeroizing::new(decode_base64(&cp.snapshot)?);
        import_snapshot(doc, &bytes)?;
    }
    let tail_rows = list_history_tail_updates(storage, app_kind, local_id)?;
    if !tail_rows.is_empty() {
        let mut decoded = Vec::with_capacity(tail_rows.len());
        for row in &tail_rows {
            decoded.push(Zeroizing::new(decode_base64(&row.update_data)?));
        }
        import_updates(doc, &decoded)?;
    }
    Ok(())
}

/// Refreshes an open session's metadata, live queued-update status, and remote
/// CRDT updates from SQLite without discarding staged local edits.
///
/// Returns `Ok(None)` if the underlying `documents` row was deleted.
pub(super) fn refresh_session_from_storage<S: StoragePort + ?Sized>(
    storage: &mut S,
    doc: &LoroDoc,
    app_kind: &str,
    local_id: &str,
    last_durable_version: &str,
    pending_base_version: &str,
    defer_initial_update: bool,
) -> Result<Option<StorageRefreshOutcome>, EditingError> {
    let Some(fresh) = get_document(storage, app_kind, local_id)? else {
        return Ok(None);
    };
    let mut next_pending_base = pending_base_version.to_owned();
    let mut next_durable = last_durable_version.to_owned();
    if fresh.snapshot_end_version != last_durable_version {
        merge_storage_history_into_doc(storage, doc, app_kind, local_id)?;
        next_durable.clone_from(&fresh.snapshot_end_version);
        if !defer_initial_update {
            let remote_marker = fresh
                .committed_version
                .as_deref()
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    fresh
                        .pending_base_version
                        .as_deref()
                        .filter(|s| !s.is_empty())
                })
                .or_else(|| {
                    (!fresh.snapshot_end_version.is_empty())
                        .then_some(fresh.snapshot_end_version.as_str())
                });
            if let Some(marker) = remote_marker {
                next_pending_base = merge_version_vectors(&[pending_base_version, marker])?;
            }
        }
    }
    let has_queued_updates = !list_queued_history_updates(storage, app_kind, local_id)?.is_empty();
    let birth_settled = has_queued_updates
        || fresh.document_id.is_some()
        || (!next_pending_base.is_empty() && next_pending_base != empty_version_vector());
    Ok(Some(StorageRefreshOutcome {
        record: fresh,
        pending_base_version: next_pending_base,
        last_durable_version: next_durable,
        has_queued_updates,
        birth_settled,
    }))
}

pub(super) struct DeltaPersistInput<'a> {
    pub doc: &'a LoroDoc,
    pub app_kind: &'a str,
    pub local_id: &'a str,
    pub container_id: Option<&'a str>,
    pub organization_id: Option<&'a str>,
    pub pending_base_version: &'a str,
    pub last_durable_version: &'a str,
    pub unsaved_local_edits: bool,
    pub effective_defer: bool,
    pub attachment_projections: &'a [AttachmentBlobProjectionRecord],
    pub now_iso: &'a str,
}

pub(super) struct DeltaPersistResult {
    pub updated_record: Option<DocumentRecord>,
    pub current_vv: String,
    pub queued_update_id: Option<String>,
    pub has_queued_updates: bool,
    pub slice_changes: ProjectionSliceChanges,
}

pub(super) fn persist_session_delta<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
    storage: &mut S,
    rng: &mut R,
    input: &DeltaPersistInput<'_>,
) -> Result<DeltaPersistResult, EditingError> {
    let current_vv = encode_version_vector(input.doc);
    let export_from = if input.effective_defer {
        input.last_durable_version
    } else {
        input.pending_base_version
    };
    let mut delta = export_updates_since(input.doc, Some(export_from))?;
    let (history_row, queued_update_id) = build_history_row(
        rng,
        &mut delta,
        &HistoryRowSpec {
            app_kind: input.app_kind,
            local_id: input.local_id,
            start_vv: export_from,
            end_vv: &current_vv,
            defer_sync: input.effective_defer,
            now_iso: input.now_iso,
        },
    )?;

    if history_row.is_none()
        && !input.unsaved_local_edits
        && input.attachment_projections.is_empty()
    {
        let has_queued =
            !list_queued_history_updates(storage, input.app_kind, input.local_id)?.is_empty();
        return Ok(DeltaPersistResult {
            updated_record: None,
            current_vv,
            queued_update_id: None,
            has_queued_updates: has_queued,
            slice_changes: ProjectionSliceChanges::default(),
        });
    }

    let is_documents_app = input.app_kind == DOCUMENTS_APP_KIND;
    let icon = read_stored_document_icon(input.doc);
    let (next_record, has_queued_updates, slice_changes) =
        run_in_savepoint(storage, "doc_session_commit", |tx| {
            // Re-read inside the savepoint so sync-owned columns (`document_id`,
            // `last_commit_lsn`, `committed_version`, `access_state_hash`,
            // `pull_continuation`, `sync_failure`) are never reverted!
            let mut fresh = get_document(tx, input.app_kind, input.local_id)?.ok_or_else(|| {
                RepoError::InvalidInput(format!("document '{}' was deleted", input.local_id))
            })?;
            if !fresh.snapshot_end_version.is_empty()
                && !satisfies_version_vector(Some(&current_vv), &fresh.snapshot_end_version)
                    .unwrap_or(false)
            {
                return Err(RepoError::Conflict(format!(
                    "session '{}' version vector is behind stored snapshot_end_version",
                    input.local_id
                )));
            }
            fresh.snapshot_end_version.clone_from(&current_vv);
            fresh.pending_base_version = Some(if input.effective_defer {
                input.pending_base_version.to_owned()
            } else {
                current_vv.clone()
            });
            input.now_iso.clone_into(&mut fresh.updated_at);

            let _ = upsert_document(tx, &fresh)?;
            if let Some(ref row) = history_row {
                append_history_updates(tx, std::slice::from_ref(row))?;
            }
            let changes = if is_documents_app {
                let mat = materialize_document_projections(
                    tx,
                    input.doc,
                    &DocumentMaterializationInput {
                        local_id: &fresh.local_id,
                        document_id: fresh.document_id.as_deref(),
                        container_id: input.container_id,
                        organization_id: input.organization_id,
                        icon: icon.as_deref(),
                        updated_at: input.now_iso,
                    },
                )?;
                for att in input.attachment_projections {
                    upsert_attachment_blob_projection(tx, att)?;
                }
                mat.slice_changes
            } else {
                ProjectionSliceChanges::default()
            };
            let has_queued =
                !list_queued_history_updates(tx, &fresh.app_kind, &fresh.local_id)?.is_empty();
            Ok((fresh, has_queued, changes))
        })?;

    Ok(DeltaPersistResult {
        updated_record: Some(next_record),
        current_vv,
        queued_update_id,
        has_queued_updates,
        slice_changes,
    })
}
