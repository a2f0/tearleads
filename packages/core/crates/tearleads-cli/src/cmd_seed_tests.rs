use std::fs;
#[cfg(unix)]
use std::os::unix::fs::symlink;
use std::path::PathBuf;

use serde_json::json;
use sha2::{Digest, Sha256};
use tearleads_engine::seed::spec::{SeedAssetSource, load_continuity_assets};
use tearleads_engine::sync::hex_lower;
use tearleads_host::targets::TargetName;

use crate::args::{Command, parse_cli_args};
use crate::cli_transfer_mock_server::TransferMockServer;
use crate::cli_transfer_tests::make_transfer_env;
use crate::cmd_register_mock_server::assert_usage_err;
use crate::error::CliError;
use crate::runner::run_cli;
use crate::seed_assets::FsSeedAssetSource;
use crate::test_support::{MockIo, TempDirGuard, argv};

#[test]
fn parses_and_validates_seed_commands_and_inline_flag_values() -> Result<(), CliError> {
    let seed = parse_cli_args(&argv(&[
        "seed",
        "--roster",
        "--accept-terms",
        "--ephemeral",
        "--org=org-1",
        "--identity=work",
        "--dataset-dir=/tmp/continuity",
    ]))?;
    assert!(seed.global.ephemeral);
    assert_eq!(seed.global.org.as_deref(), Some("org-1"));
    assert_eq!(seed.global.identity.as_deref(), Some("work"));
    assert_eq!(
        seed.command,
        Command::Seed {
            roster: true,
            accept_terms: true,
            dataset_dir: Some(PathBuf::from("/tmp/continuity")),
        }
    );

    let verify = parse_cli_args(&argv(&[
        "verify-seed",
        "--key-stdin",
        "--api-url=http://127.0.0.1:4123/",
        "--dataset-dir=/tmp/genesis",
        "--trace",
    ]))?;
    assert!(verify.global.key_stdin && verify.global.trace);
    assert_eq!(
        verify.global.api_url.as_deref(),
        Some("http://127.0.0.1:4123")
    );
    assert_eq!(
        verify.command,
        Command::VerifySeed {
            dataset_dir: Some(PathBuf::from("/tmp/genesis")),
        }
    );

    let refusals = parse_cli_args(&argv(&[
        "seed-sync-refusals",
        "out.tbu",
        "--no-password",
        "--force",
        "--skip-remote",
        "--env=staging",
    ]))?;
    assert_eq!(refusals.global.target, TargetName::Staging);
    assert_eq!(
        refusals.command,
        Command::SeedSyncRefusals {
            output: Some(PathBuf::from("out.tbu")),
            no_password: true,
            force: true,
            skip_remote: true,
            accept_terms: false,
        }
    );

    // Inline `--flag=value` preserves values starting with `-` (e.g. `--name=-dash`).
    let dash_name = parse_cli_args(&argv(&[
        "restore-matrix-secrets",
        "/tmp/secrets",
        "--name=-dash",
        "--identity=-id",
        "--org=-org",
    ]))?;
    assert_eq!(dash_name.global.identity.as_deref(), Some("-id"));
    assert_eq!(dash_name.global.org.as_deref(), Some("-org"));
    assert_eq!(
        dash_name.command,
        Command::RestoreMatrixSecrets {
            directory: PathBuf::from("/tmp/secrets"),
            name: Some("-dash".to_owned()),
        }
    );
    Ok(())
}

#[test]
fn rejects_invalid_seed_flag_combinations() {
    // Validation & conflict rules matching TS cliValidation.ts.
    assert_usage_err(
        &["seed", "--accept-terms"],
        "--accept-terms is only supported on `register`, `seed --roster`, and `seed-sync-refusals`",
    );
    assert_usage_err(
        &["seed-sync-refusals", "--skip-remote", "--accept-terms"],
        "--accept-terms cannot be combined with --skip-remote",
    );
    assert_usage_err(
        &["verify-seed", "--ephemeral"],
        "--ephemeral is only supported on",
    );
    assert_usage_err(
        &["seed-sync-refusals", "--ephemeral"],
        "--ephemeral is only supported on",
    );
    assert_usage_err(
        &["whoami", "--roster"],
        "--roster is only supported on `seed`",
    );
    assert_usage_err(
        &["seed", "--skip-remote"],
        "--skip-remote is only supported on `seed-sync-refusals`",
    );
    assert_usage_err(
        &["whoami", "--dataset-dir", "/tmp/x"],
        "--dataset-dir is only supported on `seed` and `verify-seed`",
    );
    assert_usage_err(
        &["seed-sync-refusals", "--no-blobs"],
        "--no-blobs is only supported on `backup`",
    );
    assert_usage_err(&["seed", "extra"], "seed accepts at most 0");
    assert_usage_err(&["verify-seed", "extra"], "verify-seed accepts at most 0");
    assert_usage_err(
        &["seed-sync-refusals", "a.tbu", "b.tbu"],
        "seed-sync-refusals accepts at most 1",
    );
}

