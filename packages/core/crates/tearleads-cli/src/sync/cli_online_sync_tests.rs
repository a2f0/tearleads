use std::fs;
use std::path::PathBuf;
use std::sync::atomic::Ordering;

use tearleads_host::disk_paths::store_location;
use tearleads_host::identity_index::SavedIdentity;
use tearleads_host::identity_store::RecoveryKeyStore;
use tearleads_host::keychain::MemoryKeychain;
use tearleads_host::targets::TargetName;
use zeroize::Zeroizing;

use crate::error::CliError;
use crate::io_ctx::CliEnv;
use crate::online_sync_mock_crypto::{
    ATTACHMENT_BYTES, ORG_PAUSED, ORG_PERSONAL, ORG_TEAM, USER_ID,
};
use crate::online_sync_mock_server::OnlineSyncMockServer;
use crate::runner::{NativeHttpFactory, run_cli};
use crate::test_support::{
    LoopbackHttpFactory, MockIo, TempDirGuard, argv, env_with_keys, make_identity, run_on,
    run_stdout, run_with_secret,
};

pub(crate) fn make_loopback_env(
    data_dir: Option<PathBuf>,
    server: &OnlineSyncMockServer,
    fill: u8,
) -> Result<
    (
        CliEnv<MemoryKeychain, LoopbackHttpFactory>,
        crate::test_support::TestIdentity,
    ),
    CliError,
> {
    let id = make_identity(fill)?;
    let key_store = RecoveryKeyStore::new(MemoryKeychain::default());
    let _ = key_store.save_identity(
        TargetName::Development,
        SavedIdentity {
            signing_fingerprint: id.fingerprint.clone(),
            user_id: USER_ID.to_owned(),
            label: Some("alice".to_owned()),
        },
        &Zeroizing::new(id.phrase.clone()),
    )?;
    let env = env_with_keys(
        key_store,
        LoopbackHttpFactory {
            loopback_origin: server.origin.clone(),
            expected_origin: TargetName::Development.api_origin().to_owned(),
        },
        data_dir,
    );
    Ok((env, id))
}

#[test]
fn online_backup_syncs_decrypts_hydrates_blobs_skips_paused_and_restores() -> Result<(), CliError> {
    let fill = 0x4A;
    let server =
        OnlineSyncMockServer::start(fill, TargetName::Development.api_origin().to_owned())?;
    let (tmp, data_dir) = TempDirGuard::with_data_dir("online-bk")?;
    let (mut env, id) = make_loopback_env(Some(data_dir.clone()), &server, fill)?;

    let archive = tmp.path().join("online-full.tbu");
    let archive_s = archive.to_string_lossy().into_owned();
    let bk_io = run_with_secret(
        &mut env,
        "online-passphrase-1",
        &["backup", &archive_s, "--env", "development", "--trace"],
    )?;

    let out = bk_io.stdout_str();
    assert!(out.contains("Wrote "), "stdout: {out}");
    assert!(
        out.contains("1 blobs"),
        "stdout: {out}\nstderr:\n{}",
        bk_io.stderr.join("\n")
    );
    assert!(
        out.contains(&format!("Skipped paused organization(s): {ORG_PAUSED}.")),
        "expected skipped paused org notice, got: {out}"
    );
    assert_eq!(server.counters.logout_calls.load(Ordering::Relaxed), 1);
    assert!(server.counters.attachment_requests.load(Ordering::Relaxed) >= 1);
    assert_eq!(
        server
            .counters
            .blob_download_requests
            .load(Ordering::Relaxed),
        1
    );
    // Verify --trace output includes spans, normalized endpoints, Server-Timing, and summary.
    assert!(
        bk_io
            .stderr
            .iter()
            .any(|l| l.contains("sync device chain done in"))
    );
    assert!(
        bk_io
            .stderr
            .iter()
            .any(|l| l.contains("sync documents done in"))
    );
    assert!(
        bk_io
            .stderr
            .iter()
            .any(|l| l.contains("export .tbu archive done in"))
    );
    assert!(
        bk_io
            .stderr
            .iter()
            .any(|l| l.contains("server 2ms, db 1ms"))
    );
    assert!(bk_io.stderr.iter().any(|l| l.contains("summary: total")));

    verify_restored_online_backup(tmp.path(), &archive_s, &server, fill)?;
    verify_offline_backups_after_sync(&mut env, tmp.path(), &data_dir, &server, &id)?;
    Ok(())
}

