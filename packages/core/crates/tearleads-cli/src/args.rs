//! Zero-dependency typed argument parser for the native `tearleads` CLI.

use std::path::PathBuf;

use tearleads_host::targets::{TargetName, validate_api_origin};

pub(crate) use crate::args_types::{Command, FsCommand, GlobalOptions, ParsedCli, StorageAction};
use crate::error::CliError;

const FLAG_ALL: u16 = 1 << 0;
const FLAG_NO_BLOBS: u16 = 1 << 1;
const FLAG_NO_PASSWORD: u16 = 1 << 2;
const FLAG_FORCE: u16 = 1 << 3;
const FLAG_INSPECT: u16 = 1 << 4;
const FLAG_HELP: u16 = 1 << 5;
const FLAG_VERSION: u16 = 1 << 6;
const FLAG_ENV_SET: u16 = 1 << 7;
const FLAG_OFFLINE: u16 = 1 << 8;

struct FlagValues {
    global: GlobalOptions,
    label: Option<String>,
    bits: u16,
    positionals: Vec<String>,
}

impl FlagValues {
    const fn has(&self, flag: u16) -> bool {
        (self.bits & flag) != 0
    }

    fn has_any_non_meta_flag(&self) -> bool {
        let non_meta_bits = self.bits & !(FLAG_HELP | FLAG_VERSION);
        non_meta_bits != 0
            || self.label.is_some()
            || self.global.identity.is_some()
            || self.global.api_url.is_some()
            || self.global.key_stdin
            || self.global.ephemeral
            || self.global.trace
            || self.global.org.is_some()
    }
}

/// Parses `argv` (excluding `argv[0]`) into a validated [`ParsedCli`].
///
/// # Errors
/// Returns [`CliError::Usage`] on unknown flags, missing flag values, invalid
/// flag combinations, or missing/extra positional arguments.
pub(crate) fn parse_cli_args(args: &[String]) -> Result<ParsedCli, CliError> {
    if args.is_empty() {
        return Ok(ParsedCli {
            global: GlobalOptions::default(),
            command: Command::Help,
        });
    }
    let parsed = collect_flags_and_positionals(args)?;
    if parsed.has(FLAG_HELP) {
        if parsed.has(FLAG_VERSION) {
            return Err(CliError::Usage(
                "--help cannot be combined with --version".to_owned(),
            ));
        }
        return Ok(ParsedCli {
            global: parsed.global,
            command: Command::Help,
        });
    }
    if parsed.has(FLAG_VERSION) {
        if !parsed.positionals.is_empty() || parsed.has_any_non_meta_flag() {
            return Err(CliError::Usage(
                "--version cannot be combined with a subcommand or extra flags".to_owned(),
            ));
        }
        return Ok(ParsedCli {
            global: parsed.global,
            command: Command::Version,
        });
    }
    if parsed.positionals.is_empty() {
        return Err(CliError::Usage(
            "missing command (run `tearleads --help` for usage)".to_owned(),
        ));
    }
    let command = build_command(&parsed)?;
    validate_flag_scoping(&parsed, &command)?;
    validate_global_combinations(&parsed)?;
    Ok(ParsedCli {
        global: parsed.global,
        command,
    })
}

