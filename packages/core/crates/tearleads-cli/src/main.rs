//! Standalone native Rust `tearleads` binary entrypoint.

mod args;
mod args_types;
mod args_validate;
mod cmd_account;
mod cmd_backup;
mod cmd_backup_io;
mod cmd_fs;
mod cmd_identity;
mod cmd_keepass_export;
mod cmd_keepass_restore;
mod cmd_matrix_secrets;
mod cmd_register;
mod cmd_seed;
mod cmd_seed_additions;
mod cmd_seed_additions_doc;
mod cmd_seed_delegated_grants;
mod cmd_seed_delegated_session;
mod cmd_seed_external_shares;
mod cmd_seed_refusals;
mod cmd_seed_refusals_remote;
mod cmd_seed_report;
mod cmd_seed_roster;
mod cmd_seed_v9;
mod cmd_storage;
mod cmd_verify_seed;
mod cmd_verify_seed_content;
mod error;
mod io_ctx;
mod io_format;
mod keepass;
mod online_sync;
mod online_sync_containers;
mod online_sync_doc_lanes;
mod online_sync_false_deletions;
mod online_sync_keys;
mod online_sync_lanes;
mod online_sync_orgs;
mod online_sync_policy;
mod online_sync_refusals;
mod provenance;
mod recovery;
mod runner;
mod secrets;
mod seed_assets;
mod seed_registrar;
mod sync_transfer;
mod sync_transfer_doc_create;
mod sync_transfer_doc_read;
mod sync_transfer_folders;
mod trace;
mod trace_http;
mod transparency;

#[cfg(test)]
mod args_tests;
#[cfg(test)]
mod cli_backup_damaged_item_tests;
#[cfg(test)]
mod cli_backup_fs_tests;
#[cfg(test)]
mod cli_backup_stream_tests;
#[cfg(test)]
mod cli_false_deletion_tests;
#[cfg(test)]
mod cli_fs_tests;
#[cfg(test)]
mod cli_live_keepass_auth_tests;
#[cfg(test)]
mod cli_live_seed_persistence_tests;
#[cfg(test)]
mod cli_online_sync_failure_tests;
#[cfg(test)]
mod cli_online_sync_tests;
#[cfg(test)]
mod cli_tests;
#[cfg(test)]
mod cli_transfer_edge_tests;
#[cfg(test)]
mod cli_transfer_mock_server;
#[cfg(test)]
mod cli_transfer_mock_state;
#[cfg(test)]
mod cli_transfer_mock_write;
#[cfg(test)]
mod cli_transfer_tests;
#[cfg(test)]
mod cmd_register_mock_server;
#[cfg(test)]
mod cmd_register_tests;
#[cfg(test)]
mod cmd_seed_contacts_slot_tests;
#[cfg(test)]
mod cmd_seed_tests;
#[cfg(test)]
mod cmd_seed_v10_tests;
#[cfg(test)]
mod cmd_seed_v9_pull_tests;
#[cfg(test)]
mod cmd_seed_v9_tests;
#[cfg(test)]
mod keepass_compat_tests;
#[cfg(test)]
mod keepass_map_tests;
#[cfg(test)]
mod keepass_tests;
#[cfg(test)]
mod online_sync_doc_lanes_tests;
#[cfg(test)]
mod online_sync_keys_org_tests;
#[cfg(test)]
mod online_sync_keys_tests;
#[cfg(test)]
mod online_sync_lanes_tests;
#[cfg(test)]
mod online_sync_mock_attachments;
#[cfg(test)]
mod online_sync_mock_crypto;
#[cfg(test)]
mod online_sync_mock_docs;
#[cfg(test)]
mod online_sync_mock_policy;
#[cfg(test)]
mod online_sync_mock_server;
#[cfg(test)]
mod online_sync_orgs_tests;
#[cfg(test)]
mod online_sync_purged_tests;
#[cfg(test)]
mod online_sync_refusals_tests;
#[cfg(test)]
mod secrets_tests;
#[cfg(test)]
mod test_support;
#[cfg(test)]
mod trace_tests;

use std::io::{self, BufRead, IsTerminal, Write};
use std::process::ExitCode;

