//! Virtual Filesystem write mutations (`vfs_write_note`, `vfs_mkdir`) and
//! safe read-only tree export (`vfs_export_tree`) over `StoragePort` +
//! `BlobStorePort` + `tearleads-engine`.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;

use tearleads_client::ports::{RngPort, StoragePort};
use tearleads_client::repos::containers::{ContainerRecord, get_container, upsert_container};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, get_document, replace_document_container_links,
    upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange, append_history_updates,
};
use tearleads_client::repos::run_in_savepoint;
use tearleads_engine::blobs::BlobStorePort;
use tearleads_engine::crdt::document_shape::set_document_text;
use tearleads_engine::crdt::{
    create_document_with_peer_id, encode_base64, encode_version_vector, export_updates_since,
    get_import_blob_metadata,
};
use tearleads_engine::materializer::{
    DocumentMaterializationInput, materialize_document_projections,
};
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::tail_settlement::reconstruct_document_from_storage;

use crate::clock_rng::NativeRng;
use crate::disk_paths::ensure_export_directory;
use crate::error::HostError;
use crate::vfs::{
    ContainerChild, VfsEntryKind, is_writable_access, list_container_children,
    resolve_container_by_path, sanitize_vfs_name, vfs_read_file, vfs_readdir,
};

/// Result of creating or updating a note via [`vfs_write_note`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VfsWriteOutcome {
    /// Local document ID in SQLite (`documents.local_id`).
    pub local_id: String,
    /// Materialized virtual filename (`*.md`) matching [`crate::vfs::vfs_readdir`].
    pub file_name: String,
    /// Projected document title materialized into `document_projection`.
    pub title: String,
    /// Queued outbox update ID persisted in `document_history_updates`.
    pub queued_update_id: String,
    /// Plaintext byte length written.
    pub byte_length: usize,
    /// `true` if a new local document was created, `false` if updated in place.
    pub created: bool,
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

/// Creates or updates a Markdown note inside container `folder_path`, recording
/// a real Loro CRDT update with [`PartialVersionRange`] in
/// `document_history_updates` and materializing SQLite + FTS5 projections
/// atomically inside one SQLite savepoint.
///
/// Target resolution uses the exact same [`list_container_children`] naming
/// rules as [`crate::vfs::vfs_readdir`], so both plain filenames and
/// disambiguated sibling filenames (e.g. `Notes (local-aa).md`) update the
/// exact targeted document without ambiguity. Because a note's virtual
/// filename is derived from its materialized first-line title, writing a new
/// note whose first line differs from `file_name` materializes under the
/// title-derived name returned in [`VfsWriteOutcome::file_name`]; callers that
/// subsequently edit the note should address it by `outcome.file_name`.
///
/// **Peer ID requirement:** `peer_id` must be non-zero and globally unique to
/// this device/writer (for example derived via
/// `tearleads_engine::crdt::derive_peer_id` from `(device_id, peer_salt)`),
/// because reusing a Loro peer ID across concurrent writers corrupts CRDT
/// operation IDs. `update_id` must be non-empty and unique per queued update.
///
/// # Errors
/// Returns [`HostError::Vfs`] if `folder_path` or the target document is
/// read-only, if the target path names a directory or non-note document, or if
/// `peer_id == 0` / `update_id` is empty.
pub fn vfs_write_note<S: StoragePort + ?Sized>(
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

    let (local_id, existing_doc, created) =
        resolve_note_write_target(storage, &container, &clean_name, &normalized_file)?;

    let doc = if created {
        create_document_with_peer_id(peer_id)?
    } else {
        reconstruct_document_from_storage(storage, "documents", &local_id, peer_id)?.doc
    };
    let before_vv = encode_version_vector(&doc);
    set_document_text(&doc, content_utf8)?;
    let delta_bytes = export_updates_since(&doc, if created { None } else { Some(&before_vv) })?;
    let meta = get_import_blob_metadata(&delta_bytes)?;
    let snapshot_end_version = encode_version_vector(&doc);

    let next_doc_row = build_updated_document_row(
        existing_doc,
        &local_id,
        &container.effective_access_level,
        &snapshot_end_version,
        now_iso,
    );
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

    let summary = run_in_savepoint(storage, "vfs_write_note", |tx| {
        let _ = upsert_document(tx, &next_doc_row)?;
        append_history_updates(tx, &[history_row])?;
        if let Some(ref server_doc_id) = next_doc_row.document_id {
            replace_document_container_links(tx, server_doc_id, &[container.id.as_str()], now_iso)?;
        }
        materialize_document_projections(
            tx,
            &doc,
            &DocumentMaterializationInput {
                local_id: &local_id,
                document_id: next_doc_row.document_id.as_deref(),
                container_id: Some(&container.id),
                organization_id: Some(&container.organization_id),
                icon: None,
                updated_at: now_iso,
            },
        )
    })?;

    // Resolve the actual VFS filename materialized by `list_container_children`
    // (including any sibling disambiguation suffix).
    let materialized_file = list_container_children(storage, &container)?
        .into_iter()
        .find_map(|(name, child)| match child {
            ContainerChild::Document { doc: proj, .. } if proj.local_id == local_id => Some(name),
            _ => None,
        })
        .unwrap_or_else(|| format!("{}.md", sanitize_vfs_name(&summary.title, &local_id)));

    Ok(VfsWriteOutcome {
        local_id,
        file_name: materialized_file,
        title: summary.title,
        queued_update_id: update_id.to_owned(),
        byte_length: content_utf8.len(),
        created,
    })
}

