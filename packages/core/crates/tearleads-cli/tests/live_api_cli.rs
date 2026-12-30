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
//! - `provenance export` (strict-witnessed `.tlproof` v1 over live API) ->
//!   100% offline `provenance verify --trust-manifest` + tamper refusal
//! - `seed-sync-refusals --no-password --accept-terms` (live owner Trash &
//!   Sync Refusals folder + derived collaborator read-only share + 16 local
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

mod common;

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use common::{TINY_PNG, write_live_seed_dataset};
use tearleads_core::identity::seed_phrase_from_entropy;

const BIN: &str = env!("CARGO_BIN_EXE_tearleads");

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

fn load_live_transparency_manifest_json() -> String {
    let file = std::env::var("TEARLEADS_LIVE_API_PROVISION_FILE").expect(
        "TEARLEADS_LIVE_API_PROVISION_FILE must be set; run via `bun run test:rust-live-api`",
    );
    let raw = fs::read_to_string(&file).expect("read provision file");
    let parsed: serde_json::Value = serde_json::from_str(&raw).expect("parse provision json");
    parsed
        .get("transparencyTrustManifestJson")
        .and_then(serde_json::Value::as_str)
        .expect("transparencyTrustManifestJson in provision.json")
        .to_owned()
}

fn run_bin(args: &[&str], stdin_data: Option<&str>, data_dir: &Path) -> CliOut {
    let manifest_json = load_live_transparency_manifest_json();
    run_bin_with_manifest(args, stdin_data, data_dir, &manifest_json)
}