#[test]
fn fs_seed_asset_source_discovers_pinned_and_custom_datasets_and_rejects_traversal()
-> Result<(), CliError> {
    let tmp = TempDirGuard::new("seed-assets")?;
    let pkg_root = tmp.path().join("pkg");
    let genesis = pkg_root.join("genesis");
    fs::create_dir_all(genesis.join("tearleads"))?;
    fs::write(
        genesis.join("manifest.json"),
        r#"{"asOf":"2026-10-01","files":[]}"#,
    )?;
    fs::write(
        genesis.join("tearleads/seed.json"),
        r#"{"schemaVersion":10}"#,
    )?;
    fs::write(genesis.join("tearleads/sample.txt"), b"hello-continuity")?;

    // Accepts either the genesis directory or its parent package directory.
    let mut from_root = FsSeedAssetSource::discover(Some(&pkg_root))?;
    assert_eq!(
        from_root.read_path("tearleads/sample.txt")?,
        b"hello-continuity"
    );
    let mut from_genesis = FsSeedAssetSource::discover(Some(&genesis))?;
    assert_eq!(
        from_genesis.read_path("tearleads/seed.json")?,
        br#"{"schemaVersion":10}"#
    );

    // Rejects path traversal, absolute paths, and symlinks escaping the dataset root.
    assert!(from_root.read_path("../manifest.json").is_err());
    assert!(from_root.read_path("/etc/passwd").is_err());
    #[cfg(unix)]
    {
        let outside = tmp.path().join("outside.txt");
        fs::write(&outside, b"secret")?;
        symlink(&outside, genesis.join("tearleads/link.txt"))?;
        assert!(from_root.read_path("tearleads/link.txt").is_err());
    }

    // Rejects missing explicit directory.
    let missing = tmp.path().join("does-not-exist");
    assert!(FsSeedAssetSource::discover(Some(&missing)).is_err());
    Ok(())
}

#[test]
#[ignore = "requires workspace node_modules/@a2f0/continuity; run via `bun run test:rust-live-api`"]
fn fs_seed_asset_source_discovers_pinned_workspace_continuity_package() -> Result<(), CliError> {
    let mut pinned = FsSeedAssetSource::discover(None)?;
    let assets = load_continuity_assets(&mut pinned)?;
    assert_eq!(assets.spec.schema_version, 10);
    assert_ne!(assets.spec.admins.len(), 0);
    assert_ne!(assets.spec.contacts.len(), 0);
    assert_ne!(assets.spec.notes.len(), 0);
    assert_ne!(assets.spec.files.len(), 0);
    Ok(())
}

