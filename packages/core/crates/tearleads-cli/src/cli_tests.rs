use std::path::Path;
use std::sync::atomic::Ordering;

use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::{NativeClock, NativeRng};
use tearleads_host::identity_store::RecoveryKeyStore;
use tearleads_host::keychain::MemoryKeychain;
use tearleads_host::targets::TargetName;

use crate::cmd_backup_io::open_regular_archive_source;
use crate::cmd_fs::MAX_NOTE_STDIN_BYTES;
use crate::error::CliError;
use crate::io_ctx::{CliEnv, format_bytes, printable};
use crate::runner::{NativeHttpFactory, run_cli};
use crate::test_support::{
    LoopbackHttpFactory, MockAuthServer, MockIo, TempDirGuard, TestIdentity, argv, make_identity,
};

#[test]
fn help_version_printable_and_format_bytes() -> Result<(), CliError> {
    let mut env = CliEnv {
        key_store: RecoveryKeyStore::new(MemoryKeychain::default()),
        http_factory: NativeHttpFactory,
        data_dir: None,
        clock: NativeClock,
        rng: NativeRng,
        trace_by_default: false,
    };
    let mut io = MockIo::new();
    run_cli(&argv(&["--help"]), &mut env, &mut io)?;
    assert!(io.stdout_str().contains("Virtual Filesystem:"));

    let mut io_ver = MockIo::new();
    run_cli(&argv(&["--version"]), &mut env, &mut io_ver)?;
    assert!(io_ver.stdout_str().starts_with("tearleads "));

    assert_eq!(
        printable("hi\x1b[31m\n\u{202e}there"),
        "hi\\u{001b}[31m\\u{000a}\\u{202e}there"
    );
    assert_eq!(format_bytes(0), "0 bytes");
    assert_eq!(format_bytes(1), "1 byte");
    assert_eq!(format_bytes(1536), "1.5 KiB");
    assert_eq!(format_bytes(1024 * 1024 * 2), "2.0 MiB");
    Ok(())
}

#[test]
fn login_switch_whoami_orgs_ls_storage_and_lock_safe_logout() -> Result<(), CliError> {
    let alice = make_identity(0x11)?;
    let bob = make_identity(0x22)?;
    let tmp = TempDirGuard::new("lifecycle")?;

    let server = MockAuthServer::start(
        TargetName::Development.api_origin().to_owned(),
        vec![
            (
                alice.fingerprint.clone(),
                "user-alice".to_owned(),
                alice.public_key.clone(),
            ),
            (
                bob.fingerprint.clone(),
                "user-bob".to_owned(),
                bob.public_key.clone(),
            ),
        ],
    )?;

    let mut env = CliEnv {
        key_store: RecoveryKeyStore::new(MemoryKeychain::default()),
        http_factory: LoopbackHttpFactory {
            loopback_origin: server.origin.clone(),
            expected_origin: TargetName::Development.api_origin().to_owned(),
        },
        data_dir: Some(tmp.path().to_path_buf()),
        clock: NativeClock,
        rng: NativeRng,
        trace_by_default: false,
    };

    let mut login_io = MockIo::with_secret(&alice.phrase);
    run_cli(
        &argv(&["login", "--env", "development", "--label", "alice"]),
        &mut env,
        &mut login_io,
    )?;
    assert!(login_io.stdout_str().contains("user-alice"));
    assert_eq!(server.logout_calls.load(Ordering::Relaxed), 1);

    let mut dup_io = MockIo::with_secret(&bob.phrase);
    let dup_err = run_cli(
        &argv(&["login", "--env", "development", "--label", "alice"]),
        &mut env,
        &mut dup_io,
    )
    .err();
    assert!(dup_err.is_some());
    assert_eq!(server.logout_calls.load(Ordering::Relaxed), 1);

    let mut bob_io = MockIo::with_secret(&bob.phrase);
    run_cli(
        &argv(&["login", "--env", "development", "--label", "bob"]),
        &mut env,
        &mut bob_io,
    )?;
    assert_eq!(server.logout_calls.load(Ordering::Relaxed), 2);

    verify_switch_whoami_and_orgs(&mut env, &server)?;
    seed_two_org_containers(tmp.path(), &alice)?;
    verify_local_ls_storage_and_lock_safe_logout(&mut env, tmp.path(), &alice)?;
    Ok(())
}

