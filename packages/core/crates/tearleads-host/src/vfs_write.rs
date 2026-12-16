//! Virtual Filesystem in-place note update (`vfs_update_note`) and safe
//! read-only host-disk tree export (`vfs_export_tree`).
//!
//! Target-neutral note updates live in [`tearleads_engine::vfs`]; host-disk
//! recursive export (`0700`/`0600` directories/files, symlink refusal) stays in
//! `tearleads-host`.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;

use tearleads_client::ports::StoragePort;
use tearleads_engine::blobs::BlobStorePort;
pub use tearleads_engine::vfs::VfsWriteOutcome;
use tearleads_engine::vfs::{VfsEntryKind, validate_single_name};

use crate::clock_rng::NativeRng;
use crate::disk_paths::ensure_export_directory;
use crate::error::HostError;
use crate::vfs::{vfs_read_file, vfs_readdir};

/// Updates an existing, server-bound writable Markdown note inside container
/// `folder_path` using [`NativeRng`] and [`tearleads_engine::vfs::vfs_update_note`].
///
/// # Errors
/// Returns [`HostError`] if the note does not exist, lacks a server
/// `document_id`, is not a `note`, is read-only, or if `peer_id == 0`.
pub fn vfs_update_note<S: StoragePort + ?Sized>(
    storage: &mut S,
    folder_path: &str,
    file_name: &str,
    content_utf8: &str,
    peer_id: u64,
    now_iso: &str,
) -> Result<VfsWriteOutcome, HostError> {
    let mut rng = NativeRng;
    tearleads_engine::vfs::vfs_update_note(
        storage,
        &mut rng,
        folder_path,
        file_name,
        content_utf8,
        peer_id,
        now_iso,
    )
    .map_err(HostError::from)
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
/// permissions on a pre-existing `dest_dir`), refusing symlinks, validating
/// every entry name as a single path component, and never overwriting
/// pre-existing files.
///
/// # Errors
/// Returns [`HostError`] on VFS lookup failure, symlink refusal, unsafe entry
/// name, file collision, or host I/O error.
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
        let safe_name = validate_single_name(&entry.name, "export entry")?;
        let child_vfs = if vfs_path == "/" {
            format!("/{safe_name}")
        } else {
            format!("{}/{safe_name}", vfs_path.trim_end_matches('/'))
        };
        let child_dest = dest_dir.join(&safe_name);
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