fn collect_flags_and_positionals(args: &[String]) -> Result<FlagValues, CliError> {
    let mut out = FlagValues {
        global: GlobalOptions::default(),
        label: None,
        bits: 0,
        positionals: Vec::new(),
    };
    let mut idx = 0_usize;
    let mut after_double_dash = false;
    while let Some(arg) = args.get(idx) {
        idx += 1;
        if after_double_dash {
            out.positionals.push(arg.clone());
            continue;
        }
        match arg.as_str() {
            "--" => after_double_dash = true,
            "-h" | "--help" => out.bits |= FLAG_HELP,
            "-V" | "--version" => out.bits |= FLAG_VERSION,
            "--key-stdin" => out.global.key_stdin = true,
            "--ephemeral" => out.global.ephemeral = true,
            "--trace" => out.global.trace = true,
            "--offline" => out.bits |= FLAG_OFFLINE,
            "--all" => out.bits |= FLAG_ALL,
            "--no-blobs" => out.bits |= FLAG_NO_BLOBS,
            "--no-password" => out.bits |= FLAG_NO_PASSWORD,
            "--force" => out.bits |= FLAG_FORCE,
            "--inspect" => out.bits |= FLAG_INSPECT,
            "--env" => {
                let raw = take_value(args, &mut idx, "--env")?;
                out.global.target =
                    TargetName::parse(&raw).map_err(|e| CliError::Usage(e.to_string()))?;
                out.bits |= FLAG_ENV_SET;
            }
            "--identity" => {
                let val = take_value(args, &mut idx, "--identity")?;
                let trimmed = val.trim();
                if trimmed.is_empty() {
                    return Err(CliError::Usage("--identity cannot be empty".to_owned()));
                }
                out.global.identity = Some(trimmed.to_owned());
            }
            "--api-url" => {
                let raw = take_value(args, &mut idx, "--api-url")?;
                let valid =
                    validate_api_origin(&raw).map_err(|e| CliError::Usage(e.to_string()))?;
                out.global.api_url = Some(valid);
            }
            "--org" => {
                let val = take_value(args, &mut idx, "--org")?;
                let trimmed = val.trim();
                if trimmed.is_empty() {
                    return Err(CliError::Usage("--org cannot be empty".to_owned()));
                }
                out.global.org = Some(trimmed.to_owned());
            }
            "--label" => out.label = Some(take_value(args, &mut idx, "--label")?),
            other if other.starts_with('-') && other != "-" => {
                return Err(CliError::Usage(format!("unknown flag '{other}'")));
            }
            _ => out.positionals.push(arg.clone()),
        }
    }
    Ok(out)
}

fn take_value(args: &[String], idx: &mut usize, flag: &str) -> Result<String, CliError> {
    let Some(val) = args.get(*idx) else {
        return Err(CliError::Usage(format!("{flag} requires a value")));
    };
    if val.starts_with('-') {
        return Err(CliError::Usage(format!(
            "{flag} requires a value (got flag '{val}')"
        )));
    }
    *idx += 1;
    Ok(val.clone())
}

fn validate_global_combinations(p: &FlagValues) -> Result<(), CliError> {
    if p.global.api_url.is_some() && p.has(FLAG_ENV_SET) {
        return Err(CliError::Usage(
            "--api-url cannot be combined with --env".to_owned(),
        ));
    }
    if p.global.api_url.is_some() && !p.global.key_stdin {
        return Err(CliError::Usage(
            "--api-url requires --key-stdin so saved target keys are never sent to another origin"
                .to_owned(),
        ));
    }
    if p.global.key_stdin && p.global.identity.is_some() {
        return Err(CliError::Usage(
            "--key-stdin cannot be combined with --identity".to_owned(),
        ));
    }
    Ok(())
}

fn build_command(p: &FlagValues) -> Result<Command, CliError> {
    let cmd = p
        .positionals
        .first()
        .map(String::as_str)
        .unwrap_or_default();
    let rest = p.positionals.get(1..).unwrap_or(&[]);
    match cmd {
        "help" => {
            expect_max_args("help", rest, 0)?;
            Ok(Command::Help)
        }
        "version" => {
            expect_max_args("version", rest, 0)?;
            Ok(Command::Version)
        }
        "login" => {
            expect_max_args("login", rest, 0)?;
            Ok(Command::Login {
                label: p.label.clone(),
            })
        }
        "identities" => {
            expect_max_args("identities", rest, 0)?;
            Ok(Command::Identities)
        }
        "switch" => {
            let selector = expect_one_arg("switch", rest, "<identity>")?;
            Ok(Command::Switch { selector })
        }
        "logout" => {
            if p.has(FLAG_ALL) && !rest.is_empty() {
                return Err(CliError::Usage(
                    "logout --all does not accept an identity argument".to_owned(),
                ));
            }
            expect_max_args("logout", rest, 1)?;
            Ok(Command::Logout {
                selector: rest.first().cloned(),
                all: p.has(FLAG_ALL),
            })
        }
        "whoami" => {
            expect_max_args("whoami", rest, 0)?;
            Ok(Command::Whoami)
        }
        "orgs" => {
            expect_max_args("orgs", rest, 0)?;
            Ok(Command::Orgs)
        }
        "ls" => {
            expect_max_args("ls", rest, 0)?;
            Ok(Command::Ls {
                offline: p.has(FLAG_OFFLINE),
            })
        }
        "backup" => {
            expect_max_args("backup", rest, 1)?;
            Ok(Command::Backup {
                output: rest.first().map(PathBuf::from),
                offline: p.has(FLAG_OFFLINE),
                no_blobs: p.has(FLAG_NO_BLOBS),
                no_password: p.has(FLAG_NO_PASSWORD),
                force: p.has(FLAG_FORCE),
            })
        }
        "restore" => {
            let archive = expect_one_arg("restore", rest, "<file.tbu>")?;
            Ok(Command::Restore {
                archive: PathBuf::from(archive),
                inspect: p.has(FLAG_INSPECT),
                force: p.has(FLAG_FORCE),
            })
        }
        "storage" => build_storage_command(rest),
        "fs" => build_fs_command(rest),
        other => Err(CliError::Usage(format!(
            "unknown command '{other}' (run `tearleads --help` for usage)"
        ))),
    }
}