fn verify_switch_whoami_and_orgs(
    env: &mut CliEnv<MemoryKeychain, LoopbackHttpFactory>,
    server: &MockAuthServer,
) -> Result<(), CliError> {
    let mut switch_io = MockIo::new();
    run_cli(
        &argv(&["switch", "alice", "--env", "development"]),
        env,
        &mut switch_io,
    )?;
    assert!(switch_io.stdout_str().contains("user-alice"));

    let mut list_io = MockIo::new();
    run_cli(
        &argv(&["identities", "--env", "development"]),
        env,
        &mut list_io,
    )?;
    let list_out = list_io.stdout_str();
    assert!(list_out.contains("* ") && list_out.contains("user-alice") && list_out.contains("bob"));

    let mut who_io = MockIo::new();
    run_cli(&argv(&["whoami", "--env", "development"]), env, &mut who_io)?;
    let who_out = who_io.stdout_str();
    assert!(who_out.contains("target        development (http://localhost:3001)"));
    assert!(who_out.contains("label         alice"));
    assert!(who_out.contains("user-alice"));
    assert!(who_out.contains("org-personal"));
    assert_eq!(server.logout_calls.load(Ordering::Relaxed), 3);

    let mut orgs_io = MockIo::new();
    run_cli(&argv(&["orgs", "--env", "development"]), env, &mut orgs_io)?;
    let orgs_out = orgs_io.stdout_str();
    assert!(orgs_out.contains("org-personal"));
    assert!(!orgs_out.contains('\x1b'));
    assert!(orgs_out.contains("(sync paused, leave requested)"));
    assert_eq!(server.logout_calls.load(Ordering::Relaxed), 4);
    Ok(())
}

fn verify_local_ls_storage_and_lock_safe_logout(
    env: &mut CliEnv<MemoryKeychain, LoopbackHttpFactory>,
    data_dir: &Path,
    alice: &TestIdentity,
) -> Result<(), CliError> {
    let mut tree_io = MockIo::new();
    run_cli(
        &argv(&[
            "ls",
            "--offline",
            "--env",
            "development",
            "--org",
            "org-personal",
        ]),
        env,
        &mut tree_io,
    )?;
    assert!(tree_io.stdout_str().contains("Root  (c-root)"));
    assert!(tree_io.stdout_str().contains("Orphan Folder  (c-orphan)"));
    assert!(!tree_io.stdout_str().contains("Other Org"));

    let mut status_io = MockIo::new();
    run_cli(
        &argv(&["storage", "status", "--env", "development"]),
        env,
        &mut status_io,
    )?;
    assert!(status_io.stdout_str().contains(&alice.fingerprint));

    // Match TS CLI parity: logout removes the Keychain recovery key BEFORE
    // clearing local data so a locked store never leaves a secret key behind.
    let mut held_store = NativeAccountStore::open_persistent(
        data_dir,
        TargetName::Development,
        &alice.fingerprint,
        &alice.secret_key,
        1_700_000_000_000,
    )?;
    let mut busy_io = MockIo::new();
    let busy_err = run_cli(
        &argv(&["logout", "alice", "--env", "development"]),
        env,
        &mut busy_io,
    )
    .err();
    assert!(
        matches!(busy_err, Some(CliError::Runtime(ref msg)) if msg.contains("storage clear --env development")),
        "expected recovery hint on busy store after logout, got {busy_err:?}"
    );
    assert!(
        env.key_store
            .read_recovery_key(TargetName::Development, &alice.fingerprint)?
            .is_none(),
        "Keychain key must be deleted before attempting to clear a locked local store"
    );
    assert!(
        busy_io
            .stdout_str()
            .contains("Logged out development identity ")
    );

    // `logout --all` must also remove remaining Keychain keys BEFORE failing on
    // a locked local store, reporting the `storage clear` recovery command.
    let mut logout_all_busy = MockIo::new();
    let logout_all_err = run_cli(
        &argv(&["logout", "--all", "--env", "development"]),
        env,
        &mut logout_all_busy,
    )
    .err();
    assert!(
        matches!(logout_all_err, Some(CliError::Runtime(ref msg)) if msg.contains("storage clear --env development")),
        "expected recovery hint on busy store during logout --all, got {logout_all_err:?}"
    );
    assert_eq!(
        env.key_store
            .read_index(TargetName::Development)?
            .identities
            .len(),
        0,
        "Keychain keys must be deleted before attempting to clear locked local stores"
    );
    held_store.close_now();

    let mut clear_io = MockIo::new();
    run_cli(
        &argv(&["storage", "clear", "--env", "development"]),
        env,
        &mut clear_io,
    )?;
    Ok(())
}