pub(crate) fn write_mini_continuity_dataset(dir: &std::path::Path) -> Result<(), CliError> {
    fs::create_dir_all(dir.join("tearleads"))?;
    let seed = json!({
        "schemaVersion": 10,
        "contacts": [
            {
                "id": "bob",
                "fields": {
                    "firstName": "Bob",
                    "lastName": "Builder"
                }
            }
        ],
        "files": [
            {
                "kind": "json_file",
                "fields": { "fileName": "config.json" },
                "attachments": [],
                "text": "{\"ok\":true}\n"
            }
        ],
        "folders": [],
        "groups": [],
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "notes": [
            {
                "text": "Welcome Note\nSeeded by Rust CLI test."
            }
        ]
    });
    let seed_bytes =
        serde_json::to_vec_pretty(&seed).map_err(|e| CliError::Runtime(e.to_string()))?;
    let seed_sha = hex_lower(&Sha256::digest(&seed_bytes));
    let expectations_bytes = b"{}\n";
    let expectations_sha = hex_lower(&Sha256::digest(expectations_bytes));
    fs::write(dir.join("tearleads/seed.json"), &seed_bytes)?;
    fs::write(dir.join("tearleads/expectations.json"), expectations_bytes)?;
    let manifest = json!({
        "asOf": "2026-10-01",
        "files": [
            {
                "bytes": expectations_bytes.len(),
                "path": "tearleads/expectations.json",
                "sha256": expectations_sha
            },
            {
                "bytes": seed_bytes.len(),
                "path": "tearleads/seed.json",
                "sha256": seed_sha
            }
        ]
    });
    let manifest_bytes =
        serde_json::to_vec_pretty(&manifest).map_err(|e| CliError::Runtime(e.to_string()))?;
    fs::write(dir.join("manifest.json"), manifest_bytes)?;
    Ok(())
}

fn assert_seed_trace_lines(stderr: &[String]) {
    for expected in [
        "loading saved identity from",
        "open local store done in",
        "seed Contacts container",
        "seed root document 1/3:",
        "seed root document 3/3:",
        "summary: total",
    ] {
        assert!(
            stderr.iter().any(|line| line.contains(expected)),
            "expected `{expected}` in seed --trace stderr: {stderr:?}"
        );
    }
}

pub(crate) struct SeedMockFixture {
    pub(crate) server: TransferMockServer,
    pub(crate) tmp: TempDirGuard,
    pub(crate) dataset_arg: String,
    pub(crate) env: crate::io_ctx::CliEnv<
        tearleads_host::keychain::MemoryKeychain,
        crate::test_support::LoopbackHttpFactory,
    >,
}

pub(crate) fn open_seed_mock_fixture(tag: &str, fill: u8) -> Result<SeedMockFixture, CliError> {
    let server = TransferMockServer::start(fill, TargetName::Development.api_origin().to_owned())?;
    let tmp = TempDirGuard::new(tag)?;
    let data_dir = tmp.path().join("data");
    let dataset_dir = tmp.path().join("mini-genesis");
    fs::create_dir_all(&data_dir)?;
    write_mini_continuity_dataset(&dataset_dir)?;
    let dataset_arg = dataset_dir.to_string_lossy().into_owned();
    let env = make_transfer_env(Some(data_dir), &server, fill)?;
    Ok(SeedMockFixture {
        server,
        tmp,
        dataset_arg,
        env,
    })
}

#[test]
fn mock_http_seed_is_idempotent_and_passes_verify_seed() -> Result<(), CliError> {
    let SeedMockFixture {
        server,
        tmp: _tmp,
        dataset_arg,
        mut env,
    } = open_seed_mock_fixture("seed-mock-e2e", 0x71)?;

    // `verify-seed` on an empty account must fail cleanly before seeding.
    let mut io_empty = MockIo::new();
    let empty_err = run_cli(
        &argv(&[
            "verify-seed",
            "--env",
            "development",
            "--dataset-dir",
            &dataset_arg,
        ]),
        &mut env,
        &mut io_empty,
    )
    .expect_err("expected verify-seed failure before seeding");
    assert!(
        empty_err.to_string().contains("Contacts")
            || empty_err.to_string().contains("Missing fixtures"),
        "unexpected pre-seed verify error: {empty_err}"
    );

    // First `seed` creates Contacts container + 3 fixtures (1 contact + 1 note + 1 json_file).
    let mut io1 = MockIo::new();
    run_cli(
        &argv(&[
            "seed",
            "--env",
            "development",
            "--ephemeral",
            "--dataset-dir",
            &dataset_arg,
        ]),
        &mut env,
        &mut io1,
    )?;
    let out1 = io1.stdout_str();
    assert!(
        out1.contains("Synced 3 Continuity documents to your development account."),
        "unexpected seed output: {out1}"
    );
    assert!(
        io1.stderr.is_empty(),
        "expected no stderr trace without --trace: {:?}",
        io1.stderr
    );
    let (containers_after_1, docs_after_1, _) = server.counts();
    assert_eq!(containers_after_1, 1, "expected Contacts container created");
    assert_eq!(docs_after_1, 3, "expected 3 seeded docs created");

    // Second `seed --trace` is idempotent and emits timestamped phase and item progress.
    let mut io2 = MockIo::new();
    run_cli(
        &argv(&[
            "seed",
            "--env",
            "development",
            "--ephemeral",
            "--trace",
            "--dataset-dir",
            &dataset_arg,
        ]),
        &mut env,
        &mut io2,
    )?;
    let out2 = io2.stdout_str();
    assert!(
        out2.contains("Synced 3 Continuity documents to your development account."),
        "unexpected second seed output: {out2}"
    );
    assert_seed_trace_lines(&io2.stderr);
    let (containers_after_2, docs_after_2, _) = server.counts();
    assert_eq!(containers_after_2, containers_after_1);
    assert_eq!(docs_after_2, docs_after_1);

    // `verify-seed` reads everything back from a fresh ephemeral database and succeeds.
    let mut io3 = MockIo::new();
    run_cli(
        &argv(&[
            "verify-seed",
            "--env",
            "development",
            "--dataset-dir",
            &dataset_arg,
        ]),
        &mut env,
        &mut io3,
    )?;
    let out3 = io3.stdout_str();
    assert!(
        out3.contains("Verified 3 documents, 0 attachments and 0 plaintext bytes."),
        "unexpected verify-seed output: {out3}"
    );
    Ok(())
}