use tearleads_host::clock_rng::{NativeClock, NativeRng};
use tearleads_host::disk_paths::resolve_data_dir;
use tearleads_host::identity_store::RecoveryKeyStore;
use tearleads_host::keychain::OsKeychain;
use zeroize::Zeroizing;

use crate::error::CliError;
#[cfg(unix)]
use crate::io_ctx::EchoOffGuard;
use crate::io_ctx::{
    CliEnv, CliIo, MAX_SECRET_BYTES, format_cli_error, printable, read_bounded_secret,
    read_bounded_utf8,
};
use crate::runner::{NativeHttpFactory, run_cli};
use crate::trace::TraceLineWriter;

struct StdCliIo;

impl CliIo for StdCliIo {
    fn write_stdout_bytes(&mut self, bytes: &[u8]) -> Result<(), io::Error> {
        let mut out = io::stdout().lock();
        out.write_all(bytes)?;
        out.flush()
    }

    fn write_stderr_line(&mut self, line: &str) -> Result<(), io::Error> {
        let mut err = io::stderr().lock();
        err.write_all(line.as_bytes())?;
        err.write_all(b"\n")?;
        err.flush()
    }

    fn read_secret(&mut self, prompt: &str) -> Result<Zeroizing<String>, CliError> {
        let interactive = io::stdin().is_terminal();
        if interactive {
            let mut err = io::stderr().lock();
            err.write_all(prompt.as_bytes())?;
            err.flush()?;
        }
        #[cfg(unix)]
        let _echo_guard = interactive.then(EchoOffGuard::disable_stdin);

        let result = read_bounded_secret(io::stdin().lock(), MAX_SECRET_BYTES);
        if interactive {
            let mut err = io::stderr().lock();
            let _ = err.write_all(b"\n");
            let _ = err.flush();
        }
        result
    }

    fn read_line(&mut self, prompt: &str) -> Result<String, CliError> {
        if io::stdin().is_terminal() {
            let mut err = io::stderr().lock();
            err.write_all(prompt.as_bytes())?;
            err.flush()?;
        }
        let mut line = String::new();
        let bytes_read = io::stdin().lock().read_line(&mut line)?;
        if bytes_read == 0 {
            return Err(CliError::Runtime(
                "unexpected end of input while reading response".to_owned(),
            ));
        }
        Ok(line.trim_end_matches(['\r', '\n']).to_owned())
    }

    fn read_stdin_to_string(&mut self, max_bytes: usize) -> Result<String, CliError> {
        read_bounded_utf8(io::stdin().lock(), max_bytes)
    }

    fn stdin_is_terminal(&self) -> bool {
        io::stdin().is_terminal()
    }

    fn live_stderr_writer(&self) -> Option<TraceLineWriter> {
        Some(Box::new(|line: &str| {
            let mut err = io::stderr().lock();
            let _ = err.write_all(line.as_bytes());
            let _ = err.write_all(b"\n");
            let _ = err.flush();
        }))
    }
}

fn main() -> ExitCode {
    let mut io = StdCliIo;
    let mut args = Vec::new();
    for raw in std::env::args_os().skip(1) {
        let Ok(arg) = raw.into_string() else {
            let _ = io.write_stderr_line("command-line argument contains invalid UTF-8");
            return ExitCode::from(2);
        };
        args.push(arg);
    }
    let data_dir = match resolve_data_dir() {
        Ok(dir) => Some(dir),
        Err(err) => {
            if std::env::var_os("TEARLEADS_DATA_DIR").is_some() {
                let _ = io.write_stderr_line(&printable(&err.to_string()));
                return ExitCode::from(2);
            }
            None
        }
    };
    let trace_by_default = std::env::var_os("TEARLEADS_TRACE").is_some_and(|v| v == "1");
    let mut env = CliEnv {
        key_store: RecoveryKeyStore::new(OsKeychain),
        http_factory: NativeHttpFactory,
        data_dir,
        clock: NativeClock,
        rng: NativeRng,
        trace_by_default,
    };
    match run_cli(&args, &mut env, &mut io) {
        Ok(()) => ExitCode::SUCCESS,
        Err(CliError::Io(ref err)) if err.kind() == io::ErrorKind::BrokenPipe => ExitCode::SUCCESS,
        Err(err) => {
            let _ = io.write_stderr_line(&format_cli_error(&err));
            ExitCode::from(err.exit_code())
        }
    }
}