fn run_bin_with_manifest(
    args: &[&str],
    stdin_data: Option<&str>,
    data_dir: &Path,
    manifest_json: &str,
) -> CliOut {
    let mut cmd = Command::new(BIN);
    cmd.args(args)
        .env("TEARLEADS_DATA_DIR", data_dir)
        .env("TEARLEADS_TRANSPARENCY_TRUST_MANIFEST_JSON", manifest_json)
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

fn run_bin_offline(args: &[&str], data_dir: &Path) -> CliOut {
    let out = Command::new(BIN)
        .args(args)
        .env("TEARLEADS_DATA_DIR", data_dir)
        .env_remove("TEARLEADS_TRANSPARENCY_TRUST_MANIFEST_JSON")
        .env_remove("TEARLEADS_API_ORIGIN")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .expect("run offline tearleads binary");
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
        seed1.stdout.contains("Synced 7 Continuity documents")
            && seed1
                .stdout
                .contains("Seeded 3 roster members in 1 group (1 member promoted to admin).")
            && seed1.stdout.contains("2 new group grants")
            && seed1.stdout.contains("2 new user grants")
            && seed1.stdout.contains("3 new member lines")
            && seed1.stdout.contains(
                "Applied v9 enhancements: 1 document link, 1 primary document, 1 new external shared folder (1 new grant)."
            ),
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
        seed2.stdout.contains("Seeded 3 roster members in 1 group.")
            && seed2.stdout.contains("0 new group grants")
            && seed2.stdout.contains("0 new user grants")
            && seed2.stdout.contains("0 new member lines")
            && !seed2.stdout.contains("Applied v9 enhancements:"),
        "expected idempotent rerun with 0 new grants/lines and no v9 changes, got:\n{}",
        seed2.stdout
    );

    // Owner should now belong to both their personal org and Bob's external share org,
    // and `ls --org <peer>` should decrypt and list the externally shared "Site Plans" folder.
    let orgs_after = run_bin(
        &["orgs", "--key-stdin", "--api-url", &origin, "--ephemeral"],
        Some(&phrase_input),
        &data_dir,
    );
    assert_ok(&orgs_after, "orgs after externalShares seed");
    let personal_org_id = orgs_after
        .stdout
        .lines()
        .find(|line| line.contains("(personal)"))
        .and_then(|line| line.split_whitespace().next())
        .map(str::to_owned)
        .expect("expected personal organization membership");
    let external_org_id = orgs_after
        .stdout
        .lines()
        .find(|line| !line.trim().is_empty() && !line.contains("(personal)"))
        .and_then(|line| line.split_whitespace().next())
        .map(str::to_owned)
        .expect("expected external peer organization membership after externalShares seed");
    let ls_external = run_bin(
        &[
            "ls",
            "--org",
            &external_org_id,
            "--key-stdin",
            "--api-url",
            &origin,
            "--ephemeral",
        ],
        Some(&phrase_input),
        &data_dir,
    );
    assert_ok(&ls_external, "ls --org <external>");
    assert!(
        ls_external.stdout.contains("Site Plans"),
        "expected externally shared folder 'Site Plans', got:\n{}",
        ls_external.stdout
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
        "Verified 7 documents, 4 attachments and {} plaintext bytes.",
        TINY_PNG.len() * 4
    );
    assert!(
        verify.stdout.contains(&expected_verify),
        "expected `{expected_verify}`, got:\n{}",
        verify.stdout
    );

    // 4b. Live-API `provenance export` -> 100% offline `provenance verify --trust-manifest`
    //     + 1-byte tamper refusal on the multi-author group-shared note ("Shared family plan").
    let note_vfs_path = "/_/Family/Shared family plan.md";
    let proof_path = tmp.path().join("shared-family-plan.tlproof");
    let proof_arg = proof_path.to_string_lossy().into_owned();
    let export_proof = run_bin(
        &[
            "provenance",
            "export",
            note_vfs_path,
            "-o",
            &proof_arg,
            "--org",
            &personal_org_id,
            "--ephemeral",
            "--key-stdin",
            "--api-url",
            &origin,
            "--json",
        ],
        Some(&phrase_input),
        &data_dir,
    );
    assert_ok(&export_proof, "provenance export");
    assert!(
        export_proof.stderr.contains("plaintext document history"),
        "expected plaintext/key warning on stderr, got:\n{}",
        export_proof.stderr
    );
    let export_json: serde_json::Value =
        serde_json::from_str(&export_proof.stdout).expect("parse provenance export json");
    assert_eq!(export_json["status"].as_str(), Some("exported"));
    let exported_doc_id = export_json["documentId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .expect("exported documentId");

    let manifest_path = tmp.path().join("live-trust-manifest.json");
    fs::write(&manifest_path, load_live_transparency_manifest_json())
        .expect("write trust manifest");
    let manifest_arg = manifest_path.to_string_lossy().into_owned();
    let offline_dir = tmp.path().join("offline-verify-data");
    fs::create_dir_all(&offline_dir).expect("mkdir offline verify dir");
    let verify_proof = run_bin_offline(
        &[
            "provenance",
            "verify",
            &proof_arg,
            "--trust-manifest",
            &manifest_arg,
            "--json",
        ],
        &offline_dir,
    );
    assert_ok(&verify_proof, "provenance verify (offline)");
    let verify_json: serde_json::Value =
        serde_json::from_str(&verify_proof.stdout).expect("parse provenance verify json");
    assert_eq!(verify_json["status"].as_str(), Some("verified"));
    assert_eq!(verify_json["documentId"].as_str(), Some(exported_doc_id));
    assert_eq!(
        verify_json["usedEmbeddedTrustManifest"].as_bool(),
        Some(false)
    );
    assert_eq!(verify_json["writerAclEvaluated"].as_bool(), Some(false));
    let updates = verify_json["updates"].as_array().expect("updates array");
    assert!(
        updates.len() >= 2,
        "expected owner + Bob collaborative updates in live .tlproof, got {}",
        updates.len()
    );
    let contributors = verify_json["contributors"]
        .as_array()
        .expect("contributors array");
    assert!(
        contributors.len() >= 2,
        "expected >= 2 verified contributors (owner + Bob), got {contributors:?}"
    );
    assert!(
        verify_json["verifiedLeafCount"].as_u64().unwrap_or(0) > 0
            && verify_json["replayedOpCount"].as_i64().unwrap_or(0) > 0,
        "expected verified leaves and replayed ops, got: {verify_json}"
    );
    let logs = verify_json["logs"].as_array().expect("logs array");
    assert!(
        !logs.is_empty(),
        "expected at least one witnessed transparency log"
    );
    assert!(
        logs.iter()
            .all(|l| l["witnessedUpperBoundUnixSeconds"].as_u64().unwrap_or(0) > 0),
        "expected positive witnessedUpperBoundUnixSeconds on every log: {logs:?}"
    );

    let mut tampered_bundle: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&proof_path).expect("read exported .tlproof"))
            .expect("parse exported .tlproof");
    let orig_pt = tampered_bundle["updates"][0]["plaintextBase64"]
        .as_str()
        .expect("updates[0].plaintextBase64")
        .to_owned();
    let mut chars: Vec<char> = orig_pt.chars().collect();
    chars[0] = if chars[0] == 'A' { 'B' } else { 'A' };
    tampered_bundle["updates"][0]["plaintextBase64"] =
        serde_json::Value::String(chars.into_iter().collect());
    let tampered_path = tmp.path().join("shared-family-plan-tampered.tlproof");
    fs::write(&tampered_path, tampered_bundle.to_string()).expect("write tampered .tlproof");
    let tampered_arg = tampered_path.to_string_lossy().into_owned();
    let verify_tampered = run_bin_offline(
        &[
            "provenance",
            "verify",
            &tampered_arg,
            "--trust-manifest",
            &manifest_arg,
            "--json",
        ],
        &offline_dir,
    );
    assert_ne!(
        verify_tampered.code, 0,
        "tampered .tlproof must fail offline verification"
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

    // 6. seed-sync-refusals (full remote + collaborator share + 16 local fixtures) -> restore --inspect.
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
                .contains("Seeded 16 local refusal/recovery fixtures"),
        "unexpected seed-sync-refusals output:\n{}",
        refusals.stdout
    );
    let inspect_refusals = run_bin(&["restore", &refusals_arg, "--inspect"], None, &data_dir);
    assert_ok(&inspect_refusals, "restore --inspect (refusals)");
    assert!(inspect_refusals.stdout.contains("version     19"));

    // 7. Fail-closed transparency manifest negative controls against live API:
    //    (a) malformed manifest JSON fails immediately;
    //    (b) valid-syntax manifest pinning a mismatched logId refuses the live server's proofs.
    let bad_manifest_out = run_bin_with_manifest(
        &["ls", "--ephemeral", "--key-stdin", "--api-url", &origin],
        Some(&phrase_input),
        &data_dir,
        r#"{"version":999}"#,
    );
    assert_ne!(
        bad_manifest_out.code, 0,
        "invalid TEARLEADS_TRANSPARENCY_TRUST_MANIFEST_JSON must fail closed"
    );
    assert!(
        bad_manifest_out
            .stderr
            .contains("TEARLEADS_TRANSPARENCY_TRUST_MANIFEST_JSON"),
        "expected manifest env error, got stderr:\n{}",
        bad_manifest_out.stderr
    );

    let mut wrong_log_manifest: serde_json::Value =
        serde_json::from_str(&load_live_transparency_manifest_json()).expect("manifest json");
    if let Some(global_log) = wrong_log_manifest
        .get_mut("globalLog")
        .and_then(serde_json::Value::as_object_mut)
    {
        global_log.insert(
            "logId".to_owned(),
            serde_json::Value::String("transparency.tearleads.com/v1/local/wrong".to_owned()),
        );
    }
    let wrong_log_out = run_bin_with_manifest(
        &["ls", "--ephemeral", "--key-stdin", "--api-url", &origin],
        Some(&phrase_input),
        &data_dir,
        &wrong_log_manifest.to_string(),
    );
    assert_ne!(
        wrong_log_out.code, 0,
        "mismatched logId in TEARLEADS_TRANSPARENCY_TRUST_MANIFEST_JSON must refuse live proofs"
    );
    assert!(
        wrong_log_out.stderr.contains("transparency proof refused"),
        "expected transparency proof refusal, got stderr:\n{}",
        wrong_log_out.stderr
    );

    // 8. Standalone transparency monitor CLI (`verify-manifest` offline + `audit` live).
    let verify_manifest = run_bin_offline(
        &[
            "transparency",
            "verify-manifest",
            "--trust-manifest",
            &manifest_arg,
            "--json",
        ],
        &offline_dir,
    );
    assert_ok(&verify_manifest, "transparency verify-manifest (offline)");
    let manifest_report: serde_json::Value =
        serde_json::from_str(&verify_manifest.stdout).expect("parse verify-manifest json");
    assert_eq!(manifest_report["status"].as_str(), Some("valid"));
    assert_eq!(manifest_report["tier"].as_str(), Some("local"));

    let live_audit = run_bin(
        &[
            "transparency",
            "audit",
            "--trust-manifest",
            &manifest_arg,
            "--ephemeral",
            "--key-stdin",
            "--api-url",
            &origin,
            "--json",
        ],
        Some(&phrase_input),
        &data_dir,
    );
    assert_ok(&live_audit, "transparency audit (live API)");
    let audit_report: serde_json::Value =
        serde_json::from_str(&live_audit.stdout).expect("parse transparency audit json");
    assert_eq!(audit_report["status"].as_str(), Some("verified"));
    let audited_logs = audit_report["logs"].as_array().expect("audit logs array");
    assert_eq!(audited_logs.len(), 1);
    assert!(
        audited_logs[0]["signedTreeSize"].as_u64().unwrap_or(0) > 0,
        "expected non-empty live transparency log: {audit_report}"
    );
    assert_eq!(
        audited_logs[0]["merkleRootVerified"].as_bool(),
        Some(true),
        "expected full RFC 6962 Merkle root reconstruction against live API: {audit_report}"
    );
    assert!(
        audited_logs[0]["visibleEntriesVerified"]
            .as_u64()
            .unwrap_or(0)
            > 0,
        "expected verified visible entries on live API: {audit_report}"
    );
}