fn verify_restored_online_backup(
    tmp_dir: &std::path::Path,
    archive_s: &str,
    server: &OnlineSyncMockServer,
    fill: u8,
) -> Result<(), CliError> {
    let restore_dir = tmp_dir.join("restored");
    fs::create_dir_all(&restore_dir)?;
    let (mut restore_env, _) = make_loopback_env(Some(restore_dir), server, fill)?;
    let _ = run_with_secret(
        &mut restore_env,
        "online-passphrase-1",
        &["restore", archive_s, "--env", "development", "--force"],
    )?;
    for (path, expected) in [
        (
            "/My Vault/Projects/Roadmap.md",
            b"Roadmap\n\nSynced online body\n".as_slice(),
        ),
        (
            "/Team Space/Standup.md",
            b"Standup\n\nTeam notes\n".as_slice(),
        ),
        (
            "/My Vault/Projects/Roadmap.md.attachments/spec.bin",
            ATTACHMENT_BYTES,
        ),
    ] {
        let cat_io = run_on(
            &mut restore_env,
            MockIo::new(),
            &["fs", "cat", path, "--env", "development"],
        )?;
        assert_eq!(cat_io.stdout, expected, "mismatch at {path}");
    }
    Ok(())
}

fn verify_offline_backups_after_sync(
    env: &mut CliEnv<MemoryKeychain, LoopbackHttpFactory>,
    tmp_dir: &std::path::Path,
    data_dir: &std::path::Path,
    server: &OnlineSyncMockServer,
    id: &crate::test_support::TestIdentity,
) -> Result<(), CliError> {
    server.reset_counters();
    let offline_s = tmp_dir.join("offline.tbu").to_string_lossy().into_owned();
    let off_out = run_stdout(
        env,
        &[
            "backup",
            &offline_s,
            "--offline",
            "--no-password",
            "--env",
            "development",
        ],
    )?;
    assert_eq!(server.counters.total_requests.load(Ordering::Relaxed), 0);
    assert!(off_out.contains("1 blobs"));

    let off_nb_s = tmp_dir
        .join("offline-no-blobs.tbu")
        .to_string_lossy()
        .into_owned();
    let off_nb_io = run_on(
        env,
        MockIo::new(),
        &[
            "backup",
            &off_nb_s,
            "--offline",
            "--no-blobs",
            "--no-password",
            "--env",
            "development",
        ],
    )?;
    assert!(off_nb_io.stdout_str().contains("0 blobs"));
    assert!(
        off_nb_io
            .stdout_str()
            .contains("Attachment bytes were omitted (--no-blobs).")
    );
    assert!(
        store_location(data_dir, TargetName::Development, &id.fingerprint)?
            .database_file
            .exists()
    );
    Ok(())
}

