//! Live-API integration test for native Rust `tearleads` CLI commands that use
//! the credential store or interactive master-password prompts:
//! - `register --accept-terms`, `login`, `identities`, `switch`, `whoami`
//! - `restore-keepass` -> `export-keepass` KDBX 4 round-trip against live API
//! - `storage clear` and `logout` (clearing saved credentials and local cache)
//!
//! Uses `MemoryKeychain` so live runs never touch the host OS Keychain or require
//! a D-Bus Secret Service daemon in CI. Marked `#[ignore]`; run via
//! `bun run test:rust-live-api`.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::too_many_lines
)]

use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use tearleads_client::ports::ClockPort;
use tearleads_core::identity::seed_phrase_from_entropy;
use tearleads_engine::auth::device_enrollment::self_pin_root_identity;
use tearleads_engine::auth::device_management::{ListUserDevicesInput, list_user_devices};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_host::http_port::{NativeHttpConfig, NativeHttpPort};
use tearleads_host::keychain::MemoryKeychain;
use tearleads_host::targets::TargetName;

use crate::cmd_register::cli_device_descriptor;
use crate::error::CliError;
use crate::io_ctx::{
    CliEnv, HttpPortFactory, derive_identity_from_phrase, with_authenticated_session,
};
use crate::keepass::{
    KeepassCredentials, KeepassOutputGroup, KeepassWriteOptions, read_keepass_database,
    write_keepass_database,
};
use crate::keepass_tests::{FAST_TEST_KDF, login};
use crate::runner::run_cli;
use crate::test_support::{MockIo, argv, empty_env, run_stdout, run_with_secret};
use crate::trace::Tracer;

pub(crate) struct LiveOriginHttpFactory(pub(crate) String);

impl HttpPortFactory for LiveOriginHttpFactory {
    type Port = NativeHttpPort;

    fn effective_origin<'a>(&'a self, _api_origin: &'a str) -> &'a str {
        self.0.trim_end_matches('/')
    }

    fn create(&self, api_origin: &str) -> Result<Self::Port, CliError> {
        let cfg = NativeHttpConfig::new(api_origin)?;
        Ok(NativeHttpPort::new(cfg)?)
    }
}

pub(crate) struct TempDir(pub(crate) PathBuf);

