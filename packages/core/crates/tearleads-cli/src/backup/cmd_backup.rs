//! Native streaming `.tbu` v19 backup export and verified restore/inspect
//! commands over `tearleads-engine::backup` and `NativeAccountStore`.

use std::path::{Path, PathBuf};

use tearleads_client::repos::containers::list_all_containers;
use tearleads_engine::backup::codec::create_backup_file_name_from_parts;
use tearleads_engine::backup::decoder::{
    inspect_backup_manifest_from_source, read_backup_file_header_from_source,
};
use tearleads_engine::backup::pipeline::{
    export_local_backup_to_sink, restore_local_backup_from_source,
};
use tearleads_engine::backup::{
    BackupSourceMetadata, ExportLocalBackupOptions, RestoreLocalBackupOptions,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_host::keychain::KeychainBackend;
use zeroize::Zeroizing;

use crate::args::GlobalOptions;
use crate::cmd_backup_io::{
    FileBackupSink, TempArchiveGuard, commit_temp_archive, create_private_temp_file,
    open_regular_archive_source, resolve_backup_destination,
};
use crate::error::CliError;
use crate::io_ctx::{
    CliEnv, CliIo, HttpPortFactory, format_bytes, open_account_store, open_sync_account_store,
    printable, resolve_api_origin, resolve_credential, short_fingerprint,
    with_authenticated_session,
};
use crate::online_sync::{OnlineSyncMode, OnlineSyncParams, sync_account_online};
use crate::online_sync_keys::DOCUMENTS_APP_KIND;
use crate::online_sync_refusals::{
    RefusedSyncItem, format_refused_summary, has_any_documents, report_refused_items,
};
use crate::sync_transfer::plural;
use crate::trace::Tracer;

/// Whether `tearleads backup` syncs online first or exports the local store only.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum BackupSourceMode {
    /// Sign in, sync the account, then export.
    Online,
    /// Export only what is already persisted locally (`--offline`).
    Offline,
}

/// Options for [`run_backup`].
#[derive(Debug, Clone)]
pub(crate) struct BackupCommandOptions {
    /// Explicit destination file or directory path (defaults to manifest filename in cwd).
    pub(crate) output: Option<PathBuf>,
    /// Online sync vs local-only offline export.
    pub(crate) source_mode: BackupSourceMode,
    /// Omit attachment blobs from the `.tbu` archive (and skip blob downloads online).
    pub(crate) no_blobs: bool,
    /// Write an unencrypted `.tbu` archive instead of password-protecting it.
    pub(crate) no_password: bool,
    /// Allow atomically replacing an existing destination file.
    pub(crate) force: bool,
}