fn resolve_note_write_target<S: StoragePort + ?Sized>(
    storage: &mut S,
    container: &ContainerRecord,
    clean_name: &str,
    normalized_file: &str,
) -> Result<(String, Option<DocumentRecord>, bool), HostError> {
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
            let doc_row = get_document(storage, "documents", &doc.local_id)?;
            if let Some(ref row) = doc_row
                && !is_writable_access(&row.effective_access_level)
            {
                return Err(HostError::Vfs(format!("document '{name}' is read-only")));
            }
            Ok((doc.local_id, doc_row, false))
        }
        None => {
            let mut rand_bytes = [0_u8; 16];
            let mut rng = NativeRng;
            rng.fill_bytes(&mut rand_bytes)?;
            Ok((format!("vfs_note_{}", hex_lower(&rand_bytes)), None, true))
        }
    }
}

fn build_updated_document_row(
    existing: Option<DocumentRecord>,
    local_id: &str,
    effective_access_level: &str,
    snapshot_end_version: &str,
    now_iso: &str,
) -> DocumentRecord {
    match existing {
        Some(mut row) => {
            snapshot_end_version.clone_into(&mut row.snapshot_end_version);
            now_iso.clone_into(&mut row.updated_at);
            row
        }
        None => DocumentRecord {
            app_kind: "documents".to_owned(),
            local_id: local_id.to_owned(),
            document_id: None,
            access_epoch: 1,
            access_state_hash: None,
            effective_access_level: effective_access_level.to_owned(),
            last_commit_lsn: None,
            pending_base_version: None,
            pull_continuation: None,
            peer_salt: None,
            committed_version: None,
            recovery_generation: 0,
            recovery_document_id: None,
            snapshot_end_version: snapshot_end_version.to_owned(),
            restored_from_backup: false,
            sync_failure: DocumentSyncFailure::None,
            updated_at: now_iso.to_owned(),
        },
    }
}

/// Creates a local child folder container under `parent_path`.
///
/// # Errors
/// Returns [`HostError::Vfs`] if `parent_path` is read-only or a sibling with
/// the same name exists, or [`HostError::Repo`] on SQLite failure.
pub fn vfs_mkdir<S: StoragePort + ?Sized>(
    storage: &mut S,
    parent_path: &str,
    name: &str,
    new_container_id: &str,
    now_iso: &str,
) -> Result<ContainerRecord, HostError> {
    if new_container_id.trim().is_empty() {
        return Err(HostError::Vfs(
            "new_container_id must be non-empty".to_owned(),
        ));
    }
    if get_container(storage, new_container_id)?.is_some() {
        return Err(HostError::Vfs(format!(
            "container id '{new_container_id}' already exists"
        )));
    }
    let clean_name = validate_single_name(name, "directory")?;
    let parent = resolve_container_by_path(storage, parent_path)?;
    if !is_writable_access(&parent.effective_access_level) {
        return Err(HostError::Vfs(format!(
            "parent container '{parent_path}' is read-only"
        )));
    }
    let siblings = list_container_children(storage, &parent)?;
    if siblings
        .iter()
        .any(|(existing, _)| existing.eq_ignore_ascii_case(&clean_name))
    {
        return Err(HostError::Vfs(format!(
            "entry '{clean_name}' already exists under '{parent_path}'"
        )));
    }
    let record = ContainerRecord {
        id: new_container_id.to_owned(),
        organization_id: parent.organization_id,
        parent_id: Some(parent.id),
        metadata_document_id: None,
        system_slot: None,
        display_name: Some(clean_name),
        icon: None,
        effective_access_level: parent.effective_access_level,
        root_lane_member: false,
        local_created_at: now_iso.to_owned(),
        local_updated_at: now_iso.to_owned(),
        server_created_at: None,
        server_updated_at: None,
    };
    upsert_container(storage, &record)?;
    Ok(record)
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