impl TempDir {
    pub(crate) fn new(label: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos());
        let dir = std::env::temp_dir().join(format!(
            "tearleads-live-kp-auth-{label}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub(crate) fn unique_phrase(tag: u8) -> String {
    let mut entropy = [tag; 32];
    entropy[0..4].copy_from_slice(&std::process::id().to_le_bytes());
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0_u128, |d| d.as_nanos())
        .to_le_bytes();
    entropy[4..20].copy_from_slice(&nanos);
    seed_phrase_from_entropy(&entropy)
        .expect("derive mnemonic")
        .as_str()
        .to_owned()
}

fn sample_live_keepass_tree() -> KeepassOutputGroup {
    let mut entry = login(
        "Bank Login",
        "alice@example.com",
        "bank-secret-password",
        "https://bank.example",
    );
    entry.notes = "checking account".to_owned();
    entry.tags = vec!["finance".to_owned()];
    KeepassOutputGroup {
        id: None,
        name: "Live Vault".to_owned(),
        entries: vec![entry],
        groups: vec![KeepassOutputGroup {
            id: None,
            name: "Ops".to_owned(),
            entries: vec![login(
                "Bastion",
                "ops",
                "bastion-live-secret",
                "https://ops.example",
            )],
            groups: Vec::new(),
        }],
    }
}

/// The address of the live API, and a CLI that keeps its data in `tmp`.
pub(crate) fn live_env(tmp: &TempDir) -> (String, CliEnv<MemoryKeychain, LiveOriginHttpFactory>) {
    let origin = std::env::var("TEARLEADS_LIVE_API_ORIGIN")
        .expect("TEARLEADS_LIVE_API_ORIGIN must be set; run via `bun run test:rust-live-api`");
    let data_dir = tmp.0.join("data");
    fs::create_dir_all(&data_dir).expect("mkdir data");
    let env = empty_env(LiveOriginHttpFactory(origin.clone()), Some(data_dir));
    (origin, env)
}

/// Registers the identity of `phrase`, and saves it as `label`.
pub(crate) fn register(
    env: &mut CliEnv<MemoryKeychain, LiveOriginHttpFactory>,
    phrase: &str,
    label: &str,
) -> MockIo {
    let args = ["register", "--label", label, "--accept-terms"];
    run_with_secret(env, phrase, &args).expect("register")
}

#[test]
#[ignore = "requires live @tearleads/api server; run via `bun run test:rust-live-api`"]
fn live_api_cli_keepass_roundtrip_identities_switch_storage_clear_and_logout() {
    let tmp = TempDir::new("e2e");
    let (origin, mut env) = live_env(&tmp);

    let alice_phrase = unique_phrase(0xA1);
    let bob_phrase = unique_phrase(0xB2);

    // 1. Register Alice & Bob (saving both via keychain), inspect identities, and switch.
    for (name, phrase) in [("alice", &alice_phrase), ("bob", &bob_phrase)] {
        let reg_io = register(&mut env, phrase, name);
        assert!(reg_io.stdout_str().contains("Registered"));

        // Verify `login --label` authenticates against the live API and updates saved entry.
        let _ = run_with_secret(&mut env, phrase, &["login", "--label", name]).expect("login");
    }

    let ids_out = run_stdout(&mut env, &["identities"]).expect("identities");
    assert!(ids_out.contains("alice"));
    assert!(ids_out.contains("bob"));

    let _ = run_stdout(&mut env, &["switch", "alice"]).expect("switch alice");
    let who_out = run_stdout(&mut env, &["whoami"]).expect("whoami alice");
    assert!(who_out.contains("user"));

    // Verify `--key-stdin` sign-in does not enroll extra undescribed devices and
    // every device the CLI added carries its `cli` + OS UserDeviceDescriptor.
    let _ = run_with_secret(&mut env, &alice_phrase, &["whoami", "--key-stdin"])
        .expect("whoami alice --key-stdin");
    let alice_derived = derive_identity_from_phrase(&alice_phrase).expect("derive alice");
    let now_ms = i64::try_from(env.clock.now_ms()).unwrap_or(i64::MAX);
    let now_iso = env.clock.now_iso();
    let mut inspect_store = alice_derived
        .open_memory_store(TargetName::Production, now_ms)
        .expect("open ephemeral inspect store");
    let mut inspect_io = MockIo::new();
    let tracer = Tracer::disabled();
    let devices = with_authenticated_session(
        &mut env,
        origin.trim_end_matches('/'),
        &alice_derived,
        None,
        &tracer,
        &mut inspect_io,
        |client, auth, _rng| {
            let _ = self_pin_root_identity(
                inspect_store.db_mut(),
                client.api_origin(),
                &auth.session.user_id,
                &alice_derived.keys.signing_public_key,
                &alice_derived.keys.encapsulation_public_key,
                &now_iso,
            )?;
            list_user_devices(
                inspect_store.db_mut(),
                client,
                &PureRustBulkCrypto,
                &ListUserDevicesInput {
                    user_id: &auth.session.user_id,
                    root_signing_public_key: &alice_derived.keys.signing_public_key,
                    root_recovery_public_key: &alice_derived.keys.encapsulation_public_key,
                    unwrap_secret_key: &alice_derived.keys.encapsulation_secret_key,
                    current_device_id: None,
                    now_iso: &now_iso,
                },
            )
            .map_err(CliError::from)
        },
    )
    .expect("list_user_devices");
    inspect_store.close_now();
    assert_eq!(devices.len(), 1);
    assert_eq!(
        devices[0].descriptor.as_ref(),
        Some(&cli_device_descriptor())
    );

    // 2. Live restore-keepass -> export-keepass round-trip against real API.
    let kf_path = tmp.0.join("vault.key");
    let kf_bytes = [0x3C_u8; 32];
    fs::write(&kf_path, kf_bytes).expect("write key file");
    let in_kdbx = tmp.0.join("in.kdbx");
    let in_bytes = write_keepass_database(
        &sample_live_keepass_tree(),
        &KeepassWriteOptions {
            name: "Live Vault",
            password: Some("live-kp-in-pass"),
            key_file: Some(&kf_bytes),
            now_iso: "2026-04-01T12:00:00.000Z",
            kdf: FAST_TEST_KDF,
        },
    )
    .expect("build kdbx");
    fs::write(&in_kdbx, in_bytes).expect("write in.kdbx");

    let in_s = in_kdbx.to_string_lossy().into_owned();
    let kf_s = kf_path.to_string_lossy().into_owned();
    let out_kdbx = tmp.0.join("out.kdbx");
    let out_s = out_kdbx.to_string_lossy().into_owned();

    let rk_io = run_with_secret(
        &mut env,
        "live-kp-in-pass",
        &[
            "restore-keepass",
            &in_s,
            "--key-file",
            &kf_s,
            "--name",
            "Live Vault",
        ],
    )
    .expect("restore-keepass");
    assert!(
        rk_io
            .stdout_str()
            .contains("Restored 2 passcodes in 2 folders to \"Live Vault\"")
    );

    let mut ek_io = MockIo::on_terminal(&["live-kp-out-pass", "live-kp-out-pass"], &[]);
    run_cli(
        &argv(&[
            "export-keepass",
            &out_s,
            "--key-file",
            &kf_s,
            "--name",
            "Live Vault",
        ]),
        &mut env,
        &mut ek_io,
    )
    .expect("export-keepass");

    let reopened = read_keepass_database(
        &fs::read(&out_kdbx).expect("read out.kdbx"),
        &KeepassCredentials {
            password: Some("live-kp-out-pass"),
            key_file: Some(&kf_bytes),
        },
    )
    .expect("decrypt exported kdbx");
    assert_eq!(reopened.name, "Live Vault");
    assert_eq!(reopened.root.entries.len(), 1);
    assert_eq!(reopened.root.entries[0].title, "Bank Login");
    assert_eq!(reopened.root.entries[0].password, "bank-secret-password");
    assert_eq!(reopened.root.groups.len(), 1);
    assert_eq!(reopened.root.groups[0].name, "Ops");
    assert_eq!(
        reopened.root.groups[0].entries[0].password,
        "bastion-live-secret"
    );

    // 3. storage clear and logout remove local cached data & saved credentials.
    let clear_out = run_stdout(&mut env, &["storage", "clear"]).expect("storage clear");
    assert!(
        clear_out.contains("Removed the"),
        "expected storage clear to remove cached account data, got: {clear_out}"
    );

    let _ = run_stdout(&mut env, &["logout"]).expect("logout alice");
    let _ = run_stdout(&mut env, &["logout", "bob"]).expect("logout bob");

    let mut after_logout_io = MockIo::new();
    assert!(run_cli(&argv(&["whoami"]), &mut env, &mut after_logout_io).is_err());
}
