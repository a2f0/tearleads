use std::path::PathBuf;

use tearleads_host::targets::TargetName;

use crate::args::{Command, FsCommand, StorageAction, parse_cli_args};
use crate::error::CliError;

fn s(items: &[&str]) -> Vec<String> {
    items.iter().map(|v| (*v).to_owned()).collect()
}

fn assert_usage_err(args: &[&str], needle: &str) {
    let err = parse_cli_args(&s(args)).err();
    assert!(
        matches!(err, Some(CliError::Usage(_))),
        "expected Usage error for {args:?}, got {err:?}"
    );
    if let Some(e) = err {
        assert_eq!(e.exit_code(), 2);
        assert!(
            e.to_string().contains(needle),
            "expected error containing {needle:?}, got: {e}"
        );
    }
}

#[test]
fn parses_help_and_version_flags() -> Result<(), CliError> {
    assert_eq!(parse_cli_args(&s(&[]))?.command, Command::Help);
    assert_eq!(parse_cli_args(&s(&["--help"]))?.command, Command::Help);
    assert_eq!(parse_cli_args(&s(&["-h"]))?.command, Command::Help);
    assert_eq!(parse_cli_args(&s(&["help"]))?.command, Command::Help);
    assert_eq!(
        parse_cli_args(&s(&["--version"]))?.command,
        Command::Version
    );
    assert_eq!(parse_cli_args(&s(&["-V"]))?.command, Command::Version);
    assert_eq!(parse_cli_args(&s(&["version"]))?.command, Command::Version);
    assert_usage_err(&["--version", "whoami"], "--version cannot be combined");
    assert_usage_err(&["--version", "--force"], "--version cannot be combined");
    assert_usage_err(
        &["--version", "--env", "staging"],
        "--version cannot be combined",
    );
    assert_usage_err(&["--force"], "missing command");
    assert_usage_err(&["--org", "o1"], "missing command");
    assert_usage_err(&["help", "whoami"], "help accepts at most 0");
    assert_usage_err(&["help", "--force"], "--force is only supported");
    Ok(())
}

#[test]
fn parses_identity_and_online_commands() -> Result<(), CliError> {
    let login = parse_cli_args(&s(&["login", "--label", "work", "--env", "staging"]))?;
    assert_eq!(login.global.target, TargetName::Staging);
    assert_eq!(
        login.command,
        Command::Login {
            label: Some("work".to_owned())
        }
    );

    let ids = parse_cli_args(&s(&["identities", "--env", "development"]))?;
    assert_eq!(ids.global.target, TargetName::Development);
    assert_eq!(ids.command, Command::Identities);

    let sw = parse_cli_args(&s(&["switch", "work"]))?;
    assert_eq!(
        sw.command,
        Command::Switch {
            selector: "work".to_owned()
        }
    );

    let lo = parse_cli_args(&s(&["logout", "--all"]))?;
    assert_eq!(
        lo.command,
        Command::Logout {
            selector: None,
            all: true
        }
    );

    let who = parse_cli_args(&s(&[
        "whoami",
        "--key-stdin",
        "--api-url",
        "http://127.0.0.1:4123/",
    ]))?;
    assert!(who.global.key_stdin);
    assert_eq!(who.global.api_url.as_deref(), Some("http://127.0.0.1:4123"));
    assert_eq!(who.command, Command::Whoami);

    let orgs = parse_cli_args(&s(&["orgs", "--identity", "abcd"]))?;
    assert_eq!(orgs.global.identity.as_deref(), Some("abcd"));
    assert_eq!(orgs.command, Command::Orgs);
    Ok(())
}

