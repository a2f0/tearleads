//! Sync-refusals fixture seeder command
//! (`tearleads seed-sync-refusals [output-file] [--no-password] [--force] [--skip-remote] [--accept-terms]`).

use std::path::{Path, PathBuf};

use tearleads_client::ports::ClockPort;
use tearleads_engine::backup::pipeline::export_local_backup_to_sink;
use tearleads_engine::backup::{
    BackupSourceMetadata, ExportLocalBackupOptions, ExportLocalBackupStreamResult,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::seed::refusals::{SeedSyncRefusalsLocalInput, seed_sync_refusals_local};
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::{NativeClock, NativeRng};
use tearleads_host::keychain::KeychainBackend;

use crate::args::GlobalOptions;
use crate::cmd_backup::resolve_backup_password;
use crate::cmd_backup_io::{
    FileBackupSink, TempArchiveGuard, commit_temp_archive, create_private_temp_file,
    resolve_backup_destination,
};
use crate::cmd_seed_refusals_remote::{
    RefusalsSeedTarget, RemoteRefusalFixturesParams, resolve_skipped_remote_target,
    seed_remote_refusal_fixtures,
};
use crate::error::CliError;
use crate::io_ctx::{
    CliEnv, CliIo, DerivedIdentity, HttpPortFactory, format_bytes, printable, resolve_api_origin,
    resolve_credential,
};
use crate::online_sync::{OnlineSyncMode, OnlineSyncParams, sync_account_online};
use crate::seed_registrar::with_factory_session;
use crate::sync_transfer::{ResolvePersonalAccountParams, resolve_personal_account};
use crate::trace::Tracer;

/// Whether remote refusal fixtures should be seeded before exporting the local archive.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RefusalsRemoteMode {
    Seed { accept_terms: bool },
    Skip,
}

/// Options for [`run_seed_sync_refusals`].
#[derive(Debug, Clone)]
pub(crate) struct SeedSyncRefusalsOptions {
    pub(crate) output: Option<PathBuf>,
    pub(crate) no_password: bool,
    pub(crate) force: bool,
    pub(crate) remote: RefusalsRemoteMode,
}

/// `tearleads seed-sync-refusals [output-file] [--no-password] [--force] [--skip-remote] [--accept-terms]`.
///
/// Always uses an ephemeral in-memory store (leaving local CLI storage
/// untouched): optionally seeds live remote refusal fixtures + derived
/// read-only collaborator share, syncs account state without blobs, populates
/// the 16 deterministic local SQLite refusal/recovery fixtures, and exports a
/// `.tbu` v19 backup archive.
///
/// # Errors
/// Returns [`CliError`] on stdin conflict, missing Trash container, declined
/// legal terms, sync/API failure, or archive write error.
pub(crate) fn run_seed_sync_refusals<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &mut CliEnv<K, F>,
    global: &GlobalOptions,
    opts: &SeedSyncRefusalsOptions,
    tracer: &Tracer,
    io: &mut I,
) -> Result<(), CliError> {
    if global.key_stdin && !opts.no_password && !io.stdin_is_terminal() {
        return Err(CliError::Runtime(
            "seed-sync-refusals --key-stdin reads the recovery key and then the backup password, so it needs a terminal: piped stdin carries only one of them."
                .to_owned(),
        ));
    }

    let cred = resolve_credential(env, global, io)?;
    let now_ms = i64::try_from(env.clock.now_ms()).unwrap_or(i64::MAX);
    let now_iso = env.clock.now_iso();
    let default_name = default_refusals_backup_file_name(&now_iso);
    let dest = resolve_backup_destination(opts.output.as_deref(), &default_name, opts.force)?;
    let password = resolve_backup_password(opts.no_password, io)?;
    let (temp_path, temp_file) = create_private_temp_file(&dest)?;
    let mut temp_guard = TempArchiveGuard::new(temp_path.clone());
    let mut sink = FileBackupSink::new(temp_file);

    let api_origin = resolve_api_origin(env, global).to_owned();
    let expected_uid = cred.saved.as_ref().map(|s| s.user_id.clone());
    let mut store = NativeAccountStore::open_ephemeral(
        global.target,
        &cred.derived.signing_fingerprint,
        now_ms,
    )?;
    let local_target = match run_refusals_online_phase(
        &mut store,
        &env.http_factory,
        &RefusalsOnlinePhaseParams {
            global,
            remote: opts.remote,
            derived: &cred.derived,
            expected_uid: expected_uid.as_deref(),
            api_origin: &api_origin,
            now_iso: &now_iso,
        },
        tracer,
        io,
    ) {
        Ok(t) => t,
        Err(err) => {
            store.close_now();
            return Err(err);
        }
    };

    let (fixture_count, exported) = seed_local_and_export_refusals(
        &mut store,
        env.clock,
        &mut env.rng,
        &RefusalsLocalExportParams {
            local_target: &local_target,
            derived: &cred.derived,
            password: password.as_deref().map(String::as_str),
            now_iso: &now_iso,
        },
        &mut sink,
        tracer,
    )?;
    sink.sync_and_close()?;
    commit_temp_archive(&temp_path, &dest, opts.force)?;
    temp_guard.disarm();

    report_seed_sync_refusals(
        &dest,
        password.is_some(),
        fixture_count,
        local_target.placed_in_root,
        matches!(opts.remote, RefusalsRemoteMode::Seed { .. }),
        &exported,
        io,
    )
}