fn seed_two_org_containers(data_dir: &Path, alice: &TestIdentity) -> Result<(), CliError> {
    let mut store = NativeAccountStore::open_persistent(
        data_dir,
        TargetName::Development,
        &alice.fingerprint,
        &alice.secret_key,
        1_700_000_000_000,
    )?;
    let now = "2026-01-01T00:00:00.000Z";
    upsert_container(
        store.db_mut(),
        &ContainerRecord {
            id: "c-root".to_owned(),
            organization_id: "org-personal".to_owned(),
            parent_id: None,
            metadata_document_id: None,
            system_slot: Some("root".to_owned()),
            display_name: Some("Root".to_owned()),
            icon: None,
            effective_access_level: "admin".to_owned(),
            root_lane_member: true,
            local_created_at: now.to_owned(),
            local_updated_at: now.to_owned(),
            server_created_at: None,
            server_updated_at: None,
        },
    )?;
    upsert_container(
        store.db_mut(),
        &ContainerRecord {
            id: "c-work".to_owned(),
            organization_id: "org-other".to_owned(),
            parent_id: None,
            metadata_document_id: None,
            system_slot: None,
            display_name: Some("Other Org".to_owned()),
            icon: None,
            effective_access_level: "read".to_owned(),
            root_lane_member: true,
            local_created_at: now.to_owned(),
            local_updated_at: now.to_owned(),
            server_created_at: None,
            server_updated_at: None,
        },
    )?;
    upsert_container(
        store.db_mut(),
        &ContainerRecord {
            id: "c-orphan".to_owned(),
            organization_id: "org-personal".to_owned(),
            parent_id: Some("c-missing-parent".to_owned()),
            metadata_document_id: None,
            system_slot: None,
            display_name: Some("Orphan Folder".to_owned()),
            icon: None,
            effective_access_level: "write".to_owned(),
            root_lane_member: false,
            local_created_at: now.to_owned(),
            local_updated_at: now.to_owned(),
            server_created_at: None,
            server_updated_at: None,
        },
    )?;
    store.close_now();
    Ok(())
}