#[test]
fn parses_local_store_backup_restore_storage_and_fs_commands() -> Result<(), CliError> {
    let ls = parse_cli_args(&s(&["ls", "--org", "org-1"]))?;
    assert_eq!(ls.global.org.as_deref(), Some("org-1"));
    assert_eq!(ls.command, Command::Ls { offline: false });

    let ls_off = parse_cli_args(&s(&["ls", "--offline", "--org", "org-1"]))?;
    assert_eq!(ls_off.command, Command::Ls { offline: true });

    let ls_ephemeral = parse_cli_args(&s(&["ls", "--ephemeral", "--trace", "--key-stdin"]))?;
    assert!(ls_ephemeral.global.ephemeral);
    assert!(ls_ephemeral.global.trace);
    assert!(ls_ephemeral.global.key_stdin);
    assert_eq!(ls_ephemeral.command, Command::Ls { offline: false });

    let bk = parse_cli_args(&s(&[
        "backup",
        "--org",
        "org-1",
        "--ephemeral",
        "--trace",
        "--key-stdin",
        "--no-blobs",
        "--no-password",
        "--force",
        "--",
        "-archive.tbu",
    ]))?;
    assert!(bk.global.ephemeral);
    assert!(bk.global.trace);
    assert!(bk.global.key_stdin);
    assert_eq!(bk.global.org.as_deref(), Some("org-1"));
    assert_eq!(
        bk.command,
        Command::Backup {
            output: Some(PathBuf::from("-archive.tbu")),
            offline: false,
            no_blobs: true,
            no_password: true,
            force: true,
        }
    );

    let bk_off = parse_cli_args(&s(&["backup", "snap.tbu", "--offline"]))?;
    assert_eq!(
        bk_off.command,
        Command::Backup {
            output: Some(PathBuf::from("snap.tbu")),
            offline: true,
            no_blobs: false,
            no_password: false,
            force: false,
        }
    );

    let inspect = parse_cli_args(&s(&["restore", "snap.tbu", "--inspect"]))?;
    assert_eq!(
        inspect.command,
        Command::Restore {
            archive: PathBuf::from("snap.tbu"),
            inspect: true,
            force: false,
        }
    );

    let st = parse_cli_args(&s(&["storage", "status"]))?;
    assert_eq!(st.command, Command::Storage(StorageAction::Status));

    assert_eq!(
        parse_cli_args(&s(&["fs", "ls"]))?.command,
        Command::Fs(FsCommand::Ls {
            path: "/".to_owned()
        })
    );
    assert_eq!(
        parse_cli_args(&s(&["fs", "stat", "/Projects/Plan.md"]))?.command,
        Command::Fs(FsCommand::Stat {
            path: "/Projects/Plan.md".to_owned()
        })
    );
    assert_eq!(
        parse_cli_args(&s(&["fs", "cat", "/Projects/Plan.md"]))?.command,
        Command::Fs(FsCommand::Cat {
            path: "/Projects/Plan.md".to_owned()
        })
    );
    assert_eq!(
        parse_cli_args(&s(&["fs", "tree", "/Projects"]))?.command,
        Command::Fs(FsCommand::Tree {
            path: "/Projects".to_owned()
        })
    );
    assert_eq!(
        parse_cli_args(&s(&["fs", "export", "/Projects", "/tmp/out"]))?.command,
        Command::Fs(FsCommand::Export {
            vfs_path: "/Projects".to_owned(),
            dest_dir: PathBuf::from("/tmp/out"),
        })
    );
    assert_eq!(
        parse_cli_args(&s(&["fs", "update-note", "/Projects", "Plan.md"]))?.command,
        Command::Fs(FsCommand::UpdateNote {
            folder_path: "/Projects".to_owned(),
            file_name: "Plan.md".to_owned(),
        })
    );
    Ok(())
}

