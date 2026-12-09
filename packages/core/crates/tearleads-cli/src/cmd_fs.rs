//! Virtual Filesystem commands (`fs ls|stat|cat|tree|export|update-note`)
//! built directly on `tearleads-host::vfs` and `tearleads-host::vfs_write`.

use tearleads_client::ports::{RngPort, StoragePort};
use tearleads_engine::crdt::derive_peer_id;
use tearleads_host::keychain::KeychainBackend;
use tearleads_host::vfs::{VfsEntryKind, vfs_read_file, vfs_readdir, vfs_stat};
use tearleads_host::vfs_write::{vfs_export_tree, vfs_update_note};

use crate::args::{FsCommand, GlobalOptions};
use crate::error::CliError;
use crate::io_ctx::{
    CliEnv, CliIo, HttpPortFactory, format_bytes, open_account_store, printable, resolve_credential,
};

/// Maximum Markdown note size accepted from stdin by `fs update-note` (16 MiB).
pub(crate) const MAX_NOTE_STDIN_BYTES: usize = 16 * 1024 * 1024;

/// Dispatches `tearleads fs <ls|stat|cat|tree|export|update-note>`.
///
/// # Errors
/// Returns [`CliError`] on credential, store, VFS lookup/permission, or I/O error.
pub(crate) fn run_fs<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &mut CliEnv<K, F>,
    global: &GlobalOptions,
    sub: &FsCommand,
    io: &mut I,
) -> Result<(), CliError> {
    let cred = resolve_credential(env, global, io)?;
    // Read stdin BEFORE acquiring StoreLock so an interactive or stalled pipe
    // never holds the exclusive local database lock open.
    let pending_note_body = if matches!(sub, FsCommand::UpdateNote { .. }) {
        let body = io.read_stdin_to_string(MAX_NOTE_STDIN_BYTES)?;
        if body.len() > MAX_NOTE_STDIN_BYTES {
            return Err(CliError::Runtime(format!(
                "note input exceeds maximum supported size ({})",
                format_bytes(u64::try_from(MAX_NOTE_STDIN_BYTES).unwrap_or(u64::MAX))
            )));
        }
        Some(body)
    } else {
        None
    };

    let mut store = open_account_store(env, global, &cred)?;
    let result = match sub {
        FsCommand::Ls { path } => run_fs_ls(store.db_mut(), path, io),
        FsCommand::Stat { path } => run_fs_stat(store.db_mut(), path, io),
        FsCommand::Cat { path } => {
            let (db, blobs) = store.split_mut();
            let bytes = vfs_read_file(db, blobs, path)?;
            io.write_stdout_bytes(&bytes)?;
            Ok(())
        }
        FsCommand::Tree { path } => {
            io.write_stdout_line(&printable(path))?;
            print_vfs_tree(store.db_mut(), path, 1, io)
        }
        FsCommand::Export { vfs_path, dest_dir } => {
            let (db, blobs) = store.split_mut();
            let summary = vfs_export_tree(db, blobs, vfs_path, dest_dir)?;
            io.write_stdout_line(&printable(&format!(
                "Exported {} -> {} ({} directories, {} files, {}).",
                vfs_path,
                dest_dir.display(),
                summary.directories_created,
                summary.files_written,
                format_bytes(summary.bytes_written),
            )))?;
            Ok(())
        }
        FsCommand::UpdateNote {
            folder_path,
            file_name,
        } => {
            let content = pending_note_body.unwrap_or_default();
            let mut peer_seed = [0_u8; 32];
            env.rng
                .fill_bytes(&mut peer_seed)
                .map_err(|e| CliError::Runtime(e.to_string()))?;
            let peer_id = derive_peer_id(&peer_seed);
            let now_iso = env.clock.now_iso();
            let outcome = vfs_update_note(
                store.db_mut(),
                folder_path,
                file_name,
                &content,
                peer_id,
                &now_iso,
            )?;
            io.write_stdout_line(&printable(&format!(
                "Updated {} ({}, {} bytes, queued update {}).",
                outcome.file_name,
                outcome.document_id,
                outcome.byte_length,
                outcome.queued_update_id
            )))?;
            Ok(())
        }
    };
    store.close_now();
    result
}

fn run_fs_ls<S: StoragePort + ?Sized, I: CliIo>(
    db: &mut S,
    path: &str,
    io: &mut I,
) -> Result<(), CliError> {
    let entries = vfs_readdir(db, path)?;
    for entry in entries {
        let kind_char = match entry.attr.kind {
            VfsEntryKind::Directory => 'd',
            VfsEntryKind::File => '-',
        };
        let perm = if entry.attr.writable { "rw" } else { "ro" };
        io.write_stdout_line(&printable(&format!(
            "{kind_char} {perm} {:>10}  {}",
            entry.attr.size, entry.name
        )))?;
    }
    Ok(())
}

fn run_fs_stat<S: StoragePort + ?Sized, I: CliIo>(
    db: &mut S,
    path: &str,
    io: &mut I,
) -> Result<(), CliError> {
    let attr = vfs_stat(db, path)?;
    let kind_str = match attr.kind {
        VfsEntryKind::Directory => "directory",
        VfsEntryKind::File => "file",
    };
    io.write_stdout_line(&format!("inode     {}", attr.inode))?;
    io.write_stdout_line(&format!("kind      {kind_str}"))?;
    io.write_stdout_line(&format!("mode      {:o}", attr.mode))?;
    io.write_stdout_line(&format!("size      {}", attr.size))?;
    io.write_stdout_line(&format!("writable  {}", attr.writable))?;
    io.write_stdout_line(&printable(&format!("updated   {}", attr.updated_at)))?;
    io.write_stdout_line(&printable(&format!("entity    {}", attr.entity_id)))?;
    Ok(())
}

fn print_vfs_tree<S: StoragePort + ?Sized, I: CliIo>(
    db: &mut S,
    path: &str,
    depth: usize,
    io: &mut I,
) -> Result<(), CliError> {
    if depth > 64 {
        return Ok(());
    }
    let entries = vfs_readdir(db, path)?;
    let indent = "  ".repeat(depth);
    for entry in entries {
        let suffix = match entry.attr.kind {
            VfsEntryKind::Directory => "/",
            VfsEntryKind::File => "",
        };
        io.write_stdout_line(&printable(&format!("{indent}{}{suffix}", entry.name)))?;
        if entry.attr.kind == VfsEntryKind::Directory {
            let child = if path == "/" {
                format!("/{}", entry.name)
            } else {
                format!("{}/{}", path.trim_end_matches('/'), entry.name)
            };
            print_vfs_tree(db, &child, depth + 1, io)?;
        }
    }
    Ok(())
}
