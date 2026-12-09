//! Local encrypted storage inspection and lock-guarded cleanup commands
//! (`storage path|status|clear`), matching `packages/cli/src/commands/storage.ts`.

use tearleads_host::disk_paths::{
    clear_target_stores, inspect_store, list_stores, target_directory,
};
use tearleads_host::keychain::KeychainBackend;

use crate::args::{GlobalOptions, StorageAction};
use crate::error::CliError;
use crate::io_ctx::{CliEnv, CliIo, HttpPortFactory, format_bytes};

/// Runs `tearleads storage path|status|clear [--env <target>]`.
///
/// # Errors
/// Returns [`CliError`] if no data directory is available, a symlink is
/// encountered, a store is busy, or I/O fails.
pub(crate) fn run_storage<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &CliEnv<K, F>,
    global: &GlobalOptions,
    action: StorageAction,
    io: &mut I,
) -> Result<(), CliError> {
    let data_dir = env.data_dir.as_deref().ok_or_else(|| {
        CliError::Runtime(
            "no local data directory on this platform; set TEARLEADS_DATA_DIR to an absolute path"
                .to_owned(),
        )
    })?;

    match action {
        StorageAction::Path => {
            io.write_stdout_line(
                &target_directory(data_dir, global.target)
                    .display()
                    .to_string(),
            )?;
        }
        StorageAction::Status => {
            let stores = list_stores(data_dir, global.target)?;
            if stores.is_empty() {
                io.write_stdout_line(&format!("No {} local data is saved.", global.target))?;
                return Ok(());
            }
            for loc in &stores {
                let inv = inspect_store(loc)?;
                io.write_stdout_line(&loc.signing_fingerprint)?;
                let db_str = if inv.database_bytes == 0 {
                    "none".to_owned()
                } else {
                    format_bytes(inv.database_bytes)
                };
                let blob_word = if inv.blob_count == 1 { "file" } else { "files" };
                io.write_stdout_line(&format!("  database  {db_str}"))?;
                io.write_stdout_line(&format!(
                    "  blobs     {} {blob_word}, {}",
                    inv.blob_count,
                    format_bytes(inv.blob_bytes)
                ))?;
            }
        }
        StorageAction::Clear => {
            let cleared = clear_target_stores(data_dir, global.target)?;
            if cleared > 0 {
                let noun = if cleared == 1 {
                    "identity"
                } else {
                    "identities"
                };
                io.write_stdout_line(&format!(
                    "Removed the {} local data of {cleared} {noun}.",
                    global.target
                ))?;
            } else {
                io.write_stdout_line(&format!("No {} local data was saved.", global.target))?;
            }
        }
    }
    Ok(())
}
