//! Virtual Filesystem in-place note update (`vfs_update_note`) and safe
//! read-only tree export (`vfs_export_tree`) over `StoragePort` +
//! `BlobStorePort` + `tearleads-engine`.
//!
//! Container creation and new document creation in Tearleads require signed
//! server-side access manifests (`container.create` / `POST /documents`). This
//! module therefore only permits in-place edits of existing, server-bound
//! (`document_id: Some(...)`) writable Markdown notes, queuing real Loro
//! updates with [`PartialVersionRange`] ready for `SyncEngine` push.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::containers::ContainerRecord;
use tearleads_client::repos::documents::{
    DocumentRecord, get_document, replace_document_container_links, upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange, append_history_updates,
};
use tearleads_client::repos::run_in_savepoint;
use tearleads_engine::blobs::BlobStorePort;
use tearleads_engine::crdt::document_shape::set_document_text;
use tearleads_engine::crdt::{
    encode_base64, encode_version_vector, export_updates_since, get_import_blob_metadata,
};
use tearleads_engine::materializer::{
    DocumentMaterializationInput, materialize_document_projections,
};
use tearleads_engine::sync::tail_settlement::reconstruct_document_from_storage;

use crate::disk_paths::ensure_export_directory;
use crate::error::HostError;
use crate::vfs::{
    ContainerChild, VfsEntryKind, is_writable_access, list_container_children,
    resolve_container_by_path, sanitize_vfs_name, vfs_read_file, vfs_readdir,
};

/// Result of updating an existing server-bound note via [`vfs_update_note`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VfsWriteOutcome {
    /// Local document ID in SQLite (`documents.local_id`).
    pub local_id: String,
    /// Server document ID (`documents.document_id`) used by `SyncEngine` push.
    pub document_id: String,
    /// Materialized virtual filename (`*.md`) matching [`crate::vfs::vfs_readdir`].
    pub file_name: String,
    /// Projected document title materialized into `document_projection`.
    pub title: String,
    /// Queued outbox update ID persisted in `document_history_updates`.
    pub queued_update_id: String,
    /// Plaintext byte length written.
    pub byte_length: usize,
}

fn validate_single_name(raw: &str, label: &str) -> Result<String, HostError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.as_bytes().contains(&0)
        || trimmed.chars().any(char::is_control)
    {
        return Err(HostError::Vfs(format!("invalid {label} name '{raw}'")));
    }
    Ok(trimmed.to_owned())
}

/// Updates an existing, server-bound writable Markdown note inside container
/// `folder_path`, recording a real incremental Loro CRDT update with
/// [`PartialVersionRange`] in `document_history_updates` and materializing
/// SQLite + FTS5 projections atomically inside one SQLite savepoint.
///
/// Target resolution uses the exact same [`list_container_children`] naming
/// rules as [`crate::vfs::vfs_readdir`], so both plain filenames and
/// disambiguated sibling filenames (e.g. `Same Title (local-aa).md`) update
/// the exact targeted note. Because a note's virtual filename is derived from
/// its materialized first-line title, changing the first line updates
/// [`VfsWriteOutcome::file_name`] accordingly.
///
/// **Sync & peer-ID requirements:**
/// - Only existing notes already bound to a server `document_id` may be edited
///   through the VFS; creating brand-new documents or folders requires signed
///   server creation through `SyncEngine`.
/// - `peer_id` must be non-zero and globally unique to this device writer
///   (e.g. derived via `tearleads_engine::crdt::derive_peer_id`).
/// - `update_id` must be non-empty and unique per queued update.
///
/// # Errors
/// Returns [`HostError::Vfs`] if the note does not exist, lacks a server
/// `document_id`, is not a `note`, is read-only (at either container or
/// document level), or if `peer_id == 0` / `update_id` is empty.
pub fn vfs_update_note<S: StoragePort + ?Sized>(
    storage: &mut S,
    folder_path: &str,
    file_name: &str,
    content_utf8: &str,
    peer_id: u64,
    update_id: &str,
    now_iso: &str,
) -> Result<VfsWriteOutcome, HostError> {
    if peer_id == 0 {
        return Err(HostError::Vfs(
            "peer_id must be non-zero and unique to this device writer".to_owned(),
        ));
    }
    if update_id.trim().is_empty() {
        return Err(HostError::Vfs("update_id must be non-empty".to_owned()));
    }
    let clean_name = validate_single_name(file_name, "note file")?;
    let normalized_file = if clean_name.to_ascii_lowercase().ends_with(".md") {
        clean_name.clone()
    } else {
        format!("{clean_name}.md")
    };

    let container = resolve_container_by_path(storage, folder_path)?;
    if !is_writable_access(&container.effective_access_level) {
        return Err(HostError::Vfs(format!(
            "container '{folder_path}' is read-only"
        )));
    }

    let (local_id, server_doc_id, mut existing_doc) =
        resolve_existing_server_note(storage, &container, &clean_name, &normalized_file)?;

    let doc = reconstruct_document_from_storage(storage, "documents", &local_id, peer_id)?.doc;
    let before_vv = encode_version_vector(&doc);
    set_document_text(&doc, content_utf8)?;
    let delta_bytes = export_updates_since(&doc, Some(&before_vv))?;
    let meta = get_import_blob_metadata(&delta_bytes)?;
    let snapshot_end_version = encode_version_vector(&doc);

    snapshot_end_version.clone_into(&mut existing_doc.snapshot_end_version);
    now_iso.clone_into(&mut existing_doc.updated_at);

    let history_row = DocumentHistoryUpdate {
        id: format!("local:{update_id}"),
        app_kind: "documents".to_owned(),
        local_id: local_id.clone(),
        update_data: encode_base64(&delta_bytes),
        created_at: now_iso.to_owned(),
        state: HistoryUpdateState::QueuedLocal {
            update_id: update_id.to_owned(),
            partial: Some(PartialVersionRange {
                start_version_vector: meta.partial_start_version_vector,
                end_version_vector: meta.partial_end_version_vector,
            }),
            rekey_count: 0,
        },
    };

    let summary = run_in_savepoint(storage, "vfs_update_note", |tx| {
        let _ = upsert_document(tx, &existing_doc)?;
        append_history_updates(tx, &[history_row])?;
        replace_document_container_links(tx, &server_doc_id, &[container.id.as_str()], now_iso)?;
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
        queued_update_id: update_id.to_owned(),
        byte_length: content_utf8.len(),
    })
}