struct RefusalsOnlinePhaseParams<'a> {
    global: &'a GlobalOptions,
    remote: RefusalsRemoteMode,
    derived: &'a DerivedIdentity,
    expected_uid: Option<&'a str>,
    api_origin: &'a str,
    now_iso: &'a str,
}

fn run_refusals_online_phase<F: HttpPortFactory, I: CliIo>(
    store: &mut NativeAccountStore,
    http_factory: &F,
    params: &RefusalsOnlinePhaseParams<'_>,
    tracer: &Tracer,
    io: &mut I,
) -> Result<RefusalsSeedTarget, CliError> {
    let target_env = params.global.target;
    let requested_org = params.global.org.as_deref();
    with_factory_session(
        http_factory,
        params.api_origin,
        params.derived,
        params.expected_uid,
        tracer,
        io,
        |client, auth, rng, inner_io| {
            let mut account = resolve_personal_account(
                store,
                client,
                rng,
                ResolvePersonalAccountParams::new(
                    auth,
                    params.derived,
                    requested_org,
                    "seed-sync-refusals",
                    params.now_iso,
                ),
                tracer,
            )?;
            let local_target = match params.remote {
                RefusalsRemoteMode::Skip => resolve_skipped_remote_target(
                    &account,
                    &params.derived.keys.signing_secret_key,
                )?,
                RefusalsRemoteMode::Seed { accept_terms } => seed_remote_refusal_fixtures(
                    store,
                    client,
                    rng,
                    http_factory,
                    &mut account,
                    &RemoteRefusalFixturesParams {
                        target_env,
                        api_origin: params.api_origin,
                        derived: params.derived,
                        accept_terms,
                        now_iso: params.now_iso,
                        tracer,
                    },
                    inner_io,
                )?,
            };
            let _ = sync_account_online(
                store,
                client,
                rng,
                &OnlineSyncParams {
                    user_id: &auth.session.user_id,
                    derived: params.derived,
                    requested_org_id: requested_org,
                    mode: OnlineSyncMode::FullBackup {
                        include_blobs: false,
                    },
                    now_iso: params.now_iso,
                },
                tracer,
            )?;
            Ok(local_target)
        },
    )
}

struct RefusalsLocalExportParams<'a> {
    local_target: &'a RefusalsSeedTarget,
    derived: &'a DerivedIdentity,
    password: Option<&'a str>,
    now_iso: &'a str,
}