#[test]
fn online_backup_no_blobs_and_org_filter_and_paused_org_refusal() -> Result<(), CliError> {
    let fill = 0x4B;
    let server =
        OnlineSyncMockServer::start(fill, TargetName::Development.api_origin().to_owned())?;
    let tmp = TempDirGuard::new("online-opts")?;
    let (mut env, _) = make_loopback_env(None, &server, fill)?;

    // 1. --no-blobs skips attachment/blob downloads completely (0 requests) and omits blobs.
    let no_blobs_tbu = tmp.path().join("no-blobs.tbu");
    let no_blobs_s = no_blobs_tbu.to_string_lossy().into_owned();
    let nb_out = run_stdout(
        &mut env,
        &[
            "backup",
            &no_blobs_s,
            "--no-blobs",
            "--no-password",
            "--env",
            "development",
        ],
    )?;
    assert_eq!(
        server.counters.attachment_requests.load(Ordering::Relaxed),
        0,
        "--no-blobs must not query attachment endpoints"
    );
    assert_eq!(
        server
            .counters
            .blob_download_requests
            .load(Ordering::Relaxed),
        0,
        "--no-blobs must not download blobs"
    );
    assert!(nb_out.contains("0 blobs"));

    // 2. --org org-team (with ephemeral store here since data_dir is None) syncs
    // and exports ONLY Team Space (not My Vault). On a persistent store, --org
    // scopes the sync phase while the archive exports the local store (matching TS).
    let team_tbu = tmp.path().join("team-only.tbu");
    let team_s = team_tbu.to_string_lossy().into_owned();
    let team_out = run_stdout(
        &mut env,
        &[
            "backup",
            &team_s,
            "--org",
            ORG_TEAM,
            "--no-password",
            "--env",
            "development",
        ],
    )?;
    assert!(!team_out.contains("Skipped paused"));

    let team_restore_dir = tmp.path().join("team-restored");
    fs::create_dir_all(&team_restore_dir)?;
    let (mut team_env, _) = make_loopback_env(Some(team_restore_dir), &server, fill)?;
    let _ = run_stdout(
        &mut team_env,
        &["restore", &team_s, "--env", "development", "--force"],
    )?;
    let ls_team = run_stdout(&mut team_env, &["ls", "--offline", "--env", "development"])?;
    assert!(ls_team.contains("Team Space"));
    assert!(!ls_team.contains("My Vault"));
    assert!(!ls_team.contains("ctr-root"));

    // 3. Explicit --org on a paused organization refuses cleanly and still logs out.
    server.reset_counters();
    let paused_tbu = tmp.path().join("paused.tbu");
    let paused_s = paused_tbu.to_string_lossy().into_owned();
    let paused_err = run_stdout(
        &mut env,
        &[
            "backup",
            &paused_s,
            "--org",
            ORG_PAUSED,
            "--no-password",
            "--env",
            "development",
        ],
    )
    .err();
    assert!(
        matches!(paused_err, Some(CliError::Runtime(ref m)) if m.contains("is paused for your devices")),
        "expected paused org refusal, got {paused_err:?}"
    );
    assert!(!paused_tbu.exists());
    assert_eq!(server.counters.logout_calls.load(Ordering::Relaxed), 1);
    Ok(())
}