fn build_storage_command(rest: &[String]) -> Result<Command, CliError> {
    let action = expect_one_arg("storage", rest, "path|status|clear")?;
    let parsed = match action.as_str() {
        "path" => StorageAction::Path,
        "status" => StorageAction::Status,
        "clear" => StorageAction::Clear,
        other => {
            return Err(CliError::Usage(format!(
                "unknown storage action '{other}' (expected path, status, or clear)"
            )));
        }
    };
    Ok(Command::Storage(parsed))
}

fn build_fs_command(rest: &[String]) -> Result<Command, CliError> {
    let Some(sub) = rest.first().map(String::as_str) else {
        return Err(CliError::Usage(
            "fs requires a subcommand: ls, stat, cat, tree, export, or update-note".to_owned(),
        ));
    };
    let tail = rest.get(1..).unwrap_or(&[]);
    match sub {
        "ls" => {
            expect_max_args("fs ls", tail, 1)?;
            Ok(Command::Fs(FsCommand::Ls {
                path: tail.first().cloned().unwrap_or_else(|| "/".to_owned()),
            }))
        }
        "stat" => Ok(Command::Fs(FsCommand::Stat {
            path: expect_one_arg("fs stat", tail, "<path>")?,
        })),
        "cat" => Ok(Command::Fs(FsCommand::Cat {
            path: expect_one_arg("fs cat", tail, "<path>")?,
        })),
        "tree" => {
            expect_max_args("fs tree", tail, 1)?;
            Ok(Command::Fs(FsCommand::Tree {
                path: tail.first().cloned().unwrap_or_else(|| "/".to_owned()),
            }))
        }
        "export" => {
            if tail.len() != 2 {
                return Err(CliError::Usage(
                    "fs export requires <vfs-path> <dest-dir>".to_owned(),
                ));
            }
            let vfs_path = tail.first().cloned().unwrap_or_default();
            let dest_dir = PathBuf::from(tail.get(1).cloned().unwrap_or_default());
            Ok(Command::Fs(FsCommand::Export { vfs_path, dest_dir }))
        }
        "update-note" => {
            if tail.len() != 2 {
                return Err(CliError::Usage(
                    "fs update-note requires <folder-path> <file-name>".to_owned(),
                ));
            }
            let folder_path = tail.first().cloned().unwrap_or_default();
            let file_name = tail.get(1).cloned().unwrap_or_default();
            Ok(Command::Fs(FsCommand::UpdateNote {
                folder_path,
                file_name,
            }))
        }
        other => Err(CliError::Usage(format!(
            "unknown fs subcommand '{other}' (expected ls, stat, cat, tree, export, or update-note)"
        ))),
    }
}

