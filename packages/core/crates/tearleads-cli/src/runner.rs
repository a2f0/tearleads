//! Command dispatcher and production HTTP transport factory for `tearleads`.

use tearleads_host::http_port::{NativeHttpConfig, NativeHttpPort};
use tearleads_host::keychain::KeychainBackend;

use crate::args::{Command, parse_cli_args};
use crate::cmd_account::{run_ls, run_orgs, run_whoami};
use crate::cmd_backup::{BackupCommandOptions, BackupSourceMode, run_backup, run_restore};
use crate::cmd_fs::run_fs;
use crate::cmd_identity::{run_identities, run_login, run_logout, run_switch};
use crate::cmd_keepass_export::{KeepassCommandArgs, run_export_keepass};
use crate::cmd_keepass_restore::run_restore_keepass;
use crate::cmd_matrix_secrets::{run_export_matrix_secrets, run_restore_matrix_secrets};
use crate::cmd_register::run_register;
use crate::cmd_seed::run_seed;
use crate::cmd_seed_refusals::{
    RefusalsRemoteMode, SeedSyncRefusalsOptions, run_seed_sync_refusals,
};
use crate::cmd_storage::run_storage;
use crate::cmd_verify_seed::run_verify_seed;
use crate::error::CliError;
use crate::io_ctx::{CliEnv, CliIo, HttpPortFactory};
use crate::provenance::{run_attribution, run_history, run_provenance};
use crate::trace::Tracer;
use crate::transparency::run_transparency;

/// Canonical CLI help text.
pub(crate) const USAGE: &str = "\
Usage: tearleads <command> [--env production|staging|development] [--identity <id>] [--org <id>] [--trace]
       tearleads register|whoami|orgs|ls|backup|seed|restore-keepass|restore-matrix-secrets --ephemeral
       tearleads <online-command> --key-stdin [--api-url <origin>]

Identity & Keychain:
  login [--label <label>]              Authenticate a 24-word recovery key and save it
  register [--label <label>] [--accept-terms]
                                       Create an account for a recovery key and save it
  identities                           List saved identities for --env
  switch <identity>                    Switch active identity by label or fingerprint prefix
  logout [<identity> | --all]          Remove saved identity and clear local store(s)

Online Account & Backup:
  whoami                               Show target, label, user, fingerprint, and organization
  orgs                                 List organization memberships
  ls [--org <id>] [--offline]          Sync and list container tree (or cached with --offline)
  backup [output-file] [--offline] [--org <id>] [--no-blobs] [--no-password] [--force]
  restore <file.tbu> [--inspect] [--force]
  storage path|status|clear            Inspect or clear encrypted local stores

Import & Export (Matrix Secrets & KeePass):
  restore-matrix-secrets <dir> [--name <folder>]
  export-matrix-secrets <dir> [--name <folder>]
  restore-keepass <file.kdbx> [--name <folder>] [--key-file <path>]
  export-keepass <file.kdbx> [--name <folder>] [--key-file <path>]

Seeding & Verification:
  seed [--roster [--accept-terms]] [--dataset-dir <dir>]
                                       Import pinned Continuity dataset into personal root
  verify-seed [--dataset-dir <dir>]    Discover and verify Continuity fixtures from empty store
  seed-sync-refusals [output-file] [--no-password] [--force] [--skip-remote] [--accept-terms]
                                       Seed remote + local sync-refusal fixtures and export .tbu

Virtual Filesystem:
  fs ls [path]                         List directory entries in local encrypted store
  fs stat <path>                       Show POSIX metadata attributes for a VFS node
  fs cat <path>                        Stream projected note/env/json or attachment bytes
  fs tree [path]                       Print recursive VFS tree
  fs export <vfs-path> <dest-dir>      Export VFS subtree safely (0700/0600, no overwrite)
  fs update-note <folder> <file.md>    Update existing server-bound note from stdin

Provenance & History:
  attribution <target> [--offline] [--json]
                                       Show verified provenance for a folder, document, or blob
  history verify <doc> [--json]        Stream and cryptographically verify full document history
  provenance export <doc> -o <file.tlproof> [--trust-manifest <path>] [--force] [--json]
                                       Export strict-witnessed .tlproof v1 bundle for a document
  provenance verify <bundle.tlproof> [--trust-manifest <path>] [--json]
                                       Offline-verify a .tlproof v1 bundle (no network/keychain)
  transparency verify-manifest [--trust-manifest <path>] [--json]
                                       Offline-validate a transparency trust manifest
  transparency pins [--json]           Inspect local durable transparency log pins
  transparency audit [--trust-manifest <path>] [--json]
                                       Audit pinned transparency logs against live API routes

Flags:
  --ephemeral                          Use an in-memory store and leave nothing on disk
  --trace                              Print timestamped phase and HTTP timing traces to stderr
                                       (also enabled by TEARLEADS_TRACE=1)";

/// Production [`HttpPortFactory`] backed by [`NativeHttpPort`] (`ureq` + OS-native TLS).
#[derive(Debug, Default, Clone, Copy)]
pub(crate) struct NativeHttpFactory;

impl HttpPortFactory for NativeHttpFactory {
    type Port = NativeHttpPort;

    fn create(&self, api_origin: &str) -> Result<Self::Port, CliError> {
        let cfg = NativeHttpConfig::new(api_origin)?;
        Ok(NativeHttpPort::new(cfg)?)
    }
}

