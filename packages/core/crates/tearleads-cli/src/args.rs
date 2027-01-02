//! Zero-dependency typed argument parser for the native `tearleads` CLI.

use std::path::PathBuf;

use tearleads_host::targets::{TargetName, validate_api_origin};

pub(crate) use crate::args_types::{
    Command, FsCommand, GlobalOptions, HistoryCommand, ParsedCli, ProvenanceCommand, StorageAction,
    TransparencyCommand,
};
use crate::args_validate::{validate_flag_scoping, validate_global_combinations};
use crate::error::CliError;

pub(crate) const FLAG_ALL: u16 = 1 << 0;
pub(crate) const FLAG_NO_BLOBS: u16 = 1 << 1;
pub(crate) const FLAG_NO_PASSWORD: u16 = 1 << 2;
pub(crate) const FLAG_FORCE: u16 = 1 << 3;
pub(crate) const FLAG_INSPECT: u16 = 1 << 4;
const FLAG_HELP: u16 = 1 << 5;
const FLAG_VERSION: u16 = 1 << 6;
pub(crate) const FLAG_ENV_SET: u16 = 1 << 7;
pub(crate) const FLAG_OFFLINE: u16 = 1 << 8;
pub(crate) const FLAG_ACCEPT_TERMS: u16 = 1 << 9;
pub(crate) const FLAG_ROSTER: u16 = 1 << 10;
pub(crate) const FLAG_SKIP_REMOTE: u16 = 1 << 11;
pub(crate) const FLAG_JSON: u16 = 1 << 12;

pub(crate) struct FlagValues {
    pub(crate) global: GlobalOptions,
    pub(crate) label: Option<String>,
    pub(crate) name: Option<String>,
    pub(crate) key_file: Option<PathBuf>,
    pub(crate) dataset_dir: Option<PathBuf>,
    pub(crate) output: Option<PathBuf>,
    pub(crate) trust_manifest: Option<PathBuf>,
    pub(crate) bits: u16,
    pub(crate) positionals: Vec<String>,
}

impl FlagValues {
    pub(crate) const fn has(&self, flag: u16) -> bool {
        (self.bits & flag) != 0
    }

    fn has_any_non_meta_flag(&self) -> bool {
        let non_meta_bits = self.bits & !(FLAG_HELP | FLAG_VERSION);
        non_meta_bits != 0
            || self.label.is_some()
            || self.name.is_some()
            || self.key_file.is_some()
            || self.dataset_dir.is_some()
            || self.output.is_some()
            || self.trust_manifest.is_some()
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
            return Err(CliError::usage("--help cannot be combined with --version"));
        }
        return Ok(ParsedCli {
            global: parsed.global,
            command: Command::Help,
        });
    }
    if parsed.has(FLAG_VERSION) {
        if !parsed.positionals.is_empty() || parsed.has_any_non_meta_flag() {
            return Err(CliError::usage(
                "--version cannot be combined with a subcommand or extra flags",
            ));
        }
        return Ok(ParsedCli {
            global: parsed.global,
            command: Command::Version,
        });
    }
    if parsed.positionals.is_empty() {
        return Err(CliError::usage(
            "missing command (run `tearleads --help` for usage)",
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
        name: None,
        key_file: None,
        dataset_dir: None,
        output: None,
        trust_manifest: None,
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
        if let Some((flag, inline_val)) = arg.strip_prefix("--").and_then(|s| s.split_once('=')) {
            apply_value_flag(&mut out, &format!("--{flag}"), inline_val)?;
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
            "--accept-terms" => out.bits |= FLAG_ACCEPT_TERMS,
            "--roster" => out.bits |= FLAG_ROSTER,
            "--skip-remote" => out.bits |= FLAG_SKIP_REMOTE,
            "--json" => out.bits |= FLAG_JSON,
            "--env" | "--identity" | "--api-url" | "--org" | "--label" | "--name"
            | "--key-file" | "--dataset-dir" | "-o" | "--output" | "--trust-manifest" => {
                let raw = take_value(args, &mut idx, arg)?;
                apply_value_flag(&mut out, arg, &raw)?;
            }
            other if other.starts_with('-') && other != "-" => {
                return Err(CliError::usage(format!("unknown flag '{other}'")));
            }
            _ => out.positionals.push(arg.clone()),
        }
    }
    Ok(out)
}

fn apply_value_flag(out: &mut FlagValues, flag: &str, raw: &str) -> Result<(), CliError> {
    match flag {
        "--env" => {
            out.global.target =
                TargetName::parse(raw).map_err(|e| CliError::Usage(e.to_string()))?;
            out.bits |= FLAG_ENV_SET;
        }
        "--identity" => out.global.identity = Some(non_blank_flag(flag, raw)?),
        "--api-url" => {
            let valid = validate_api_origin(raw).map_err(|e| CliError::Usage(e.to_string()))?;
            out.global.api_url = Some(valid);
        }
        "--org" => out.global.org = Some(non_blank_flag(flag, raw)?),
        "--label" => out.label = Some(raw.to_owned()),
        "--name" => out.name = Some(non_blank_flag(flag, raw)?),
        "--key-file" => out.key_file = Some(non_empty_path_flag(flag, raw)?),
        "--dataset-dir" => out.dataset_dir = Some(non_empty_path_flag(flag, raw)?),
        "-o" | "--output" => out.output = Some(non_empty_path_flag(flag, raw)?),
        "--trust-manifest" => out.trust_manifest = Some(non_empty_path_flag(flag, raw)?),
        other => return Err(CliError::usage(format!("unknown flag '{other}'"))),
    }
    Ok(())
}

fn non_blank_flag(flag: &str, raw: &str) -> Result<String, CliError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(CliError::usage(format!("{flag} cannot be empty")));
    }
    Ok(trimmed.to_owned())
}

