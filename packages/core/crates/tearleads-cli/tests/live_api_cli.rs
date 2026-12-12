//! Live-API End-to-End Test Suite for the native Rust `tearleads` CLI binary.
//!
//! Spawns the real compiled `tearleads` executable against the live
//! `@tearleads/api` Hono + `PGlite` server started by
//! `bun run test:rust-live-api`, verifying:
//! - `register --accept-terms` (fresh + idempotent re-run)
//! - `whoami`, `orgs`, `ls`
//! - `restore-matrix-secrets` -> `export-matrix-secrets` byte-for-byte round-trip
//! - `backup --no-password` -> `restore --inspect`
//! - `seed --roster --accept-terms` (custom group, member registration, group
//!   grants, attachment upload, collaborative member note & file additions,
//!   and idempotent re-run) -> `verify-seed`
//! - `seed-sync-refusals --no-password --accept-terms` (live owner Trash &
//!   Sync Refusals folder + derived collaborator read-only share + 15 local
//!   SQLite refusal fixtures + `.tbu` v19 archive) -> `restore --inspect`
//!
//! Marked `#[ignore]` so `cargo test --workspace` stays fast and offline.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::too_many_lines,
    unused_crate_dependencies
)]

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde_json::json;
use sha2::{Digest, Sha256};
use tearleads_core::identity::seed_phrase_from_entropy;
use tearleads_engine::sync::hex_lower;

const BIN: &str = env!("CARGO_BIN_EXE_tearleads");

// Valid 1x1 transparent PNG (67 bytes).
const TINY_PNG: &[u8] = &[
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
    0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE,
    0x42, 0x60, 0x82,
];

struct TempDir(PathBuf);