fn resolve_existing_server_note<S: StoragePort + ?Sized>(
    storage: &mut S,
    container: &ContainerRecord,
    clean_name: &str,
    normalized_file: &str,
) -> Result<(String, String, DocumentRecord), HostError> {
    let children = list_container_children(storage, container)?;
    let matched = children
        .into_iter()
        .find(|(name, _)| name == clean_name || name == normalized_file);
    match matched {
        Some((name, ContainerChild::Subdir(_) | ContainerChild::AttachmentDir { .. })) => Err(
            HostError::Vfs(format!("cannot overwrite directory '{name}' with a note")),
        ),
        Some((name, ContainerChild::Document { doc, .. })) => {
            if doc.document_kind != "note" {
                return Err(HostError::Vfs(format!(
                    "cannot overwrite non-note document '{name}' (kind '{}')",
                    doc.document_kind
                )));
            }
            let doc_row = get_document(storage, "documents", &doc.local_id)?.ok_or_else(|| {
                HostError::Vfs(format!("document runtime row missing for '{name}'"))
            })?;
            if !is_writable_access(&doc_row.effective_access_level) {
                return Err(HostError::Vfs(format!("document '{name}' is read-only")));
            }
            let server_doc_id = doc_row
                .document_id
                .clone()
                .filter(|id| !id.is_empty())
                .ok_or_else(|| {
                    HostError::Vfs(format!(
                        "document '{name}' has no server document_id; create via SyncEngine before VFS editing"
                    ))
                })?;
            Ok((doc.local_id, server_doc_id, doc_row))
        }
        None => Err(HostError::Vfs(format!(
            "note '{clean_name}' not found; creating new documents requires signed SyncEngine creation"
        ))),
    }
}

/// Statistics returned by [`vfs_export_tree`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct VfsExportSummary {
    /// Count of host directories created or verified.
    pub directories_created: usize,
    /// Count of files written onto disk.
    pub files_written: usize,
    /// Cumulative file bytes written.
    pub bytes_written: u64,
}

/// Recursively exports a VFS directory subtree at `vfs_path` into `dest_dir`,
/// creating new directories with `0700` and files with `0600` (without changing
/// permissions on a pre-existing `dest_dir`), refusing symlinks and never
/// overwriting pre-existing files.
///
/// # Errors
/// Returns [`HostError`] on VFS lookup failure, symlink refusal, file collision,
/// or host I/O error.
pub fn vfs_export_tree<S: StoragePort + ?Sized, B: BlobStorePort + ?Sized>(
    storage: &mut S,
    blobs: &mut B,
    vfs_path: &str,
    dest_dir: &Path,
) -> Result<VfsExportSummary, HostError> {
    if let Some(parent) = dest_dir.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent)?;
    }
    let mut summary = VfsExportSummary::default();
    export_dir_recursive(storage, blobs, vfs_path, dest_dir, &mut summary)?;
    Ok(summary)
}

fn export_dir_recursive<S: StoragePort + ?Sized, B: BlobStorePort + ?Sized>(
    storage: &mut S,
    blobs: &mut B,
    vfs_path: &str,
    dest_dir: &Path,
    summary: &mut VfsExportSummary,
) -> Result<(), HostError> {
    ensure_export_directory(dest_dir)?;
    summary.directories_created = summary.directories_created.saturating_add(1);
    let entries = vfs_readdir(storage, vfs_path)?;
    for entry in entries {
        let child_vfs = if vfs_path == "/" {
            format!("/{}", entry.name)
        } else {
            format!("{}/{}", vfs_path.trim_end_matches('/'), entry.name)
        };
        let child_dest = dest_dir.join(&entry.name);
        match entry.attr.kind {
            VfsEntryKind::Directory => {
                export_dir_recursive(storage, blobs, &child_vfs, &child_dest, summary)?;
            }
            VfsEntryKind::File => {
                let bytes = vfs_read_file(storage, blobs, &child_vfs)?;
                write_new_private_file(&child_dest, &bytes)?;
                summary.files_written = summary.files_written.saturating_add(1);
                summary.bytes_written = summary
                    .bytes_written
                    .saturating_add(u64::try_from(bytes.len()).unwrap_or(0));
            }
        }
    }
    Ok(())
}

fn write_new_private_file(path: &Path, bytes: &[u8]) -> Result<(), HostError> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(path)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    Ok(())
}