fn validate_offline_flag(p: &FlagValues, command: &Command) -> Result<(), CliError> {
    if !p.has(FLAG_OFFLINE) {
        return Ok(());
    }
    if !matches!(command, Command::Backup { .. } | Command::Ls { .. }) {
        return Err(CliError::Usage(
            "--offline is only supported on `backup` and `ls`".to_owned(),
        ));
    }
    if p.global.ephemeral {
        return Err(CliError::Usage(
            "--offline cannot be combined with --ephemeral".to_owned(),
        ));
    }
    if p.global.key_stdin {
        return Err(CliError::Usage(
            "--offline cannot be combined with --key-stdin".to_owned(),
        ));
    }
    if p.global.api_url.is_some() {
        return Err(CliError::Usage(
            "--offline cannot be combined with --api-url".to_owned(),
        ));
    }
    if p.global.org.is_some() && matches!(command, Command::Backup { .. }) {
        return Err(CliError::Usage(
            "--offline cannot be combined with --org on `backup`".to_owned(),
        ));
    }
    Ok(())
}

fn validate_flag_scoping(p: &FlagValues, command: &Command) -> Result<(), CliError> {
    validate_offline_flag(p, command)?;
    if p.global.ephemeral
        && !matches!(
            command,
            Command::Whoami | Command::Orgs | Command::Ls { .. } | Command::Backup { .. }
        )
    {
        return Err(CliError::Usage(
            "--ephemeral is only supported on whoami, orgs, ls, and backup".to_owned(),
        ));
    }
    if p.global.key_stdin
        && !matches!(
            command,
            Command::Whoami | Command::Orgs | Command::Ls { .. } | Command::Backup { .. }
        )
    {
        return Err(CliError::Usage(
            "--key-stdin is only supported on sign-in commands (whoami, orgs, ls, backup)"
                .to_owned(),
        ));
    }
    if p.global.org.is_some() && !matches!(command, Command::Ls { .. } | Command::Backup { .. }) {
        return Err(CliError::Usage(
            "--org is only supported on `ls` and `backup`".to_owned(),
        ));
    }
    if p.label.is_some() && !matches!(command, Command::Login { .. }) {
        return Err(CliError::Usage(
            "--label is only supported on `login`".to_owned(),
        ));
    }
    if p.has(FLAG_ALL) && !matches!(command, Command::Logout { .. }) {
        return Err(CliError::Usage(
            "--all is only supported on `logout`".to_owned(),
        ));
    }
    if (p.has(FLAG_NO_BLOBS) || p.has(FLAG_NO_PASSWORD))
        && !matches!(command, Command::Backup { .. })
    {
        return Err(CliError::Usage(
            "--no-blobs and --no-password are only supported on `backup`".to_owned(),
        ));
    }
    if p.has(FLAG_INSPECT) && !matches!(command, Command::Restore { .. }) {
        return Err(CliError::Usage(
            "--inspect is only supported on `restore`".to_owned(),
        ));
    }
    if p.has(FLAG_FORCE) {
        match command {
            Command::Backup { .. } | Command::Restore { inspect: false, .. } => {}
            Command::Restore { inspect: true, .. } => {
                return Err(CliError::Usage(
                    "--force cannot be combined with `restore --inspect`".to_owned(),
                ));
            }
            _ => {
                return Err(CliError::Usage(
                    "--force is only supported on `backup` and `restore`".to_owned(),
                ));
            }
        }
    }
    if p.global.identity.is_some() {
        match command {
            Command::Whoami
            | Command::Orgs
            | Command::Ls { .. }
            | Command::Backup { .. }
            | Command::Restore { inspect: false, .. }
            | Command::Fs(_)
            | Command::Logout {
                selector: None,
                all: false,
            } => {}
            _ => {
                return Err(CliError::Usage(
                    "--identity is not supported with this command or flag combination".to_owned(),
                ));
            }
        }
    }
    Ok(())
}

fn expect_max_args(name: &str, args: &[String], max: usize) -> Result<(), CliError> {
    if args.len() > max {
        return Err(CliError::Usage(format!(
            "{name} accepts at most {max} positional argument(s)"
        )));
    }
    Ok(())
}

fn expect_one_arg(name: &str, args: &[String], placeholder: &str) -> Result<String, CliError> {
    match args {
        [only] => Ok(only.clone()),
        [] => Err(CliError::Usage(format!("{name} requires {placeholder}"))),
        _ => Err(CliError::Usage(format!(
            "{name} accepts only one argument ({placeholder})"
        ))),
    }
}