/// `tearleads backup [output-file] [--offline] [--org <id>] [--no-blobs] [--no-password] [--force]`.
///
/// By default signs in and syncs the account (containers, metadata, documents,
/// and attachment blobs unless `--no-blobs`) before exporting a `.tbu` v19
/// archive. With `--offline`, exports directly from the persistent local store.
///
/// # Errors
/// Returns [`CliError`] on stdin-conflict, credential, sync, store, backup
/// codec, or atomic file write failure.
pub(crate) fn run_backup<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &mut CliEnv<K, F>,
    global: &GlobalOptions,
    opts: &BackupCommandOptions,
    tracer: &Tracer,
    io: &mut I,
) -> Result<(), CliError> {
    let offline = opts.source_mode == BackupSourceMode::Offline;
    if global.key_stdin && !opts.no_password && !io.stdin_is_terminal() {
        return Err(CliError::Runtime(
            "backup --key-stdin reads the recovery key and then the backup password, so it needs a terminal: piped stdin carries only one of them."
                .to_owned(),
        ));
    }
    if offline && env.data_dir.is_none() {
        return Err(CliError::Runtime(
            "backup --offline requires a local data directory. Set TEARLEADS_DATA_DIR or omit --offline."
                .to_owned(),
        ));
    }

    let cred = resolve_credential(env, global, io)?;
    let now_iso = env.clock.now_iso();
    let default_name = create_backup_file_name_from_parts(
        &now_iso,
        Some(cred.derived.signing_fingerprint.as_str()),
    );
    let dest = resolve_backup_destination(opts.output.as_deref(), &default_name, opts.force)?;
    let password = resolve_backup_password(opts.no_password, io)?;
    let (temp_path, temp_file) = create_private_temp_file(&dest)?;
    let mut temp_guard = TempArchiveGuard::new(temp_path.clone());
    let mut sink = FileBackupSink::new(temp_file);

    let (mut store, sync_notes) =
        open_backup_source_store(env, global, opts, &cred, &now_iso, tracer, io)?;

    if !sync_notes.refused_items.is_empty() {
        let has_any_data = !list_all_containers(store.db_mut())?.is_empty()
            || has_any_documents(store.db_mut(), DOCUMENTS_APP_KIND)?;
        if !has_any_data {
            store.close_now();
            report_refused_items(&sync_notes.refused_items, io)?;
            return Err(CliError::Runtime(format!(
                "backup aborted: every item failed verification; skipped {} refused item(s) ({})",
                sync_notes.refused_items.len(),
                format_refused_summary(&sync_notes.refused_items),
            )));
        }
    }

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
    let export_res = tracer.span("export .tbu archive", || {
        let (db, blobs) = store.split_mut();
        export_local_backup_to_sink(db, blobs, &crypto, &mut env.rng, &export_opts, &mut sink)
            .map_err(CliError::from)
    });
    store.close_now();
    let exported = export_res?;
    sink.sync_and_close()?;
    commit_temp_archive(&temp_path, &dest, opts.force)?;
    temp_guard.disarm();

    report_backup_result(&dest, opts, &exported, &sync_notes, io)?;
    if !sync_notes.refused_items.is_empty() {
        return Err(CliError::Runtime(format!(
            "backup is incomplete: skipped {} refused item(s) ({})",
            sync_notes.refused_items.len(),
            format_refused_summary(&sync_notes.refused_items),
        )));
    }
    Ok(())
}

#[derive(Default)]
struct BackupSyncNotes {
    skipped_paused: Vec<String>,
    refused_items: Vec<RefusedSyncItem>,
}

fn open_backup_source_store<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &mut CliEnv<K, F>,
    global: &GlobalOptions,
    opts: &BackupCommandOptions,
    cred: &crate::io_ctx::LoadedCredential,
    now_iso: &str,
    tracer: &Tracer,
    io: &mut I,
) -> Result<
    (
        tearleads_host::account_store::NativeAccountStore,
        BackupSyncNotes,
    ),
    CliError,
> {
    if opts.source_mode == BackupSourceMode::Offline {
        return Ok((
            open_account_store(env, global, cred)?,
            BackupSyncNotes::default(),
        ));
    }
    let api_origin = resolve_api_origin(env, global).to_owned();
    let expected_uid = cred.saved.as_ref().map(|s| s.user_id.clone());
    let mut store = open_sync_account_store(env, global, cred)?;
    let sync_res = with_authenticated_session(
        env,
        &api_origin,
        &cred.derived,
        expected_uid.as_deref(),
        tracer,
        io,
        |client, auth, rng| {
            sync_account_online(
                &mut store,
                client,
                rng,
                &OnlineSyncParams {
                    user_id: &auth.session.user_id,
                    derived: &cred.derived,
                    requested_org_id: global.org.as_deref(),
                    mode: OnlineSyncMode::PartialBackup {
                        include_blobs: !opts.no_blobs,
                    },
                    now_iso,
                },
                tracer,
            )
        },
    );
    let summary = match sync_res {
        Ok(summary) => summary,
        Err(err) => {
            store.close_now();
            return Err(err);
        }
    };
    tracer.event(&format!(
        "synced {} org(s), {} container(s), {} document(s), {} hydrated blob(s), {} refused item(s)",
        summary.organization_count,
        summary.container_count,
        summary.document_count,
        summary.hydrated_blob_count,
        summary.refused_items.len()
    ));
    Ok((
        store,
        BackupSyncNotes {
            skipped_paused: summary.skipped_paused_organization_ids,
            refused_items: summary.refused_items,
        },
    ))
}