#[test]
fn mock_http_seed_sync_refusals_skip_remote_writes_valid_v19_backup_and_enforces_key_stdin_guard()
-> Result<(), CliError> {
    let fill = 0x73;
    let server = TransferMockServer::start(fill, TargetName::Development.api_origin().to_owned())?;
    let tmp = TempDirGuard::new("seed-refusals-mock")?;
    let data_dir = tmp.path().join("data");
    fs::create_dir_all(&data_dir)?;
    let out_path = tmp.path().join("refusals.tbu");
    let out_arg = out_path.to_string_lossy().into_owned();
    let mut env = make_transfer_env(Some(data_dir), &server, fill)?;

    // Non-TTY `--key-stdin` without `--no-password` must be refused cleanly.
    let mut guard_io = MockIo::with_secret("unused");
    guard_io.is_tty = false;
    let guard_err = run_cli(
        &argv(&[
            "seed-sync-refusals",
            &out_arg,
            "--skip-remote",
            "--key-stdin",
            "--env",
            "development",
        ]),
        &mut env,
        &mut guard_io,
    )
    .expect_err("expected --key-stdin without --no-password refusal");
    assert!(
        guard_err.to_string().contains("needs a terminal"),
        "unexpected error: {guard_err}"
    );

    // `--skip-remote --no-password` seeds all 16 local refusal fixtures and streams a valid v19 archive.
    let mut io = MockIo::new();
    run_cli(
        &argv(&[
            "seed-sync-refusals",
            &out_arg,
            "--skip-remote",
            "--no-password",
            "--env",
            "development",
        ]),
        &mut env,
        &mut io,
    )?;
    let stdout = io.stdout_str();
    assert!(
        stdout.contains("Seeded 16 local refusal/recovery fixtures"),
        "unexpected output: {stdout}"
    );
    assert!(out_path.exists(), "expected backup file to exist");

    // Inspect the written v19 backup archive via `restore --inspect`.
    let mut inspect_io = MockIo::new();
    run_cli(
        &argv(&["restore", &out_arg, "--inspect"]),
        &mut env,
        &mut inspect_io,
    )?;
    let inspect_out = inspect_io.stdout_str();
    assert!(
        inspect_out.contains("tearleads.local-backup.manifest")
            && inspect_out.contains("version     19"),
        "unexpected inspect output: {inspect_out}"
    );

    // Refuses overwrite without `--force`.
    let mut io_dup = MockIo::new();
    let dup_err = run_cli(
        &argv(&[
            "seed-sync-refusals",
            &out_arg,
            "--skip-remote",
            "--no-password",
            "--env",
            "development",
        ]),
        &mut env,
        &mut io_dup,
    )
    .expect_err("expected overwrite refusal without --force");
    assert!(
        dup_err.to_string().contains("already exists"),
        "unexpected overwrite error: {dup_err}"
    );
    Ok(())
}
