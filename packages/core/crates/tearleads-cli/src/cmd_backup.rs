//! Native streaming `.tbu` v19 backup export and verified restore/inspect
//! commands over `tearleads-engine::backup` and `NativeAccountStore`.

use std::path::{Path, PathBuf};

use tearleads_client::backup::header::{BACKUP_HEADER_SIZE, parse_backup_file_header};
use tearleads_engine::backup::codec::create_backup_file_name_from_parts;
use tearleads_engine::backup::decoder::inspect_backup_manifest_from_source;
use tearleads_engine::backup::pipeline::{
    export_local_backup_to_sink, restore_local_backup_from_source,
};
use tearleads_engine::backup::{
    BackupSourceMetadata, EngineBackupError, ExportLocalBackupOptions, RestoreLocalBackupOptions,
};
use tearleads_engine::blobs::{BlobByteSource, PureRustBulkCrypto};
use tearleads_host::keychain::KeychainBackend;
use zeroize::Zeroizing;

use crate::args::GlobalOptions;
use crate::cmd_backup_io::{
    FileBackupSink, TempArchiveGuard, commit_temp_archive, create_private_temp_file,
    open_regular_archive_source, resolve_backup_destination,
};
use crate::error::CliError;
use crate::io_ctx::{
    CliEnv, CliIo, HttpPortFactory, format_bytes, open_account_store, printable,
    resolve_api_origin, resolve_credential, short_fingerprint,
};

/// Options for [`run_backup`].
#[derive(Debug, Clone)]
pub(crate) struct BackupCommandOptions {
    /// Explicit destination file or directory path (defaults to manifest filename in cwd).
    pub(crate) output: Option<PathBuf>,
    /// Omit attachment blobs from the `.tbu` archive.
    pub(crate) no_blobs: bool,
    /// Write an unencrypted `.tbu` archive instead of password-protecting it.
    pub(crate) no_password: bool,
    /// Allow atomically replacing an existing destination file.
    pub(crate) force: bool,
}

/// `tearleads backup [output-file] [--no-blobs] [--no-password] [--force]`.
///
/// # Errors
/// Returns [`CliError`] on credential, store, backup codec, or atomic file write failure.
pub(crate) fn run_backup<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &mut CliEnv<K, F>,
    global: &GlobalOptions,
    opts: &BackupCommandOptions,
    io: &mut I,
) -> Result<(), CliError> {
    let cred = resolve_credential(env, global, io)?;
    let password: Option<Zeroizing<String>> = if opts.no_password {
        None
    } else {
        let pw = io.read_secret("Backup password: ")?;
        if pw.is_empty() {
            return Err(CliError::Runtime(
                "backup password cannot be empty (pass --no-password for an unencrypted archive)"
                    .to_owned(),
            ));
        }
        if io.stdin_is_terminal() {
            let confirm = io.read_secret("Confirm backup password: ")?;
            if *pw != *confirm {
                return Err(CliError::Runtime(
                    "backup passwords do not match".to_owned(),
                ));
            }
        }
        Some(pw)
    };

    let now_iso = env.clock.now_iso();
    let default_name = create_backup_file_name_from_parts(
        &now_iso,
        Some(cred.derived.signing_fingerprint.as_str()),
    );
    let dest = resolve_backup_destination(opts.output.as_deref(), &default_name, opts.force)?;
    let (temp_path, temp_file) = create_private_temp_file(&dest)?;
    let mut temp_guard = TempArchiveGuard::new(temp_path.clone());
    let mut sink = FileBackupSink::new(temp_file);

    let mut store = open_account_store(env, global, &cred)?;
    let crypto = PureRustBulkCrypto;
    let export_opts = ExportLocalBackupOptions {
        password: password.as_deref().map(String::as_str),
        kdf_iterations: None,
        include_blobs: !opts.no_blobs,
        created_at: &now_iso,
        source: BackupSourceMetadata {
            database_id: None,
            signing_fingerprint: Some(cred.derived.signing_fingerprint.clone()),
            user_agent: Some(format!("tearleads-cli/{}", env!("CARGO_PKG_VERSION"))),
        },
    };
    let (db, blobs) = store.split_mut();
    let export_res =
        export_local_backup_to_sink(db, blobs, &crypto, &mut env.rng, &export_opts, &mut sink);
    store.close_now();
    let exported = export_res?;
    sink.sync_and_close()?;
    commit_temp_archive(&temp_path, &dest, opts.force)?;
    temp_guard.disarm();

    if opts.no_password {
        io.write_stderr_line("Warning: this backup archive is not encrypted (--no-password).")?;
    }
    if exported.manifest.summary.row_count == 0 {
        io.write_stderr_line("Warning: local store had 0 rows; wrote an empty backup archive.")?;
    }
    io.write_stdout_line(&printable(&format!(
        "Wrote {} ({}, {} tables, {} rows, {} blobs).",
        dest.display(),
        format_bytes(exported.bytes_written),
        exported.manifest.summary.table_count,
        exported.manifest.summary.row_count,
        exported.manifest.summary.blob_count,
    )))?;
    Ok(())
}

