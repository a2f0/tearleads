//! Native `.tbu` v19 backup export and verified restore/inspect commands
//! over `tearleads-engine::backup` and `NativeAccountStore`.

use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::path::{Component, Path, PathBuf};

use tearleads_client::backup::header::parse_backup_file_header;
use tearleads_client::ports::RngPort;
use tearleads_engine::backup::decoder::inspect_backup_manifest;
use tearleads_engine::backup::pipeline::{export_local_backup, restore_local_backup};
use tearleads_engine::backup::{
    BackupSourceMetadata, ExportLocalBackupOptions, RestoreLocalBackupOptions,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::hex_lower;
use tearleads_host::clock_rng::NativeRng;
use tearleads_host::keychain::KeychainBackend;
use zeroize::Zeroizing;

use crate::args::GlobalOptions;
use crate::error::CliError;
use crate::io_ctx::{
    CliEnv, CliIo, HttpPortFactory, format_bytes, open_account_store, printable,
    resolve_api_origin, resolve_credential, short_fingerprint,
};

/// Maximum `.tbu` archive size supported symmetrically by `backup` and `restore`
/// while using the in-memory codec (256 MiB; incremental streaming I/O lands in Stage 4B).
pub(crate) const MAX_ARCHIVE_BYTES: u64 = 256 * 1024 * 1024;

/// Verifies that an archive byte length fits within `limit` bytes.
pub(crate) fn check_archive_size(len: u64, limit: u64) -> Result<(), CliError> {
    if len > limit {
        return Err(CliError::Runtime(format!(
            "backup archive ({}) exceeds maximum supported size ({})",
            format_bytes(len),
            format_bytes(limit)
        )));
    }
    Ok(())
}

/// Options for [`run_backup`].
#[derive(Debug, Clone)]
pub(crate) struct BackupCommandOptions {
    /// Explicit destination file path (defaults to manifest filename in cwd).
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

    let mut store = open_account_store(env, global, &cred)?;
    let now_iso = env.clock.now_iso();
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
    let exported = export_local_backup(db, blobs, &crypto, &mut env.rng, &export_opts)?;
    store.close_now();
    check_archive_size(
        u64::try_from(exported.bytes.len()).unwrap_or(u64::MAX),
        MAX_ARCHIVE_BYTES,
    )?;

    let dest = if let Some(ref explicit) = opts.output {
        explicit.clone()
    } else {
        validate_bare_filename(&exported.file_name)?;
        PathBuf::from(&exported.file_name)
    };
    write_archive_atomically(&dest, &exported.bytes, opts.force)?;

    if opts.no_password {
        io.write_stderr_line("Warning: this backup archive is not encrypted (--no-password).")?;
    }
    if exported.manifest.summary.row_count == 0 {
        io.write_stderr_line("Warning: local store had 0 rows; wrote an empty backup archive.")?;
    }
    io.write_stdout_line(&printable(&format!(
        "Wrote {} ({}, {} tables, {} rows, {} blobs).",
        dest.display(),
        format_bytes(u64::try_from(exported.bytes.len()).unwrap_or(u64::MAX)),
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

    let archive_bytes = read_regular_archive_file(archive_path)?;
    let header = parse_backup_file_header(&archive_bytes)
        .map_err(tearleads_engine::backup::EngineBackupError::from)?;
    let password: Option<Zeroizing<String>> = if header.encrypted {
        Some(io.read_secret("Restore password: ")?)
    } else {
        None
    };

    let crypto = PureRustBulkCrypto;
    let (hdr, manifest) = inspect_backup_manifest(
        &crypto,
        &archive_bytes,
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
    let result = restore_local_backup(
        db,
        blobs,
        &crypto,
        &env.clock,
        &archive_bytes,
        &restore_opts,
    )?;
    store.close_now();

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

fn validate_bare_filename(name: &str) -> Result<(), CliError> {
    let mut components = Path::new(name).components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(_)), None) if !name.is_empty() => Ok(()),
        _ => Err(CliError::Runtime(format!(
            "refusing unsafe generated backup filename '{name}'"
        ))),
    }
}

fn read_regular_archive_file(path: &Path) -> Result<Vec<u8>, CliError> {
    read_regular_archive_file_with_limit(path, MAX_ARCHIVE_BYTES)
}

pub(crate) fn read_regular_archive_file_with_limit(
    path: &Path,
    max_bytes: u64,
) -> Result<Vec<u8>, CliError> {
    let meta = fs::symlink_metadata(path)?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(CliError::Runtime(format!(
            "refusing non-regular backup archive path {}",
            path.display()
        )));
    }
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = opts.open(path)?;
    let opened_meta = file.metadata()?;
    if !opened_meta.is_file() {
        return Err(CliError::Runtime(
            "backup archive handle is not a regular file".to_owned(),
        ));
    }
    check_archive_size(opened_meta.len(), max_bytes)?;
    let mut bytes = Vec::new();
    let _ = file
        .take(max_bytes.saturating_add(1))
        .read_to_end(&mut bytes)?;
    check_archive_size(u64::try_from(bytes.len()).unwrap_or(u64::MAX), max_bytes)?;
    Ok(bytes)
}

fn write_archive_atomically(dest: &Path, bytes: &[u8], force: bool) -> Result<(), CliError> {
    match fs::symlink_metadata(dest) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(CliError::Runtime(format!(
                    "refusing to write backup over non-regular path {}",
                    dest.display()
                )));
            }
            if !force {
                return Err(CliError::Runtime(format!(
                    "{} already exists; pass --force to overwrite",
                    dest.display()
                )));
            }
        }
        Err(err) if err.kind() == ErrorKind::NotFound => {}
        Err(err) => return Err(CliError::Io(err)),
    }
    let parent = dest
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let mut rand = [0_u8; 12];
    let mut rng = NativeRng;
    rng.fill_bytes(&mut rand)
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    let file_name = dest
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| CliError::Runtime("invalid backup destination filename".to_owned()))?;
    let temp = parent.join(format!("{file_name}.tmp.{}", hex_lower(&rand)));

    let res = (|| -> Result<(), std::io::Error> {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&temp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        if force {
            fs::rename(&temp, dest)?;
        } else {
            // Prefer atomic non-clobbering hard link; fall back to atomic create_new
            // on filesystems without hard-link support (e.g. FAT32/exFAT/SMB).
            match fs::hard_link(&temp, dest) {
                Ok(()) => {
                    let _ = fs::remove_file(&temp);
                }
                Err(err)
                    if matches!(
                        err.kind(),
                        ErrorKind::Unsupported | ErrorKind::PermissionDenied
                    ) =>
                {
                    let mut direct = OpenOptions::new();
                    direct.write(true).create_new(true);
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::OpenOptionsExt;
                        direct.mode(0o600);
                    }
                    let mut dest_file = direct.open(dest)?;
                    if let Err(write_err) = dest_file
                        .write_all(bytes)
                        .and_then(|()| dest_file.sync_all())
                    {
                        drop(dest_file);
                        let _ = fs::remove_file(dest);
                        return Err(write_err);
                    }
                    let _ = fs::remove_file(&temp);
                }
                Err(err) => return Err(err),
            }
        }
        Ok(())
    })();
    if let Err(err) = res {
        let _ = fs::remove_file(&temp);
        if err.kind() == ErrorKind::AlreadyExists {
            return Err(CliError::Runtime(format!(
                "{} already exists; pass --force to overwrite",
                dest.display()
            )));
        }
        return Err(CliError::Io(err));
    }
    if let Ok(dir) = File::open(parent) {
        let _ = dir.sync_all();
    }
    Ok(())
}