#[test]
fn ephemeral_and_key_stdin_never_touch_persistent_store_and_enforce_stdin_guard()
-> Result<(), CliError> {
    let fill = 0x4C;
    let id = make_identity(fill)?;
    let server = OnlineSyncMockServer::start(fill, String::new())?;
    let (tmp, data_dir) = TempDirGuard::with_data_dir("ephemeral")?;

    // Hold persistent StoreLock open! Ephemeral / --key-stdin / --api-url runs MUST
    // NOT block on or touch the persistent store.
    let mut held_store = id.open_store(&data_dir, TargetName::Production)?;
    let key_store = RecoveryKeyStore::new(MemoryKeychain::default());
    let _ = key_store.save_identity(
        TargetName::Production,
        SavedIdentity {
            signing_fingerprint: id.fingerprint.clone(),
            user_id: USER_ID.to_owned(),
            label: Some("prod".to_owned()),
        },
        &Zeroizing::new(id.phrase.clone()),
    )?;
    let mut env = env_with_keys(key_store, NativeHttpFactory, Some(data_dir.clone()));

    // 1. Piped `backup --key-stdin` without `--no-password` refuses BEFORE any HTTP call.
    server.reset_counters();
    let refused_tbu = tmp.path().join("refused.tbu");
    let refused_s = refused_tbu.to_string_lossy().into_owned();
    let piped_err = run_with_secret(
        &mut env,
        &id.phrase,
        &[
            "backup",
            &refused_s,
            "--key-stdin",
            "--api-url",
            &server.origin,
        ],
    )
    .err();
    assert!(
        matches!(piped_err, Some(CliError::Runtime(ref m)) if m.contains("needs a terminal")),
        "expected stdin-conflict refusal, got {piped_err:?}"
    );
    assert_eq!(server.counters.total_requests.load(Ordering::Relaxed), 0);

    // 2. Piped `backup --key-stdin --no-password` succeeds despite held persistent lock!
    let key_tbu = tmp.path().join("key-stdin.tbu");
    let key_s = key_tbu.to_string_lossy().into_owned();
    let key_io = run_with_secret(
        &mut env,
        &id.phrase,
        &[
            "backup",
            &key_s,
            "--key-stdin",
            "--api-url",
            &server.origin,
            "--no-password",
        ],
    )?;
    assert!(key_tbu.exists());
    assert!(key_io.stdout_str().contains("1 blobs"));

    // 3. Interactive TTY `backup --key-stdin` reads recovery key, password, and confirm!
    let tty_tbu = tmp.path().join("tty-key-stdin.tbu");
    let tty_s = tty_tbu.to_string_lossy().into_owned();
    let mut tty_io = MockIo::on_terminal(&[&id.phrase, "tty-secret-pw", "tty-secret-pw"], &[]);
    run_cli(
        &argv(&[
            "backup",
            &tty_s,
            "--key-stdin",
            "--api-url",
            &server.origin,
            "--no-blobs",
        ]),
        &mut env,
        &mut tty_io,
    )?;
    assert!(tty_tbu.exists());
    let inspect_io = run_with_secret(&mut env, "tty-secret-pw", &["restore", &tty_s, "--inspect"])?;
    assert!(inspect_io.stdout_str().contains("encrypted   yes"));

    // 4. Online `ls --key-stdin` & `ls --ephemeral` refresh display names despite held lock!
    verify_ephemeral_and_key_stdin_ls(&mut env, &data_dir, &server.origin, fill, &id)?;
    held_store.close_now();
    Ok(())
}

fn verify_ephemeral_and_key_stdin_ls(
    env: &mut CliEnv<MemoryKeychain, NativeHttpFactory>,
    data_dir: &std::path::Path,
    server_origin: &str,
    fill: u8,
    id: &crate::test_support::TestIdentity,
) -> Result<(), CliError> {
    let ls_key_io = run_with_secret(
        env,
        &id.phrase,
        &[
            "ls",
            "--key-stdin",
            "--api-url",
            server_origin,
            "--org",
            ORG_PERSONAL,
        ],
    )?;
    let ls_out = ls_key_io.stdout_str();
    assert!(ls_out.contains("My Vault  (ctr-root)"), "ls_out: {ls_out}");
    assert!(
        ls_out.contains("  Projects  (ctr-child)"),
        "ls_out: {ls_out}"
    );
    assert!(!ls_out.contains("Team Space"), "ls_out: {ls_out}");

    let dev_server =
        OnlineSyncMockServer::start(fill, TargetName::Development.api_origin().to_owned())?;
    let (mut dev_env, _) = make_loopback_env(Some(data_dir.to_path_buf()), &dev_server, fill)?;
    let mut held_dev = id.open_store(data_dir, TargetName::Development)?;
    let ls_eph_out = run_stdout(&mut dev_env, &["ls", "--ephemeral", "--env", "development"])?;
    assert!(ls_eph_out.contains("My Vault  (ctr-root)"));
    assert!(ls_eph_out.contains("Team Space  (ctr-team)"));
    assert_eq!(dev_server.counters.logout_calls.load(Ordering::Relaxed), 1);
    held_dev.close_now();
    Ok(())
}
