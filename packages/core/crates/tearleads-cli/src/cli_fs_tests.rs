use std::fs;
use std::io::Cursor;

use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
use tearleads_client::repos::history::{HistoryUpdateState, list_history_tail_updates};
use tearleads_engine::backup::pipeline::export_local_backup;
use tearleads_engine::backup::{BackupSourceMetadata, ExportLocalBackupOptions};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::SyncError;
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::NativeRng;
use tearleads_host::targets::TargetName;

use crate::cli_backup_fs_tests::{make_saved_env, seed_rich_account_store};
use crate::error::CliError;
use crate::io_ctx::{format_cli_error, read_bounded_secret, read_bounded_utf8};
use crate::runner::run_cli;
use crate::test_support::{MockIo, TempDirGuard, argv, make_identity};

#[test]
fn fs_ls_stat_cat_tree_export_and_update_note_end_to_end() -> Result<(), CliError> {
    let id = make_identity(0x55)?;
    let tmp = TempDirGuard::new("vfs")?;
    let data_dir = tmp.path().join("data");
    fs::create_dir_all(&data_dir)?;
    seed_rich_account_store(&data_dir, &id)?;
    let mut env = make_saved_env(data_dir.clone(), &id)?;

    let mut ls_io = MockIo::new();
    run_cli(&argv(&["fs", "ls", "/Projects"]), &mut env, &mut ls_io)?;
    let ls_out = ls_io.stdout_str();
    assert!(ls_out.contains("Plan.md"));
    assert!(ls_out.contains("prod.env"));
    assert!(ls_out.contains("Plan.md.attachments"));

    let mut stat_io = MockIo::new();
    run_cli(
        &argv(&["fs", "stat", "/Projects/Plan.md"]),
        &mut env,
        &mut stat_io,
    )?;
    assert!(stat_io.stdout_str().contains("writable  true"));

    let mut cat_env = MockIo::new();
    run_cli(
        &argv(&["fs", "cat", "/Projects/prod.env"]),
        &mut env,
        &mut cat_env,
    )?;
    assert!(cat_env.stdout_str().contains("API_KEY=secret-val"));

    let mut tree_io = MockIo::new();
    run_cli(&argv(&["fs", "tree", "/"]), &mut env, &mut tree_io)?;
    assert!(tree_io.stdout_str().contains("Projects/"));

    // Export subtree safely
    let export_dir = tmp.path().join("exported");
    let export_s = export_dir.to_string_lossy().into_owned();
    let mut exp_io = MockIo::new();
    run_cli(
        &argv(&["fs", "export", "/Projects", &export_s]),
        &mut env,
        &mut exp_io,
    )?;
    assert_eq!(
        fs::read_to_string(export_dir.join("Plan.md"))?,
        "Plan\n\nInitial body\n"
    );
    assert_eq!(
        fs::read(export_dir.join("Plan.md.attachments").join("diagram.bin"))?,
        b"hello-encrypted-attachment-bytes"
    );

    // Update note from stdin twice; verify content readback + distinct queued history entries
    let mut upd1 = MockIo::new();
    upd1.stdin_body = "Plan\n\nUpdated body v1\n".to_owned();
    run_cli(
        &argv(&["fs", "update-note", "/Projects", "Plan.md"]),
        &mut env,
        &mut upd1,
    )?;
    assert!(upd1.stdout_str().contains("Updated Plan.md"));

    let mut upd2 = MockIo::new();
    upd2.stdin_body = "Plan\n\nUpdated body v2\n".to_owned();
    run_cli(
        &argv(&["fs", "update-note", "/Projects", "Plan.md"]),
        &mut env,
        &mut upd2,
    )?;

    let mut cat_after = MockIo::new();
    run_cli(
        &argv(&["fs", "cat", "/Projects/Plan.md"]),
        &mut env,
        &mut cat_after,
    )?;
    assert_eq!(cat_after.stdout_str(), "Plan\n\nUpdated body v2\n");

    // Verify both queued Loro history entries exist with distinct update IDs.
    let mut store = NativeAccountStore::open_persistent(
        &data_dir,
        TargetName::Production,
        &id.fingerprint,
        &id.secret_key,
        1_700_000_000_000,
    )?;
    let history = list_history_tail_updates(store.db_mut(), "documents", "doc-plan")?;
    store.close_now();
    assert_eq!(history.len(), 3);
    let [_, u1, u2] = history.as_slice() else {
        return Err(CliError::Runtime(
            "expected exactly 3 history entries".to_owned(),
        ));
    };
    assert_ne!(u1.id, u2.id);
    assert!(matches!(
        u1.state,
        HistoryUpdateState::QueuedLocal {
            partial: Some(_),
            ..
        }
    ));
    assert!(matches!(
        u2.state,
        HistoryUpdateState::QueuedLocal {
            partial: Some(_),
            ..
        }
    ));
    Ok(())
}