#[test]
fn whoami_key_stdin_with_production_http_factory_uses_no_keychain_or_disk() -> Result<(), CliError>
{
    let alice = make_identity(0x33)?;
    let server = MockAuthServer::start(
        String::new(),
        vec![(
            alice.fingerprint.clone(),
            "user-stdin".to_owned(),
            alice.public_key.clone(),
        )],
    )?;
    let mut env = CliEnv {
        key_store: RecoveryKeyStore::new(MemoryKeychain::default()),
        http_factory: NativeHttpFactory,
        data_dir: None,
        clock: NativeClock,
        rng: NativeRng,
        trace_by_default: false,
    };
    let mut io = MockIo::with_secret(&alice.phrase);
    run_cli(
        &argv(&["whoami", "--key-stdin", "--api-url", &server.origin]),
        &mut env,
        &mut io,
    )?;
    let out = io.stdout_str();
    assert!(out.contains(&format!("target        {}", server.origin)));
    assert!(!out.contains("label         "));
    assert!(out.contains("user-stdin"));
    assert!(out.contains(&alice.fingerprint));
    assert_eq!(server.logout_calls.load(Ordering::Relaxed), 1);
    assert_eq!(
        env.key_store
            .read_index(TargetName::Production)?
            .identities
            .len(),
        0,
        "--key-stdin must not persist any Keychain identity"
    );

    // Logout revocation failure emits a clear stderr warning instead of failing silently.
    server.fail_logout.store(true, Ordering::Relaxed);
    let mut warn_io = MockIo::with_secret(&alice.phrase);
    run_cli(
        &argv(&["whoami", "--key-stdin", "--api-url", &server.origin]),
        &mut env,
        &mut warn_io,
    )?;
    assert!(
        warn_io
            .stderr
            .iter()
            .any(|l| l.contains("failed to revoke CLI session")),
        "expected stderr warning when POST /auth/logout fails, got {:?}",
        warn_io.stderr
    );
    Ok(())
}

#[test]
fn archive_regular_file_guard_and_stdin_size_cap_enforce_limits_before_locking()
-> Result<(), CliError> {
    let id = make_identity(0x66)?;
    let tmp = TempDirGuard::new("size-caps")?;
    let real_file = tmp.path().join("valid.tbu");
    std::fs::write(&real_file, vec![0xAB_u8; 65])?;
    let src = open_regular_archive_source(&real_file)?;
    assert_eq!(
        tearleads_engine::blobs::BlobByteSource::byte_length(&src),
        65
    );

    // Non-regular paths (directory and symlink) must be refused cleanly.
    let dir_err = open_regular_archive_source(tmp.path()).err();
    assert!(
        matches!(dir_err, Some(CliError::Runtime(ref m)) if m.contains("non-regular")),
        "expected non-regular refusal on directory, got {dir_err:?}"
    );
    #[cfg(unix)]
    {
        let link = tmp.path().join("link.tbu");
        std::os::unix::fs::symlink(&real_file, &link)?;
        let link_err = open_regular_archive_source(&link).err();
        assert!(
            matches!(link_err, Some(CliError::Runtime(ref m)) if m.contains("non-regular")),
            "expected symlink refusal, got {link_err:?}"
        );
    }

    // Prove `fs update-note` enforces stdin cap BEFORE acquiring StoreLock.
    let data_dir = tmp.path().join("data");
    std::fs::create_dir_all(&data_dir)?;
    let key_store = RecoveryKeyStore::new(MemoryKeychain::default());
    let _ = key_store.save_identity(
        TargetName::Production,
        tearleads_host::identity_index::SavedIdentity {
            signing_fingerprint: id.fingerprint.clone(),
            user_id: "user-cap".to_owned(),
            label: Some("cap".to_owned()),
        },
        &zeroize::Zeroizing::new(id.phrase.clone()),
    )?;
    let mut env = CliEnv {
        key_store,
        http_factory: NativeHttpFactory,
        data_dir: Some(data_dir.clone()),
        clock: NativeClock,
        rng: NativeRng,
        trace_by_default: false,
    };
    let mut held_lock = NativeAccountStore::open_persistent(
        &data_dir,
        TargetName::Production,
        &id.fingerprint,
        &id.secret_key,
        1_700_000_000_000,
    )?;
    let mut huge_io = MockIo::new();
    huge_io.stdin_body = "x".repeat(MAX_NOTE_STDIN_BYTES + 1);
    let huge_err = run_cli(
        &argv(&["fs", "update-note", "/Projects", "Plan.md"]),
        &mut env,
        &mut huge_io,
    )
    .err();
    held_lock.close_now();
    assert!(
        matches!(huge_err, Some(CliError::Runtime(ref m)) if m.contains("exceeds maximum supported size")),
        "expected stdin cap error before StoreLock, got {huge_err:?}"
    );
    Ok(())
}
