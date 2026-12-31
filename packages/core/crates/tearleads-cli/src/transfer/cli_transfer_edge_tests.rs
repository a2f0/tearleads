use std::fs;

use tearleads_host::targets::TargetName;

use crate::cli_transfer_mock_server::TransferMockServer;
use crate::cli_transfer_tests::make_transfer_env;
use crate::error::CliError;
use crate::runner::run_cli;
use crate::test_support::{MockIo, TempDirGuard, argv};

#[test]
fn online_ls_verifies_recovery_key_authored_folders_and_export_refuses_unsynced_names()
-> Result<(), CliError> {
    let fill = 0x67;
    let server = TransferMockServer::start(fill, TargetName::Development.api_origin().to_owned())?;
    let tmp = TempDirGuard::new("transfer-edge")?;
    let data_dir = tmp.path().join("data");
    fs::create_dir_all(&data_dir)?;
    let mut env = make_transfer_env(Some(data_dir), &server, fill)?;

    let src = tmp.path().join("src");
    fs::create_dir_all(src.join("nested"))?;
    fs::write(src.join("app.env"), "FOO=bar\n")?;
    fs::write(src.join("nested/note.txt"), "hello")?;
    let src_s = src.to_string_lossy().into_owned();

    // Create recovery-key-authored (`signing-key:<root_fp>`) containers & docs.
    let mut restore_io = MockIo::new();
    run_cli(
        &argv(&[
            "restore-matrix-secrets",
            &src_s,
            "--name",
            "Recovery Authored",
            "--ephemeral",
            "--env",
            "development",
        ]),
        &mut env,
        &mut restore_io,
    )?;

    // `tearleads ls --ephemeral` uses shared `online_sync` / `CliSyncSession::bootstrap`
    // (not `sync_transfer`) and must verify those `signing-key:<root_fp>` containers!
    let mut ls_io = MockIo::new();
    run_cli(
        &argv(&["ls", "--ephemeral", "--env", "development"]),
        &mut env,
        &mut ls_io,
    )?;
    let ls_out = ls_io.stdout_str();
    assert!(ls_out.contains("Recovery Authored"), "ls stdout: {ls_out}");
    assert!(ls_out.contains("nested"), "ls stdout: {ls_out}");

    // Drop the child container's metadata doc on the mock server to simulate a
    // folder whose name has not reached this device yet (`metadataDocument: null`).
    {
        let mut st = server
            .state
            .lock()
            .map_err(|_| CliError::Runtime("mock server lock poisoned".to_owned()))?;
        let top_meta_id = st
            .containers
            .values()
            .find(|c| c.parent_id.as_deref() == Some("ctr-root"))
            .map(|c| c.meta_doc_id.clone())
            .ok_or_else(|| CliError::Runtime("missing created top folder".to_owned()))?;
        let _ = st.meta_docs.remove(&top_meta_id);
    }

    // Both `export-matrix-secrets` and `export-keepass` must refuse with NAMES_PENDING!
    let dest_dir = tmp.path().join("out-unsynced");
    let dest_dir_s = dest_dir.to_string_lossy().into_owned();
    let mut ems_io = MockIo::new();
    let ems_err = run_cli(
        &argv(&[
            "export-matrix-secrets",
            &dest_dir_s,
            "--name",
            "Recovery Authored",
            "--env",
            "development",
        ]),
        &mut env,
        &mut ems_io,
    );
    assert!(
        ems_err
            .as_ref()
            .err()
            .is_some_and(|e| e.to_string().contains("Some folder names have not reached")),
        "expected NAMES_PENDING for export-matrix-secrets, got: {ems_err:?}"
    );
    assert!(!dest_dir.exists());

    let dest_kdbx = tmp.path().join("out-unsynced.kdbx");
    let dest_kdbx_s = dest_kdbx.to_string_lossy().into_owned();
    let mut ekp_io = MockIo::with_secret("export-pw");
    let ekp_err = run_cli(
        &argv(&[
            "export-keepass",
            &dest_kdbx_s,
            "--name",
            "Recovery Authored",
            "--env",
            "development",
        ]),
        &mut env,
        &mut ekp_io,
    );
    assert!(
        ekp_err
            .as_ref()
            .err()
            .is_some_and(|e| e.to_string().contains("Some folder names have not reached")),
        "expected NAMES_PENDING for export-keepass, got: {ekp_err:?}"
    );
    assert!(!dest_kdbx.exists());
    Ok(())
}

/// The listing is unsigned. An export must not leave out a folder's name because
/// the listing named another document than the folder's signed head does.
#[test]
fn an_export_reads_the_name_document_that_the_signed_head_names() -> Result<(), CliError> {
    let fill = 0x68;
    let server = TransferMockServer::start(fill, TargetName::Development.api_origin().to_owned())?;
    let tmp = TempDirGuard::new("transfer-misnamed")?;
    let data_dir = tmp.path().join("data");
    fs::create_dir_all(&data_dir)?;
    let mut env = make_transfer_env(Some(data_dir), &server, fill)?;
    let src = tmp.path().join("src");
    fs::create_dir_all(src.join("nested"))?;
    fs::write(src.join("app.env"), "FOO=bar\n")?;
    fs::write(src.join("nested/note.txt"), "hello")?;
    let src_s = src.to_string_lossy().into_owned();
    let mut run = |args: &[&str]| run_cli(&argv(args), &mut env, &mut MockIo::new());
    run(&[
        "restore-matrix-secrets",
        &src_s,
        "--name",
        "Restored",
        "--ephemeral",
        "--env",
        "development",
    ])?;
    {
        let mut st = server
            .state
            .lock()
            .map_err(|_| CliError::Runtime("mock server lock poisoned".to_owned()))?;
        let top = st
            .containers
            .values()
            .find(|c| c.parent_id.as_deref() == Some("ctr-root"))
            .map(|c| (c.id.clone(), c.meta_doc_id.clone()))
            .ok_or_else(|| CliError::Runtime("missing top folder".to_owned()))?;
        let nested = st
            .containers
            .values()
            .find(|c| c.parent_id.as_deref() == Some(top.0.as_str()))
            .map(|c| (c.id.clone(), c.meta_doc_id.clone()))
            .ok_or_else(|| CliError::Runtime("missing nested folder".to_owned()))?;
        st.misnamed = [(top.0, nested.1), (nested.0, top.1)].into();
    }

    let dest = tmp.path().join("out");
    let dest_s = dest.to_string_lossy().into_owned();
    run(&[
        "export-matrix-secrets",
        &dest_s,
        "--name",
        "Restored",
        "--env",
        "development",
    ])?;
    assert_eq!(fs::read_to_string(dest.join("app.env"))?, "FOO=bar\n");
    assert_eq!(fs::read_to_string(dest.join("nested/note.txt"))?, "hello");
    Ok(())
}