fn seed_local_and_export_refusals(
    store: &mut NativeAccountStore,
    clock: NativeClock,
    rng: &mut NativeRng,
    params: &RefusalsLocalExportParams<'_>,
    sink: &mut FileBackupSink,
    tracer: &Tracer,
) -> Result<(usize, ExportLocalBackupStreamResult), CliError> {
    let local_res = tracer.span("seed local sync refusals", || {
        seed_sync_refusals_local(
            store.db_mut(),
            &clock,
            &SeedSyncRefusalsLocalInput {
                organization_id: &params.local_target.organization_id,
                root_id: &params.local_target.root_id,
                target_folder_id: &params.local_target.target_folder_id,
                signing_private_key: &params.derived.keys.signing_secret_key,
                include_local_sync_notice: false,
            },
        )
        .map_err(CliError::from)
    });
    let local_summary = match local_res {
        Ok(s) => s,
        Err(err) => {
            store.close_now();
            return Err(err);
        }
    };

    let crypto = PureRustBulkCrypto;
    let export_opts = ExportLocalBackupOptions {
        password: params.password,
        kdf_iterations: None,
        include_blobs: false,
        created_at: params.now_iso,
        source: BackupSourceMetadata {
            database_id: None,
            signing_fingerprint: Some(params.derived.signing_fingerprint.clone()),
            user_agent: Some(format!("tearleads-cli/{}", env!("CARGO_PKG_VERSION"))),
        },
    };
    let export_res = tracer.span("export .tbu archive", || {
        let (db, blobs) = store.split_mut();
        export_local_backup_to_sink(db, blobs, &crypto, rng, &export_opts, sink)
            .map_err(CliError::from)
    });
    store.close_now();
    Ok((local_summary.fixture_count, export_res?))
}

fn default_refusals_backup_file_name(now_iso: &str) -> String {
    let trimmed = now_iso
        .split_once('.')
        .map_or(now_iso, |(head, _)| head)
        .trim_end_matches('Z');
    let stamp = trimmed.replace(':', "-");
    format!("tearleads-sync-refusals-{stamp}Z.tbu")
}

fn report_seed_sync_refusals<I: CliIo>(
    dest: &Path,
    encrypted: bool,
    fixture_count: usize,
    placed_in_root: bool,
    seeded_remote: bool,
    exported: &ExportLocalBackupStreamResult,
    io: &mut I,
) -> Result<(), CliError> {
    let mode = if encrypted {
        "encrypted"
    } else {
        "unencrypted"
    };
    if !encrypted {
        io.write_stderr_line(
            "Warning: this sync-refusals archive is not encrypted (--no-password).",
        )?;
    }
    let remote_line = if seeded_remote {
        "Seeded remote refusal fixtures: Sync Refusals folder + guide, Trash note + folder, and Read-Only Shared Refusals."
    } else if placed_in_root {
        "Skipped remote refusal fixtures (--skip-remote); no Sync Refusals folder existed, so local fixtures were placed under your personal root."
    } else {
        "Skipped remote refusal fixtures (--skip-remote); synced existing account state before seeding local refusals."
    };
    io.write_stdout_line(remote_line)?;
    io.write_stdout_line(&printable(&format!(
        "Seeded {fixture_count} local refusal/recovery fixtures and saved .tbu archive to {} ({mode}).",
        dest.display()
    )))?;
    io.write_stdout_line(&printable(&format!(
        "Summary: {} ({}, {} tables, {} rows, {} blobs).",
        dest.display(),
        format_bytes(exported.bytes_written),
        exported.manifest.summary.table_count,
        exported.manifest.summary.row_count,
        exported.manifest.summary.blob_count,
    )))?;
    io.write_stdout_line(
        "Restore this archive in Identity Manager -> Local Data -> Restore Backup to inspect Explorer, Outgoing, Recovery, Document Info, Sync Status, and System Monitor.",
    )?;
    io.write_stdout_line(
        "Note: local_sync_notices is device-local and omitted from .tbu backups; move a deeply nested folder past the depth limit while online to trigger a live notice.",
    )?;
    Ok(())
}