#[test]
fn rejects_unsafe_and_misscoped_flag_combinations() {
    assert_usage_err(
        &["whoami", "--api-url", "https://api.example.com"],
        "requires --key-stdin",
    );
    assert_usage_err(
        &[
            "whoami",
            "--key-stdin",
            "--api-url",
            "http://evil.example.com",
        ],
        "plain http://",
    );
    assert_usage_err(
        &["whoami", "--key-stdin", "--identity", "work"],
        "cannot be combined",
    );
    assert_usage_err(
        &["login", "--key-stdin"],
        "--key-stdin is only supported on online commands (register, whoami, orgs, ls, backup, attribution, history, provenance export, transparency audit, seed, verify-seed, seed-sync-refusals, restore-keepass, export-keepass, restore-matrix-secrets, export-matrix-secrets)",
    );
    assert_usage_err(
        &["fs", "ls", "--key-stdin"],
        "--key-stdin is only supported on online commands (register, whoami, orgs, ls, backup, attribution, history, provenance export, transparency audit, seed, verify-seed, seed-sync-refusals, restore-keepass, export-keepass, restore-matrix-secrets, export-matrix-secrets)",
    );
    assert_usage_err(
        &["login", "--ephemeral"],
        "--ephemeral is only supported on register, whoami, orgs, ls, backup, attribution, history, provenance export, transparency audit, seed, restore-keepass, and restore-matrix-secrets",
    );
    assert_usage_err(
        &["restore", "a.tbu", "--ephemeral"],
        "--ephemeral is only supported on register, whoami, orgs, ls, backup, attribution, history, provenance export, transparency audit, seed, restore-keepass, and restore-matrix-secrets",
    );
    assert_usage_err(
        &["whoami", "--offline"],
        "--offline is only supported on `backup`, `ls`, and `attribution`",
    );
    assert_usage_err(
        &["ls", "--offline", "--ephemeral"],
        "--offline cannot be combined with --ephemeral",
    );
    assert_usage_err(
        &["backup", "--offline", "--ephemeral"],
        "--offline cannot be combined with --ephemeral",
    );
    assert_usage_err(
        &["backup", "--offline", "--key-stdin"],
        "--offline cannot be combined with --key-stdin",
    );
    assert_usage_err(
        &[
            "backup",
            "--offline",
            "--key-stdin",
            "--api-url",
            "http://127.0.0.1:4123",
        ],
        "--offline cannot be combined with --key-stdin",
    );
    assert_usage_err(
        &["backup", "--offline", "--org", "org-1"],
        "--offline cannot be combined with --org on `backup`",
    );
    assert_usage_err(
        &[
            "whoami",
            "--key-stdin",
            "--env",
            "staging",
            "--api-url",
            "http://127.0.0.1:4123",
        ],
        "--api-url cannot be combined with --env",
    );
    assert_usage_err(&["ls", "--org", "   "], "--org cannot be empty");
    assert_usage_err(&["whoami", "--identity", ""], "--identity cannot be empty");
}

#[test]
fn rejects_misscoped_command_specific_flags_and_bad_operands() {
    assert_usage_err(&["whoami", "--label", "x"], "--label is only supported");
    assert_usage_err(&["ls", "--all"], "--all is only supported");
    assert_usage_err(
        &["ls", "--no-password"],
        "--no-password is only supported on `backup` and `seed-sync-refusals`",
    );
    assert_usage_err(&["backup", "--inspect"], "--inspect is only supported");
    assert_usage_err(
        &["restore", "a.tbu", "--inspect", "--force"],
        "--force cannot be combined",
    );
    assert_usage_err(&["whoami", "--force"], "--force is only supported");
    assert_usage_err(&["whoami", "--org", "o1"], "--org is only supported");
    assert_usage_err(
        &["login", "--identity", "work"],
        "--identity is not supported",
    );
    assert_usage_err(
        &["logout", "--all", "--identity", "work"],
        "--identity is not supported",
    );
    assert_usage_err(
        &["logout", "work", "--identity", "other"],
        "--identity is not supported",
    );
    assert_usage_err(
        &["restore", "a.tbu", "--inspect", "--identity", "work"],
        "--identity is not supported",
    );
    assert_usage_err(
        &["storage", "status", "--identity", "work"],
        "--identity is not supported",
    );
    assert_usage_err(
        &["logout", "--all", "work"],
        "does not accept an identity argument",
    );
    assert_usage_err(&["--bogus"], "unknown flag");
    assert_usage_err(&["--env"], "requires a value");
    assert_usage_err(
        &["whoami", "--identity", "--force"],
        "requires a value (got flag '--force')",
    );
    assert_usage_err(
        &["login", "--label", "--env"],
        "requires a value (got flag '--env')",
    );
    assert_usage_err(&["nope"], "unknown command");
    assert_usage_err(&["storage", "bogus"], "unknown storage action");
    assert_usage_err(&["fs"], "fs requires a subcommand");
    assert_usage_err(&["fs", "export", "/only-one"], "fs export requires");
    assert_usage_err(
        &["fs", "update-note", "/only-one"],
        "fs update-note requires",
    );
}