fn non_empty_path_flag(flag: &str, raw: &str) -> Result<PathBuf, CliError> {
    if raw.is_empty() {
        return Err(CliError::usage(format!("{flag} cannot be empty")));
    }
    Ok(PathBuf::from(raw))
}

fn take_value(args: &[String], idx: &mut usize, flag: &str) -> Result<String, CliError> {
    let Some(val) = args.get(*idx) else {
        return Err(CliError::usage(format!("{flag} requires a value")));
    };
    if val.starts_with('-') {
        return Err(CliError::usage(format!(
            "{flag} requires a value (got flag '{val}')"
        )));
    }
    *idx += 1;
    Ok(val.clone())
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
        "register" => {
            expect_max_args("register", rest, 0)?;
            Ok(Command::Register {
                label: p.label.clone(),
                accept_terms: p.has(FLAG_ACCEPT_TERMS),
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
                return Err(CliError::usage(
                    "logout --all does not accept an identity argument",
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
        "restore-matrix-secrets"
        | "export-matrix-secrets"
        | "restore-keepass"
        | "export-keepass" => build_transfer_command(cmd, rest, p),
        "seed" | "verify-seed" | "seed-sync-refusals" => build_seed_command(cmd, rest, p),
        "storage" => build_storage_command(rest),
        "fs" => build_fs_command(rest),
        "attribution" | "history" | "provenance" => {
            crate::provenance::build_provenance_command(cmd, rest, p)
        }
        "transparency" => crate::transparency::build_transparency_command(rest, p),
        other => Err(CliError::usage(format!(
            "unknown command '{other}' (run `tearleads --help` for usage)"
        ))),
    }
}

fn build_seed_command(cmd: &str, rest: &[String], p: &FlagValues) -> Result<Command, CliError> {
    match cmd {
        "seed" => {
            expect_max_args("seed", rest, 0)?;
            Ok(Command::Seed {
                roster: p.has(FLAG_ROSTER),
                accept_terms: p.has(FLAG_ACCEPT_TERMS),
                dataset_dir: p.dataset_dir.clone(),
            })
        }
        "verify-seed" => {
            expect_max_args("verify-seed", rest, 0)?;
            Ok(Command::VerifySeed {
                dataset_dir: p.dataset_dir.clone(),
            })
        }
        "seed-sync-refusals" => {
            expect_max_args("seed-sync-refusals", rest, 1)?;
            Ok(Command::SeedSyncRefusals {
                output: rest.first().map(PathBuf::from),
                no_password: p.has(FLAG_NO_PASSWORD),
                force: p.has(FLAG_FORCE),
                skip_remote: p.has(FLAG_SKIP_REMOTE),
                accept_terms: p.has(FLAG_ACCEPT_TERMS),
            })
        }
        _ => Err(CliError::usage(format!("unknown command '{cmd}'"))),
    }
}

fn build_transfer_command(cmd: &str, rest: &[String], p: &FlagValues) -> Result<Command, CliError> {
    let path = |placeholder| expect_non_empty_path(cmd, rest, placeholder).map(PathBuf::from);
    let (name, key_file) = (p.name.clone(), p.key_file.clone());
    Ok(match cmd {
        "restore-matrix-secrets" => Command::RestoreMatrixSecrets {
            directory: path("<dir>")?,
            name,
        },
        "export-matrix-secrets" => Command::ExportMatrixSecrets {
            directory: path("<dir>")?,
            name,
        },
        "restore-keepass" => Command::RestoreKeepass {
            file: path("<file.kdbx>")?,
            name,
            key_file,
        },
        "export-keepass" => Command::ExportKeepass {
            file: path("<file.kdbx>")?,
            name,
            key_file,
        },
        _ => return Err(CliError::usage(format!("unknown command '{cmd}'"))),
    })
}

fn build_storage_command(rest: &[String]) -> Result<Command, CliError> {
    let action = expect_one_arg("storage", rest, "path|status|clear")?;
    let parsed = match action.as_str() {
        "path" => StorageAction::Path,
        "status" => StorageAction::Status,
        "clear" => StorageAction::Clear,
        other => {
            return Err(CliError::usage(format!(
                "unknown storage action '{other}' (expected path, status, or clear)"
            )));
        }
    };
    Ok(Command::Storage(parsed))
}

fn build_fs_command(rest: &[String]) -> Result<Command, CliError> {
    let Some(sub) = rest.first().map(String::as_str) else {
        return Err(CliError::usage(
            "fs requires a subcommand: ls, stat, cat, tree, export, or update-note",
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
                return Err(CliError::usage("fs export requires <vfs-path> <dest-dir>"));
            }
            let vfs_path = tail.first().cloned().unwrap_or_default();
            let dest_dir = PathBuf::from(tail.get(1).cloned().unwrap_or_default());
            Ok(Command::Fs(FsCommand::Export { vfs_path, dest_dir }))
        }
        "update-note" => {
            if tail.len() != 2 {
                return Err(CliError::usage(
                    "fs update-note requires <folder-path> <file-name>",
                ));
            }
            let folder_path = tail.first().cloned().unwrap_or_default();
            let file_name = tail.get(1).cloned().unwrap_or_default();
            Ok(Command::Fs(FsCommand::UpdateNote {
                folder_path,
                file_name,
            }))
        }
        other => Err(CliError::usage(format!(
            "unknown fs subcommand '{other}' (expected ls, stat, cat, tree, export, or update-note)"
        ))),
    }
}

pub(crate) fn expect_max_args(name: &str, args: &[String], max: usize) -> Result<(), CliError> {
    if args.len() > max {
        return Err(CliError::usage(format!(
            "{name} accepts at most {max} positional argument(s)"
        )));
    }
    Ok(())
}

pub(crate) fn expect_one_arg(
    name: &str,
    args: &[String],
    placeholder: &str,
) -> Result<String, CliError> {
    match args {
        [only] => Ok(only.clone()),
        [] => Err(CliError::usage(format!("{name} requires {placeholder}"))),
        _ => Err(CliError::usage(format!(
            "{name} accepts only one argument ({placeholder})"
        ))),
    }
}

fn expect_non_empty_path(
    name: &str,
    args: &[String],
    placeholder: &str,
) -> Result<String, CliError> {
    let path = expect_one_arg(name, args, placeholder)?;
    if path.is_empty() {
        return Err(CliError::usage(format!(
            "{name} requires {placeholder}; got an empty path"
        )));
    }
    Ok(path)
}
