use std::fs;

use tearleads_client::repos::history::{HistoryUpdateState, list_history_tail_updates};
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::targets::TargetName;

use crate::cli_backup_fs_tests::{make_saved_env, seed_rich_account_store};
use crate::error::CliError;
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
