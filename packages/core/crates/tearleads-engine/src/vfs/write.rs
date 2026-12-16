//! Virtual Filesystem in-place note update (`vfs_update_note`) over
//! `StoragePort` + `RngPort` + `tearleads-engine`.
//!
//! Container creation and new document creation in Tearleads require signed
//! server-side access manifests (`container.create` / `POST /documents`). This
//! module therefore only permits in-place edits of existing, server-bound
//! (`document_id: Some(...)`) writable Markdown notes, queuing real Loro
//! updates with [`PartialVersionRange`] without advancing
//! `documents.snapshot_end_version` or altering multi-container links (matching
//! `SyncEngine::on_local_edit`).

use tearleads_client::ports::{RngPort, StoragePort};
use tearleads_client::repos::containers::ContainerRecord;
use tearleads_client::repos::documents::{DocumentRecord, DocumentSyncFailure, get_document};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange, append_history_updates,
};
use tearleads_client::repos::run_in_savepoint;

use crate::crdt::document_shape::set_document_text;
use crate::crdt::{
    encode_base64, encode_version_vector, export_updates_since, get_import_blob_metadata,
};
use crate::materializer::{DocumentMaterializationInput, materialize_document_projections};
use crate::sync::document_write::random_uuid_v4;
use crate::sync::tail_settlement::reconstruct_document_from_storage;

use super::{
    ContainerChild, VfsError, is_writable_access, list_container_children,
    resolve_container_by_path, sanitize_vfs_name,
};

/// Result of updating an existing server-bound note via [`vfs_update_note`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VfsWriteOutcome {
    /// Local document ID in SQLite (`documents.local_id`).
    pub local_id: String,
    /// Server document ID (`documents.document_id`) used by `SyncEngine` push.
    pub document_id: String,
    /// Materialized virtual filename (`*.md`) matching [`super::vfs_readdir`].
    pub file_name: String,
    /// Projected document title materialized into `document_projection`.
    pub title: String,
    /// Random queued outbox update ID persisted in `document_history_updates`.
    pub queued_update_id: String,
    /// Plaintext byte length written.
    pub byte_length: usize,
}

/// Validates that `raw` is a single safe filename component (no `/`, `\`,
/// NUL, control characters, `.`, or `..`).
///
/// # Errors
/// Returns [`VfsError::Invalid`] on empty or unsafe filenames.
pub fn validate_single_name(raw: &str, label: &str) -> Result<String, VfsError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.as_bytes().contains(&0)
        || trimmed.chars().any(char::is_control)
    {
        return Err(VfsError::Invalid(format!("invalid {label} name '{raw}'")));
    }
    Ok(trimmed.to_owned())
}

/// Updates an existing, server-bound writable Markdown note inside container
/// `folder_path`, recording a real incremental Loro CRDT update with
/// [`PartialVersionRange`] in `document_history_updates` (with a CSPRNG UUID v4
/// `update_id`, leaving `documents.snapshot_end_version` and multi-container
/// links untouched to match `SyncEngine::on_local_edit`) and materializing
/// SQLite + FTS5 projections atomically inside one SQLite savepoint.
///
/// Target resolution uses the exact same [`list_container_children`] naming
/// rules as [`super::vfs_readdir`], so both plain filenames and disambiguated
/// sibling filenames (e.g. `Same Title (local-aa).md`) update the exact
/// targeted note. Because a note's virtual filename is derived from its
/// materialized first-line title, changing the first line updates
/// [`VfsWriteOutcome::file_name`] accordingly.
///
/// **Sync & peer-ID requirements:**
/// - Only existing notes already bound to a server `document_id` may be edited
///   through the VFS; creating brand-new documents or folders requires signed
///   server creation through `SyncEngine`.
/// - `peer_id` must be non-zero and globally unique to this device writer
///   (e.g. derived via `tearleads_engine::crdt::derive_peer_id`).
///
/// # Errors
/// Returns [`VfsError`] if the note does not exist, lacks a server
/// `document_id`, is not a `note`, is read-only (at either container or
/// document level), was terminally purged, or if `peer_id == 0`.
pub fn vfs_update_note<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
    storage: &mut S,
    rng: &mut R,
    folder_path: &str,
    file_name: &str,
    content_utf8: &str,
    peer_id: u64,
    now_iso: &str,
) -> Result<VfsWriteOutcome, VfsError> {
    if peer_id == 0 {
        return Err(VfsError::Invalid(
            "peer_id must be non-zero and unique to this device writer".to_owned(),
        ));
    }
    vfs_update_note_with_peer_resolver(
        storage,
        rng,
        folder_path,
        file_name,
        content_utf8,
        now_iso,
        |_doc| Ok(peer_id),
    )
}

