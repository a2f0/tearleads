//! Standalone native Rust `tearleads` binary entrypoint.

mod args;
mod args_types;
mod cmd_account;
mod cmd_backup;
mod cmd_backup_io;
mod cmd_fs;
mod cmd_identity;
mod cmd_storage;
mod error;
mod io_ctx;
mod runner;

#[cfg(test)]
mod args_tests;
#[cfg(test)]
mod cli_backup_fs_tests;
#[cfg(test)]
mod cli_backup_stream_tests;
#[cfg(test)]
mod cli_fs_tests;
#[cfg(test)]
mod cli_tests;
#[cfg(test)]
mod test_support;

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
    let mut env = CliEnv {
        key_store: RecoveryKeyStore::new(OsKeychain),
        http_factory: NativeHttpFactory,
        data_dir,
        clock: NativeClock,
        rng: NativeRng,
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
