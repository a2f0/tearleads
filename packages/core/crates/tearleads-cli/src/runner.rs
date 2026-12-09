//! Command dispatcher and production HTTP transport factory for `tearleads`.

use tearleads_host::http_port::{NativeHttpConfig, NativeHttpPort};
use tearleads_host::keychain::KeychainBackend;

use crate::args::{Command, parse_cli_args};
use crate::cmd_account::{run_ls, run_orgs, run_whoami};
use crate::cmd_backup::{BackupCommandOptions, run_backup, run_restore};
use crate::cmd_fs::run_fs;
use crate::cmd_identity::{run_identities, run_login, run_logout, run_switch};
use crate::cmd_storage::run_storage;
use crate::error::CliError;
use crate::io_ctx::{CliEnv, CliIo, HttpPortFactory};

/// Canonical CLI help text.
pub(crate) const USAGE: &str = "\
Usage: tearleads <command> [--env production|staging|development] [--identity <id>]
       tearleads whoami|orgs --key-stdin [--api-url <origin>]

Identity & Keychain:
  login [--label <label>]              Authenticate a 24-word recovery key and save it
  identities                           List saved identities for --env
  switch <identity>                    Switch active identity by label or fingerprint prefix
  logout [<identity> | --all]          Clear local store(s) and remove saved identity

Online Account:
  whoami                               Show signed-in user, fingerprint, and organization
  orgs                                 List organization memberships

Local Encrypted Store:
  ls [--org <id>]                      List cached container tree from local store
  backup [output-file] [--no-blobs] [--no-password] [--force]
  restore <file.tbu> [--inspect] [--force]
  storage path|status|clear            Inspect or clear encrypted local stores

Virtual Filesystem:
  fs ls [path]                         List directory entries in local encrypted store
  fs stat <path>                       Show POSIX metadata attributes for a VFS node
  fs cat <path>                        Stream projected note/env/json or attachment bytes
  fs tree [path]                       Print recursive VFS tree
  fs export <vfs-path> <dest-dir>      Export VFS subtree safely (0700/0600, no overwrite)
  fs update-note <folder> <file.md>    Update existing server-bound note from stdin";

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
            Ok(())
        }
        Command::Version => {
            io.write_stdout_line(&format!("tearleads {}", env!("CARGO_PKG_VERSION")))?;
            Ok(())
        }
        Command::Login { label } => run_login(env, &parsed.global, label.as_deref(), io),
        Command::Identities => run_identities(env, &parsed.global, io),
        Command::Switch { selector } => run_switch(env, &parsed.global, &selector, io),
        Command::Logout { selector, all } => {
            run_logout(env, &parsed.global, selector.as_deref(), all, io)
        }
        Command::Whoami => run_whoami(env, &parsed.global, io),
        Command::Orgs => run_orgs(env, &parsed.global, io),
        Command::Ls => run_ls(env, &parsed.global, io),
        Command::Backup {
            output,
            no_blobs,
            no_password,
            force,
        } => run_backup(
            env,
            &parsed.global,
            &BackupCommandOptions {
                output,
                no_blobs,
                no_password,
                force,
            },
            io,
        ),
        Command::Restore {
            archive,
            inspect,
            force,
        } => run_restore(env, &parsed.global, &archive, inspect, force, io),
        Command::Storage(action) => run_storage(env, &parsed.global, action, io),
        Command::Fs(sub) => run_fs(env, &parsed.global, &sub, io),
    }
}