#[test]
fn parses_and_validates_matrix_secrets_and_keepass_commands() -> Result<(), CliError> {
    let rms = parse_cli_args(&s(&[
        "restore-matrix-secrets",
        "/tmp/secrets",
        "--name",
        "Prod Secrets",
        "--ephemeral",
        "--key-stdin",
        "--api-url",
        "http://127.0.0.1:4123",
        "--trace",
    ]))?;
    assert!(rms.global.ephemeral);
    assert!(rms.global.key_stdin);
    assert!(rms.global.trace);
    assert_eq!(
        rms.command,
        Command::RestoreMatrixSecrets {
            directory: PathBuf::from("/tmp/secrets"),
            name: Some("Prod Secrets".to_owned()),
        }
    );

    let ems = parse_cli_args(&s(&[
        "export-matrix-secrets",
        "/tmp/out",
        "--name",
        "Prod Secrets",
        "--identity",
        "work",
        "--org",
        "org-1",
    ]))?;
    assert_eq!(ems.global.identity.as_deref(), Some("work"));
    assert_eq!(ems.global.org.as_deref(), Some("org-1"));
    assert_eq!(
        ems.command,
        Command::ExportMatrixSecrets {
            directory: PathBuf::from("/tmp/out"),
            name: Some("Prod Secrets".to_owned()),
        }
    );

    let rkp = parse_cli_args(&s(&[
        "restore-keepass",
        "vault.kdbx",
        "--name",
        "Vault",
        "--key-file",
        "vault.keyx",
        "--ephemeral",
    ]))?;
    assert!(rkp.global.ephemeral);
    assert_eq!(
        rkp.command,
        Command::RestoreKeepass {
            file: PathBuf::from("vault.kdbx"),
            name: Some("Vault".to_owned()),
            key_file: Some(PathBuf::from("vault.keyx")),
        }
    );

    let ekp = parse_cli_args(&s(&[
        "export-keepass",
        "out.kdbx",
        "--name",
        "Vault",
        "--key-file",
        "vault.keyx",
        "--key-stdin",
    ]))?;
    assert!(ekp.global.key_stdin);
    assert_eq!(
        ekp.command,
        Command::ExportKeepass {
            file: PathBuf::from("out.kdbx"),
            name: Some("Vault".to_owned()),
            key_file: Some(PathBuf::from("vault.keyx")),
        }
    );
    Ok(())
}

#[test]
fn rejects_misscoped_matrix_secrets_and_keepass_flags() {
    assert_usage_err(
        &["export-matrix-secrets", "/tmp/out", "--ephemeral"],
        "--ephemeral is only supported",
    );
    assert_usage_err(
        &["export-keepass", "out.kdbx", "--ephemeral"],
        "--ephemeral is only supported",
    );
    assert_usage_err(
        &["restore-matrix-secrets", "/tmp/s", "--key-file", "k.keyx"],
        "--key-file is only supported",
    );
    assert_usage_err(
        &["export-matrix-secrets", "/tmp/s", "--key-file", "k.keyx"],
        "--key-file is only supported",
    );
    assert_usage_err(&["whoami", "--name", "x"], "--name is only supported");
    assert_usage_err(&["restore-keepass"], "restore-keepass requires <file.kdbx>");
    assert_usage_err(&["export-keepass"], "export-keepass requires <file.kdbx>");
    assert_usage_err(
        &["restore-matrix-secrets"],
        "restore-matrix-secrets requires <dir>",
    );
    assert_usage_err(
        &["export-matrix-secrets"],
        "export-matrix-secrets requires <dir>",
    );
    assert_usage_err(
        &["restore-keepass", "vault.kdbx", "--name", "   "],
        "--name cannot be empty",
    );
    assert_usage_err(
        &["restore-keepass", "vault.kdbx", "--key-file", ""],
        "--key-file cannot be empty",
    );
    assert_usage_err(&["restore-matrix-secrets", ""], "got an empty path");
    assert_usage_err(&["export-keepass", ""], "got an empty path");
}