impl TempDir {
    fn new(label: &str) -> Self {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos());
        let dir = std::env::temp_dir().join(format!(
            "tearleads-live-cli-{label}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct CliOut {
    code: i32,
    stdout: String,
    stderr: String,
}

fn run_bin(args: &[&str], stdin_data: Option<&str>, data_dir: &Path) -> CliOut {
    let mut cmd = Command::new(BIN);
    cmd.args(args)
        .env("TEARLEADS_DATA_DIR", data_dir)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if stdin_data.is_some() {
        cmd.stdin(Stdio::piped());
    } else {
        cmd.stdin(Stdio::null());
    }
    let mut child = cmd.spawn().expect("spawn tearleads binary");
    if let Some(input) = stdin_data
        && let Some(mut stdin) = child.stdin.take()
    {
        stdin
            .write_all(input.as_bytes())
            .expect("write recovery key to stdin");
    }
    let out = child.wait_with_output().expect("wait for tearleads binary");
    CliOut {
        code: out.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
    }
}

fn assert_ok(out: &CliOut, label: &str) {
    assert_eq!(
        out.code, 0,
        "{label} exited with {}\nstdout:\n{}\nstderr:\n{}",
        out.code, out.stdout, out.stderr
    );
}

fn live_api_origin() -> String {
    std::env::var("TEARLEADS_LIVE_API_ORIGIN")
        .expect("TEARLEADS_LIVE_API_ORIGIN must be set; run via `bun run test:rust-live-api`")
}

fn write_live_seed_dataset(dir: &Path, seed_phrase: &str) {
    fs::create_dir_all(dir.join("tearleads")).expect("mkdir tearleads");
    fs::write(dir.join("tearleads/avatar-bob.png"), TINY_PNG).expect("write avatar");

    let seed = json!({
        "schemaVersion": 8,
        "identitySeedPhrase": seed_phrase,
        "contacts": [
            {
                "id": "bob-builder",
                "avatar": {
                    "file": "avatar-bob.png",
                    "mimeType": "image/png"
                },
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
                "text": "{\"live\":true}\n"
            }
        ],
        "groups": [
            {
                "name": "Family",
                "members": ["bob-builder"]
            }
        ],
        "folders": [
            {
                "name": "Family",
                "grants": [
                    {
                        "group": "Family",
                        "access": "write"
                    }
                ],
                "notes": [
                    {
                        "text": "Shared family plan\n- Owner line",
                        "additions": [
                            {
                                "author": "bob-builder",
                                "text": "- Bob joined the shared note"
                            }
                        ]
                    }
                ],
                "files": [
                    {
                        "kind": "json_file",
                        "fields": { "fileName": "shared.json" },
                        "attachments": [],
                        "text": "{\"owner\":true}\n",
                        "additions": []
                    }
                ]
            }
        ],
        "notes": [
            {
                "text": "Owner Root Note\nSeeded against live API."
            }
        ]
    });
    let seed_bytes = serde_json::to_vec_pretty(&seed).expect("serialize seed.json");
    let expectations_bytes = b"{}\n";
    fs::write(dir.join("tearleads/seed.json"), &seed_bytes).expect("write seed.json");
    fs::write(dir.join("tearleads/expectations.json"), expectations_bytes)
        .expect("write expectations.json");

    let manifest = json!({
        "asOf": "2026-10-01",
        "files": [
            {
                "bytes": TINY_PNG.len(),
                "path": "tearleads/avatar-bob.png",
                "sha256": hex_lower(&Sha256::digest(TINY_PNG))
            },
            {
                "bytes": expectations_bytes.len(),
                "path": "tearleads/expectations.json",
                "sha256": hex_lower(&Sha256::digest(expectations_bytes))
            },
            {
                "bytes": seed_bytes.len(),
                "path": "tearleads/seed.json",
                "sha256": hex_lower(&Sha256::digest(&seed_bytes))
            }
        ]
    });
    fs::write(
        dir.join("manifest.json"),
        serde_json::to_vec_pretty(&manifest).expect("serialize manifest.json"),
    )
    .expect("write manifest.json");
}

#[test]
#[ignore = "requires live @tearleads/api server; run via `bun run test:rust-live-api`"]
fn live_api_cli_end_to_end_register_sync_transfer_backup_seed_verify_and_refusals() {
    let origin = live_api_origin();
    let tmp = TempDir::new("e2e");
    let data_dir = tmp.path().join("data");
    fs::create_dir_all(&data_dir).expect("mkdir data");

    // Derive a unique valid 24-word BIP-39 recovery key for this test run.
    let mut entropy = [0x42_u8; 32];
    let pid_bytes = std::process::id().to_le_bytes();
    entropy[0..4].copy_from_slice(&pid_bytes);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0_u128, |d| d.as_nanos())
        .to_le_bytes();
    entropy[4..20].copy_from_slice(&nanos);
    let phrase = seed_phrase_from_entropy(&entropy).expect("derive valid mnemonic");
    let phrase_input = format!("{}\n", phrase.as_str());

    // 1. Fresh registration + idempotent re-registration.
    let reg1 = run_bin(
        &[
            "register",
            "--key-stdin",
            "--api-url",
            &origin,
            "--accept-terms",
            "--ephemeral",
            "--trace",
        ],
        Some(&phrase_input),
        &data_dir,
    );
    assert_ok(&reg1, "register (fresh)");
    assert!(
        reg1.stdout.contains("Registered"),
        "expected Registered output, got: {}",
        reg1.stdout
    );

    let reg2 = run_bin(
        &[
            "register",
            "--key-stdin",
            "--api-url",
            &origin,
            "--accept-terms",
            "--ephemeral",
        ],
        Some(&phrase_input),
        &data_dir,
    );
    assert_ok(&reg2, "register (idempotent)");
    assert!(
        reg2.stdout.contains("already has an account"),
        "expected already has an account output, got: {}",
        reg2.stdout
    );

    // 2. Account inspection: whoami, orgs, ls.
    let whoami = run_bin(
        &["whoami", "--key-stdin", "--api-url", &origin, "--ephemeral"],
        Some(&phrase_input),
        &data_dir,
    );
    assert_ok(&whoami, "whoami");
    assert!(whoami.stdout.contains("user"));

    let orgs = run_bin(
        &["orgs", "--key-stdin", "--api-url", &origin, "--ephemeral"],
        Some(&phrase_input),
        &data_dir,
    );
    assert_ok(&orgs, "orgs");
    assert!(orgs.stdout.contains("personal"));

    let ls = run_bin(
        &[
            "ls",
            "--key-stdin",
            "--api-url",
            &origin,
            "--ephemeral",
            "--trace",
        ],
        Some(&phrase_input),
        &data_dir,
    );
    assert_ok(&ls, "ls");
    assert!(ls.stdout.contains("Trash"));

    // 3. Matrix secrets restore -> export round-trip.
    let secrets_in = tmp.path().join("secrets-in");
    fs::create_dir_all(secrets_in.join("nested")).expect("mkdir secrets-in");
    fs::write(secrets_in.join("app.env"), "HOST=127.0.0.1\nTOKEN=live\n").expect("write app.env");
    fs::write(secrets_in.join("nested/cert.pem"), "-----BEGIN CERT-----\n").expect("write pem");
    let secrets_in_arg = secrets_in.to_string_lossy().into_owned();
    let restore_ms = run_bin(
        &[
            "restore-matrix-secrets",
            &secrets_in_arg,
            "--name=Live Secrets",
            "--key-stdin",
            "--api-url",
            &origin,
            "--ephemeral",
        ],
        Some(&phrase_input),
        &data_dir,
    );
    assert_ok(&restore_ms, "restore-matrix-secrets");

    let secrets_out = tmp.path().join("secrets-out");
    let secrets_out_arg = secrets_out.to_string_lossy().into_owned();
    let export_ms = run_bin(
        &[
            "export-matrix-secrets",
            &secrets_out_arg,
            "--name=Live Secrets",
            "--key-stdin",
            "--api-url",
            &origin,
        ],
        Some(&phrase_input),
        &data_dir,
    );
    assert_ok(&export_ms, "export-matrix-secrets");
    assert_eq!(
        fs::read_to_string(secrets_out.join("app.env")).expect("read exported app.env"),
        "HOST=127.0.0.1\nTOKEN=live\n"
    );
    assert_eq!(
        fs::read_to_string(secrets_out.join("nested/cert.pem")).expect("read exported cert.pem"),
        "-----BEGIN CERT-----\n"
    );

    // 4. Seed with --roster --accept-terms (attachments, group, member registration,
    //    shared folder, member note addition) + idempotent re-run + verify-seed.
    let dataset_dir = tmp.path().join("live-genesis");
    write_live_seed_dataset(&dataset_dir, phrase.as_str());
    let dataset_arg = dataset_dir.to_string_lossy().into_owned();

    let seed1 = run_bin(
        &[
            "seed",
            "--roster",
            "--accept-terms",
            "--ephemeral",
            "--key-stdin",
            "--api-url",
            &origin,
            "--dataset-dir",
            &dataset_arg,
            "--trace",
        ],
        Some(&phrase_input),
        &data_dir,
    );
    assert_ok(&seed1, "seed --roster (first)");
    assert!(
        seed1.stdout.contains("Synced 3 Continuity documents")
            && seed1.stdout.contains("Seeded 1 roster members in 1 group.")
            && seed1.stdout.contains("1 new group grant")
            && seed1.stdout.contains("1 new member line"),
        "unexpected first seed output:\n{}",
        seed1.stdout
    );

    let seed2 = run_bin(
        &[
            "seed",
            "--roster",
            "--accept-terms",
            "--ephemeral",
            "--key-stdin",
            "--api-url",
            &origin,
            "--dataset-dir",
            &dataset_arg,
        ],
        Some(&phrase_input),
        &data_dir,
    );
    assert_ok(&seed2, "seed --roster (idempotent)");
    assert!(
        seed2.stdout.contains("0 new group grants") && seed2.stdout.contains("0 new member lines"),
        "expected idempotent rerun with 0 new grants/lines, got:\n{}",
        seed2.stdout
    );

    let verify = run_bin(
        &[
            "verify-seed",
            "--key-stdin",
            "--api-url",
            &origin,
            "--dataset-dir",
            &dataset_arg,
        ],
        Some(&phrase_input),
        &data_dir,
    );
    assert_ok(&verify, "verify-seed");
    let expected_verify = format!(
        "Verified 3 documents, 1 attachments and {} plaintext bytes.",
        TINY_PNG.len()
    );
    assert!(
        verify.stdout.contains(&expected_verify),
        "expected `{expected_verify}`, got:\n{}",
        verify.stdout
    );

    // 5. Online backup --no-password -> restore --inspect.
    let backup_path = tmp.path().join("live-backup.tbu");
    let backup_arg = backup_path.to_string_lossy().into_owned();
    let backup = run_bin(
        &[
            "backup",
            &backup_arg,
            "--no-password",
            "--ephemeral",
            "--key-stdin",
            "--api-url",
            &origin,
        ],
        Some(&phrase_input),
        &data_dir,
    );
    assert_ok(&backup, "backup");
    let inspect_backup = run_bin(&["restore", &backup_arg, "--inspect"], None, &data_dir);
    assert_ok(&inspect_backup, "restore --inspect (backup)");
    assert!(inspect_backup.stdout.contains("version     19"));

    // 6. seed-sync-refusals (full remote + collaborator share + 15 local fixtures) -> restore --inspect.
    let refusals_path = tmp.path().join("live-refusals.tbu");
    let refusals_arg = refusals_path.to_string_lossy().into_owned();
    let refusals = run_bin(
        &[
            "seed-sync-refusals",
            &refusals_arg,
            "--no-password",
            "--accept-terms",
            "--key-stdin",
            "--api-url",
            &origin,
        ],
        Some(&phrase_input),
        &data_dir,
    );
    assert_ok(&refusals, "seed-sync-refusals");
    assert!(
        refusals.stdout.contains("Seeded remote refusal fixtures")
            && refusals
                .stdout
                .contains("Seeded 15 local refusal/recovery fixtures"),
        "unexpected seed-sync-refusals output:\n{}",
        refusals.stdout
    );
    let inspect_refusals = run_bin(&["restore", &refusals_arg, "--inspect"], None, &data_dir);
    assert_ok(&inspect_refusals, "restore --inspect (refusals)");
    assert!(inspect_refusals.stdout.contains("version     19"));
}