fn report_backup_result<I: CliIo>(
    dest: &Path,
    opts: &BackupCommandOptions,
    exported: &tearleads_engine::backup::ExportLocalBackupStreamResult,
    sync_notes: &BackupSyncNotes,
    io: &mut I,
) -> Result<(), CliError> {
    if opts.no_password {
        io.write_stderr_line("Warning: this backup archive is not encrypted (--no-password).")?;
    }
    if opts.source_mode == BackupSourceMode::Offline && exported.manifest.summary.row_count == 0 {
        io.write_stderr_line("Warning: local store had 0 rows; wrote an empty backup archive.")?;
    }
    let write_prefix = if sync_notes.refused_items.is_empty() {
        "Wrote"
    } else {
        "Wrote incomplete backup"
    };
    io.write_stdout_line(&printable(&format!(
        "{write_prefix} {} ({}, {} tables, {} rows, {} blobs).",
        dest.display(),
        format_bytes(exported.bytes_written),
        exported.manifest.summary.table_count,
        exported.manifest.summary.row_count,
        exported.manifest.summary.blob_count,
    )))?;
    if !sync_notes.skipped_paused.is_empty() {
        io.write_stdout_line(&printable(&format!(
            "Skipped paused organization(s): {}.",
            sync_notes.skipped_paused.join(", "),
        )))?;
    }
    if exported.manifest.summary.missing_blob_count > 0 {
        io.write_stdout_line(if opts.no_blobs {
            "Attachment bytes were omitted (--no-blobs)."
        } else {
            "Some referenced attachments were not available locally and were recorded as missing."
        })?;
    }
    report_refused_items(&sync_notes.refused_items, io)?;
    Ok(())
}

pub(crate) fn resolve_backup_password<I: CliIo>(
    no_password: bool,
    io: &mut I,
) -> Result<Option<Zeroizing<String>>, CliError> {
    if no_password {
        return Ok(None);
    }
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
    Ok(Some(pw))
}

/// `tearleads restore <file.tbu> [--inspect] [--force]`.
///
/// # Errors
/// Returns [`CliError`] on symlink refusal, wrong password, tampered archive,
/// cross-identity refusal without `--force`, security-anchor/purge conflict
/// refusal, or missing confirmation.
pub(crate) fn run_restore<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &mut CliEnv<K, F>,
    global: &GlobalOptions,
    archive_path: &Path,
    inspect_only: bool,
    force: bool,
    tracer: &Tracer,
    io: &mut I,
) -> Result<(), CliError> {
    if !inspect_only && !force && !io.stdin_is_terminal() {
        return Err(CliError::Usage(
            "restore replaces the active identity's local store; pass --force to confirm"
                .to_owned(),
        ));
    }

    let archive_source = open_regular_archive_source(archive_path)?;
    let header = read_backup_file_header_from_source(&archive_source)?;
    let password: Option<Zeroizing<String>> = if header.encrypted {
        Some(io.read_secret("Restore password: ")?)
    } else {
        None
    };

    let crypto = PureRustBulkCrypto;
    let (hdr, manifest) = tracer.span("inspect .tbu archive", || {
        inspect_backup_manifest_from_source(
            &crypto,
            &archive_source,
            password.as_deref().map(String::as_str),
        )
        .map_err(CliError::from)
    })?;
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
    let trust_domain = resolve_api_origin(env, global).to_owned();
    let restore_opts = RestoreLocalBackupOptions {
        password: password.as_deref().map(String::as_str),
        trust_domain: Some(&trust_domain),
        now_iso: &now_iso,
    };
    let restore_res = tracer.span("restore .tbu archive", || {
        let (db, blobs) = store.split_mut();
        restore_local_backup_from_source(
            db,
            blobs,
            &crypto,
            &mut env.rng,
            &env.clock,
            &archive_source,
            &restore_opts,
        )
        .map_err(CliError::from)
    });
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
    if result.dropped_move_count > 0 {
        io.write_stdout_line(&format!(
            "Left out {} not sent before the backup.",
            plural(
                result.dropped_move_count,
                "move or link",
                Some("moves or links")
            )
        ))?;
    }
    if result.dropped_file_count > 0 {
        io.write_stdout_line(&format!(
            "Left out {} not uploaded before the backup, which does not have the content.",
            plural(result.dropped_file_count, "attachment", None)
        ))?;
    }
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