/// Parses `args` (excluding binary name) and executes the selected CLI command.
pub(crate) fn run_cli<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    args: &[String],
    env: &mut CliEnv<K, F>,
    io: &mut I,
) -> Result<(), CliError> {
    let parsed = parse_cli_args(args)?;
    match parsed.command {
        Command::Help => {
            io.write_stdout_line(USAGE)?;
            return Ok(());
        }
        Command::Version => {
            io.write_stdout_line(&format!("tearleads {}", env!("CARGO_PKG_VERSION")))?;
            return Ok(());
        }
        _ => {}
    }

    let trace_enabled = parsed.global.trace || env.trace_by_default;
    let live_writer = if trace_enabled {
        io.live_stderr_writer()
    } else {
        None
    };
    let tracer = Tracer::for_io(trace_enabled, live_writer);

    let result = dispatch_command(parsed.command, &parsed.global, env, &tracer, io);
    tracer.summary();
    tracer.flush(io);
    result
}

fn dispatch_command<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    command: Command,
    global: &crate::args::GlobalOptions,
    env: &mut CliEnv<K, F>,
    tracer: &Tracer,
    io: &mut I,
) -> Result<(), CliError> {
    match command {
        Command::Help | Command::Version => Ok(()),
        Command::Login { label } => run_login(env, global, label.as_deref(), tracer, io),
        Command::Register {
            label,
            accept_terms,
        } => run_register(env, global, label.as_deref(), accept_terms, tracer, io),
        Command::Identities => run_identities(env, global, io),
        Command::Switch { selector } => run_switch(env, global, &selector, io),
        Command::Logout { selector, all } => run_logout(env, global, selector.as_deref(), all, io),
        Command::Whoami => run_whoami(env, global, tracer, io),
        Command::Orgs => run_orgs(env, global, tracer, io),
        Command::Ls { offline } => run_ls(env, global, offline, tracer, io),
        Command::Backup {
            output,
            offline,
            no_blobs,
            no_password,
            force,
        } => run_backup(
            env,
            global,
            &BackupCommandOptions {
                output,
                source_mode: if offline {
                    BackupSourceMode::Offline
                } else {
                    BackupSourceMode::Online
                },
                no_blobs,
                no_password,
                force,
            },
            tracer,
            io,
        ),
        Command::Restore {
            archive,
            inspect,
            force,
        } => run_restore(env, global, &archive, inspect, force, tracer, io),
        Command::Storage(action) => run_storage(env, global, action, io),
        Command::Fs(sub) => run_fs(env, global, &sub, io),
        Command::Attribution {
            target,
            offline,
            json,
        } => run_attribution(env, global, &target, offline, json, tracer, io),
        Command::History(sub) => run_history(env, global, &sub, tracer, io),
        Command::Provenance(sub) => run_provenance(env, global, &sub, tracer, io),
        Command::Transparency(sub) => run_transparency(env, global, &sub, tracer, io),
        other => dispatch_data_command(other, global, env, tracer, io),
    }
}

fn dispatch_data_command<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    command: Command,
    global: &crate::args::GlobalOptions,
    env: &mut CliEnv<K, F>,
    tracer: &Tracer,
    io: &mut I,
) -> Result<(), CliError> {
    match command {
        Command::RestoreMatrixSecrets { directory, name } => {
            run_restore_matrix_secrets(env, global, &directory, name.as_deref(), tracer, io)
        }
        Command::ExportMatrixSecrets { directory, name } => {
            run_export_matrix_secrets(env, global, &directory, name.as_deref(), tracer, io)
        }
        Command::RestoreKeepass {
            file,
            name,
            key_file,
        } => run_restore_keepass(
            env,
            global,
            &KeepassCommandArgs {
                file: &file,
                folder_name_override: name.as_deref(),
                key_file_path: key_file.as_deref(),
            },
            tracer,
            io,
        ),
        Command::ExportKeepass {
            file,
            name,
            key_file,
        } => run_export_keepass(
            env,
            global,
            &KeepassCommandArgs {
                file: &file,
                folder_name_override: name.as_deref(),
                key_file_path: key_file.as_deref(),
            },
            tracer,
            io,
        ),
        Command::Seed {
            roster,
            accept_terms,
            dataset_dir,
        } => run_seed(
            env,
            global,
            roster,
            accept_terms,
            dataset_dir.as_deref(),
            tracer,
            io,
        ),
        Command::VerifySeed { dataset_dir } => {
            run_verify_seed(env, global, dataset_dir.as_deref(), tracer, io)
        }
        Command::SeedSyncRefusals {
            output,
            no_password,
            force,
            skip_remote,
            accept_terms,
        } => run_seed_sync_refusals(
            env,
            global,
            &SeedSyncRefusalsOptions {
                output,
                no_password,
                force,
                remote: if skip_remote {
                    RefusalsRemoteMode::Skip
                } else {
                    RefusalsRemoteMode::Seed { accept_terms }
                },
            },
            tracer,
            io,
        ),
        Command::Help
        | Command::Version
        | Command::Login { .. }
        | Command::Register { .. }
        | Command::Identities
        | Command::Switch { .. }
        | Command::Logout { .. }
        | Command::Whoami
        | Command::Orgs
        | Command::Ls { .. }
        | Command::Backup { .. }
        | Command::Restore { .. }
        | Command::Storage(_)
        | Command::Fs(_)
        | Command::Attribution { .. }
        | Command::History(_)
        | Command::Provenance(_)
        | Command::Transparency(_) => Err(CliError::Runtime(
            "internal error: command routed to wrong dispatcher".to_owned(),
        )),
    }
}