#[test]
fn bounded_reader_helpers_and_error_sanitization_guard_untrusted_inputs() -> Result<(), CliError> {
    // 1. Bounded UTF-8 reader enforces exact byte cap and UTF-8 validity.
    assert_eq!(read_bounded_utf8(Cursor::new(b"hello"), 5)?, "hello");
    let over_utf8 = read_bounded_utf8(Cursor::new(b"hello!"), 5).err();
    assert!(
        matches!(over_utf8, Some(CliError::Runtime(ref m)) if m.contains("exceeds maximum supported size")),
        "expected bounded UTF-8 size refusal, got {over_utf8:?}"
    );
    let bad_utf8 = read_bounded_utf8(Cursor::new(&[0xFF_u8, 0xFE_u8]), 8).err();
    assert!(
        matches!(bad_utf8, Some(CliError::Runtime(ref m)) if m.contains("not valid UTF-8")),
        "expected UTF-8 refusal, got {bad_utf8:?}"
    );

    // 2. Bounded secret reader trims CRLF, rejects EOF, and rejects oversized lines.
    assert_eq!(
        read_bounded_secret(Cursor::new(b"pass123\r\nignored"), 16)?.as_str(),
        "pass123"
    );
    assert!(read_bounded_secret(Cursor::new(b""), 16).is_err());
    let over_secret = read_bounded_secret(Cursor::new(b"1234567\n"), 6).err();
    assert!(
        matches!(over_secret, Some(CliError::Runtime(ref m)) if m.contains("exceeds maximum supported size")),
        "expected secret size refusal, got {over_secret:?}"
    );

    // 3. Final error formatter escapes ESC & bidi overrides from both server errors
    // and malicious `.tbu` manifest fingerprints (even with multi-byte UTF-8).
    let srv_err = CliError::Sync(SyncError::HttpStatus {
        status: 400,
        code: Some("bad_request".to_owned()),
        message: "bad\x1b[31m\u{202e}msg".to_owned(),
        retry_after_ms: None,
        body: None,
    });
    let formatted_srv = format_cli_error(&srv_err);
    assert!(!formatted_srv.contains('\x1b'));
    assert!(!formatted_srv.contains('\u{202e}'));
    assert!(formatted_srv.contains("\\u{001b}") && formatted_srv.contains("\\u{202e}"));

    let id = make_identity(0x99)?;
    let tmp = TempDirGuard::new("hostile-fp")?;
    let data_dir = tmp.path().join("data");
    fs::create_dir_all(&data_dir)?;
    let mut env = make_saved_env(data_dir.clone(), &id)?;
    let mut store = NativeAccountStore::open_ephemeral(
        TargetName::Production,
        &id.fingerprint,
        1_700_000_000_000,
    )?;
    let hostile_fp = "\x1b[31m\u{202e}ééééééééééTAIL_LEAK";
    let (db, blobs) = store.split_mut();
    let exported = export_local_backup(
        db,
        blobs,
        &PureRustBulkCrypto,
        &mut NativeRng,
        &ExportLocalBackupOptions {
            password: None,
            kdf_iterations: None,
            include_blobs: false,
            created_at: "2026-04-01T12:00:00.000Z",
            source: BackupSourceMetadata {
                database_id: None,
                signing_fingerprint: Some(hostile_fp.to_owned()),
                user_agent: None,
            },
        },
    )?;
    store.close_now();
    let hostile_tbu = tmp.path().join("hostile.tbu");
    fs::write(&hostile_tbu, &exported.bytes)?;

    let mut tty_io = MockIo::new();
    tty_io.is_tty = true;
    let err = run_cli(
        &argv(&["restore", &hostile_tbu.to_string_lossy()]),
        &mut env,
        &mut tty_io,
    )
    .err()
    .ok_or_else(|| CliError::Runtime("expected cross-identity error".to_owned()))?;
    let safe_err = format_cli_error(&err);
    assert!(!safe_err.contains('\x1b'));
    assert!(!safe_err.contains('\u{202e}'));
    assert!(!safe_err.contains("TAIL_LEAK"));
    assert!(safe_err.contains("\\u{001b}"));
    Ok(())
}

#[test]
fn ls_renders_cyclic_and_self_parented_containers_without_dropping() -> Result<(), CliError> {
    let id = make_identity(0xAA)?;
    let tmp = TempDirGuard::new("cycles")?;
    let data_dir = tmp.path().join("data");
    fs::create_dir_all(&data_dir)?;
    let mut env = make_saved_env(data_dir.clone(), &id)?;
    let now = "2026-04-01T12:00:00.000Z";
    let mut store = NativeAccountStore::open_persistent(
        &data_dir,
        TargetName::Production,
        &id.fingerprint,
        &id.secret_key,
        1_700_000_000_000,
    )?;
    for (cid, parent, name) in [
        ("c-a", "c-b", "Alpha"),
        ("c-b", "c-a", "Beta"),
        ("c-self", "c-self", "SelfLoop"),
    ] {
        upsert_container(
            store.db_mut(),
            &ContainerRecord {
                id: cid.to_owned(),
                organization_id: "org-cyc".to_owned(),
                parent_id: Some(parent.to_owned()),
                metadata_document_id: None,
                system_slot: None,
                display_name: Some(name.to_owned()),
                icon: None,
                effective_access_level: "write".to_owned(),
                root_lane_member: false,
                local_created_at: now.to_owned(),
                local_updated_at: now.to_owned(),
                server_created_at: None,
                server_updated_at: None,
            },
        )?;
    }
    store.close_now();

    let mut ls_io = MockIo::new();
    run_cli(&argv(&["ls", "--offline"]), &mut env, &mut ls_io)?;
    let out = ls_io.stdout_str();
    assert!(out.contains("Alpha  (c-a)"));
    assert!(out.contains("Beta  (c-b)"));
    assert!(out.contains("SelfLoop  (c-self)"));
    Ok(())
}