/// `tearleads restore <file.tbu> [--inspect] [--force]`.
///
/// # Errors
/// Returns [`CliError`] on symlink refusal, wrong password, tampered archive,
/// cross-identity refusal without `--force`, security-anchor/purge conflict
/// refusal, or missing confirmation.
pub(crate) fn run_restore<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &CliEnv<K, F>,
    global: &GlobalOptions,
    archive_path: &Path,
    inspect_only: bool,
    force: bool,
    io: &mut I,
) -> Result<(), CliError> {
    if !inspect_only && !force && !io.stdin_is_terminal() {
        return Err(CliError::Usage(
            "restore replaces the active identity's local store; pass --force to confirm"
                .to_owned(),
        ));
    }

    let archive_source = open_regular_archive_source(archive_path)?;
    let header_len_u64 = u64::try_from(BACKUP_HEADER_SIZE).unwrap_or(56);
    let header_bytes = if archive_source.byte_length() >= header_len_u64 {
        archive_source
            .read_range(0, BACKUP_HEADER_SIZE)
            .map_err(EngineBackupError::from)?
    } else {
        Vec::new()
    };
    let header = parse_backup_file_header(&header_bytes).map_err(EngineBackupError::from)?;
    let password: Option<Zeroizing<String>> = if header.encrypted {
        Some(io.read_secret("Restore password: ")?)
    } else {
        None
    };

    let crypto = PureRustBulkCrypto;
    let (hdr, manifest) = inspect_backup_manifest_from_source(
        &crypto,
        &archive_source,
        password.as_deref().map(String::as_str),
    )?;
    if inspect_only {
        io.write_stdout_line(&format!("format      {}", manifest.format))?;
        io.write_stdout_line(&format!("version     {}", manifest.version))?;
        io.write_stdout_line(&format!(
            "encrypted   {}",
            if hdr.encrypted { "yes" } else { "no" }
        ))?;
        io.write_stdout_line(&printable(&format!("created     {}", manifest.created_at)))?;
        if let Some(ref fp) = manifest.source.signing_fingerprint {
            io.write_stdout_line(&printable(&format!("fingerprint {fp}")))?;
        }
        io.write_stdout_line(&format!(
            "summary     {} tables, {} rows, {} blobs ({})",
            manifest.summary.table_count,
            manifest.summary.row_count,
            manifest.summary.blob_count,
            format_bytes(manifest.summary.blob_bytes),
        ))?;
        return Ok(());
    }

    let cred = resolve_credential(env, global, io)?;
    confirm_restore_overwrite(
        manifest.source.signing_fingerprint.as_deref(),
        &cred.derived.signing_fingerprint,
        hdr.encrypted,
        global.target.as_str(),
        force,
        io,
    )?;

    let mut store = open_account_store(env, global, &cred)?;
    let now_iso = env.clock.now_iso();
    let trust_domain = resolve_api_origin(global).to_owned();
    let restore_opts = RestoreLocalBackupOptions {
        password: password.as_deref().map(String::as_str),
        trust_domain: Some(&trust_domain),
        now_iso: &now_iso,
    };
    let (db, blobs) = store.split_mut();
    let restore_res = restore_local_backup_from_source(
        db,
        blobs,
        &crypto,
        &env.clock,
        &archive_source,
        &restore_opts,
    );
    store.close_now();
    let result = restore_res?;

    io.write_stdout_line(&printable(&format!(
        "Restored {} ({} tables, {} rows, {} blobs, {} FTS5 indexes rebuilt).",
        archive_path.display(),
        result.manifest.summary.table_count,
        result.manifest.summary.row_count,
        result.restored_blob_count,
        result.rebuilt_fts_tables,
    )))?;
    Ok(())
}

fn confirm_restore_overwrite<I: CliIo>(
    backup_fp: Option<&str>,
    target_fp: &str,
    encrypted: bool,
    target_name: &str,
    force: bool,
    io: &mut I,
) -> Result<(), CliError> {
    let mismatch = backup_fp.is_some_and(|fp| fp != target_fp);
    if mismatch {
        let src_short = backup_fp.map_or_else(|| "unknown".to_owned(), short_fingerprint);
        let dst_short = short_fingerprint(target_fp);
        if !force {
            return Err(CliError::Runtime(printable(&format!(
                "backup belongs to identity {src_short}, not {dst_short}; pass --force to restore it into this identity's local store anyway"
            ))));
        }
        io.write_stderr_line(&printable(&format!(
            "Warning: restoring backup from identity {src_short} into {dst_short} (--force)."
        )))?;
    }
    if backup_fp.is_none() {
        io.write_stderr_line(
            "Warning: this backup does not record a source identity fingerprint.",
        )?;
    }
    if !encrypted {
        io.write_stderr_line(
            "Warning: this backup is not encrypted. Anyone with the file could read or modify its contents.",
        )?;
    }
    if force {
        return Ok(());
    }
    io.write_stderr_line(&printable(&format!(
        "This will replace the local database for {target_name} identity {}.",
        short_fingerprint(target_fp)
    )))?;
    let answer = io.read_line("Type yes to replace this identity's local data: ")?;
    if !answer.trim().eq_ignore_ascii_case("yes") {
        return Err(CliError::Runtime("restore cancelled".to_owned()));
    }
    Ok(())
}