/// Variant of [`vfs_update_note`] that resolves the non-zero Loro `peer_id`
/// from the matched [`DocumentRecord`] (e.g. honoring its persisted
/// `peer_salt` and checking session guards before mutating SQLite).
///
/// # Errors
/// Returns [`VfsError`] on path/permission/target failure, resolver refusal,
/// zero `peer_id`, or persistence/CRDT failure.
pub fn vfs_update_note_with_peer_resolver<S, R, F>(
    storage: &mut S,
    rng: &mut R,
    folder_path: &str,
    file_name: &str,
    content_utf8: &str,
    now_iso: &str,
    resolve_peer: F,
) -> Result<VfsWriteOutcome, VfsError>
where
    S: StoragePort + ?Sized,
    R: RngPort + ?Sized,
    F: FnOnce(&DocumentRecord) -> Result<u64, VfsError>,
{
    let clean_name = validate_single_name(file_name, "note file")?;
    let normalized_file = if clean_name.to_ascii_lowercase().ends_with(".md") {
        clean_name.clone()
    } else {
        format!("{clean_name}.md")
    };

    let container = resolve_container_by_path(storage, folder_path)?;
    if !is_writable_access(&container.effective_access_level) {
        return Err(VfsError::ReadOnly(format!(
            "container '{folder_path}' is read-only"
        )));
    }

    let (local_id, server_doc_id, existing_doc) =
        resolve_existing_server_note(storage, &container, &clean_name, &normalized_file)?;
    let peer_id = resolve_peer(&existing_doc)?;
    if peer_id == 0 {
        return Err(VfsError::Invalid(
            "peer_id must be non-zero and unique to this device writer".to_owned(),
        ));
    }

    let doc = reconstruct_document_from_storage(storage, "documents", &local_id, peer_id)?.doc;
    let before_vv = encode_version_vector(&doc);
    set_document_text(&doc, content_utf8)?;
    let delta_bytes = export_updates_since(&doc, Some(&before_vv))?;
    let meta = get_import_blob_metadata(&delta_bytes)?;
    let update_id = random_uuid_v4(rng)?;

    let history_row = DocumentHistoryUpdate {
        id: format!("local:{update_id}"),
        app_kind: "documents".to_owned(),
        local_id: local_id.clone(),
        update_data: encode_base64(&delta_bytes),
        created_at: now_iso.to_owned(),
        state: HistoryUpdateState::QueuedLocal {
            update_id: update_id.clone(),
            partial: Some(PartialVersionRange {
                start_version_vector: meta.partial_start_version_vector,
                end_version_vector: meta.partial_end_version_vector,
            }),
            rekey_count: 0,
        },
    };

    let summary = run_in_savepoint(storage, "vfs_update_note", |tx| {
        append_history_updates(tx, &[history_row])?;
        materialize_document_projections(
            tx,
            &doc,
            &DocumentMaterializationInput {
                local_id: &local_id,
                document_id: Some(&server_doc_id),
                container_id: Some(&container.id),
                organization_id: Some(&container.organization_id),
                icon: None,
                updated_at: now_iso,
            },
        )
    })?;

    let materialized_file = list_container_children(storage, &container)?
        .into_iter()
        .find_map(|(name, child)| match child {
            ContainerChild::Document { doc: proj, .. } if proj.local_id == local_id => Some(name),
            _ => None,
        })
        .unwrap_or_else(|| format!("{}.md", sanitize_vfs_name(&summary.title, &local_id)));

    Ok(VfsWriteOutcome {
        local_id,
        document_id: server_doc_id,
        file_name: materialized_file,
        title: summary.title,
        queued_update_id: update_id,
        byte_length: content_utf8.len(),
    })
}

fn resolve_existing_server_note<S: StoragePort + ?Sized>(
    storage: &mut S,
    container: &ContainerRecord,
    clean_name: &str,
    normalized_file: &str,
) -> Result<(String, String, DocumentRecord), VfsError> {
    let children = list_container_children(storage, container)?;
    let matched = children
        .into_iter()
        .find(|(name, _)| name == clean_name || name == normalized_file);
    match matched {
        Some((name, ContainerChild::Subdir(_) | ContainerChild::AttachmentDir { .. })) => Err(
            VfsError::IsDirectory(format!("cannot overwrite directory '{name}' with a note")),
        ),
        Some((name, ContainerChild::Document { doc, .. })) => {
            if doc.document_kind != "note" {
                return Err(VfsError::ReadOnly(format!(
                    "cannot overwrite non-note document '{name}' (kind '{}')",
                    doc.document_kind
                )));
            }
            let doc_row = get_document(storage, "documents", &doc.local_id)?.ok_or_else(|| {
                VfsError::NotFound(format!("document runtime row missing for '{name}'"))
            })?;
            if matches!(
                doc_row.sync_failure,
                DocumentSyncFailure::RemotelyPurged { .. }
            ) {
                return Err(VfsError::ReadOnly(format!(
                    "document '{name}' was terminally purged remotely"
                )));
            }
            if !is_writable_access(&doc_row.effective_access_level) {
                return Err(VfsError::ReadOnly(format!(
                    "document '{name}' is read-only"
                )));
            }
            let server_doc_id = doc_row
                .document_id
                .clone()
                .filter(|id| !id.is_empty())
                .ok_or_else(|| {
                    VfsError::ReadOnly(format!(
                        "document '{name}' has no server document_id; create via SyncEngine before VFS editing"
                    ))
                })?;
            Ok((doc.local_id, server_doc_id, doc_row))
        }
        None => Err(VfsError::NotFound(format!(
            "note '{clean_name}' not found; creating new documents requires signed SyncEngine creation"
        ))),
    }
}
