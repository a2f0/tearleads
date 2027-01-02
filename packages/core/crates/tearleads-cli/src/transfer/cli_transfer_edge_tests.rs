use std::fs;

use crate::cli_transfer_tests::TransferBench;
use crate::error::CliError;
use crate::test_support::MockIo;

/// Writes a folder with a secret file and a subfolder to restore, and returns its path.
pub(crate) fn write_nested_secrets(bench: &TransferBench) -> Result<String, CliError> {
    let src = bench.tmp.path().join("src");
    fs::create_dir_all(src.join("nested"))?;
    fs::write(src.join("app.env"), "FOO=bar\n")?;
    fs::write(src.join("nested/note.txt"), "hello")?;
    Ok(src.to_string_lossy().into_owned())
}

#[test]
fn online_ls_verifies_recovery_key_authored_folders_and_export_refuses_unsynced_names()
-> Result<(), CliError> {
    let mut bench = TransferBench::start(0x67, "transfer-edge")?;
    let src_s = write_nested_secrets(&bench)?;

    // Create recovery-key-authored (`signing-key:<root_fp>`) containers & docs.
    let mut restore_io = MockIo::new();
    bench.run(
        &mut restore_io,
        &[
            "restore-matrix-secrets",
            &src_s,
            "--name",
            "Recovery Authored",
            "--ephemeral",
        ],
    )?;

    // `tearleads ls --ephemeral` uses shared `online_sync` / `CliSyncSession::bootstrap`
    // (not `sync_transfer`) and must verify those `signing-key:<root_fp>` containers!
    let mut ls_io = MockIo::new();
    bench.run(&mut ls_io, &["ls", "--ephemeral"])?;
    let ls_out = ls_io.stdout_str();
    assert!(ls_out.contains("Recovery Authored"), "ls stdout: {ls_out}");
    assert!(ls_out.contains("nested"), "ls stdout: {ls_out}");

    // Drop the child container's metadata doc on the mock server to simulate a
    // folder whose name has not reached this device yet (`metadataDocument: null`).
    {
        let mut st = bench.server.lock()?;
        let top_meta_id = st
            .containers
            .values()
            .find(|c| c.parent_id.as_deref() == Some("ctr-root"))
            .map(|c| c.meta_doc_id.clone())
            .ok_or_else(|| CliError::Runtime("missing created top folder".to_owned()))?;
        let _ = st.meta_docs.remove(&top_meta_id);
    }

    // Both `export-matrix-secrets` and `export-keepass` must refuse with NAMES_PENDING!
    let dest_dir = bench.tmp.path().join("out-unsynced");
    let dest_dir_s = dest_dir.to_string_lossy().into_owned();
    let mut ems_io = MockIo::new();
    let ems_err = bench.run(
        &mut ems_io,
        &[
            "export-matrix-secrets",
            &dest_dir_s,
            "--name",
            "Recovery Authored",
        ],
    );
    assert!(
        ems_err
            .as_ref()
            .err()
            .is_some_and(|e| e.to_string().contains("Some folder names have not reached")),
        "expected NAMES_PENDING for export-matrix-secrets, got: {ems_err:?}"
    );
    assert!(!dest_dir.exists());

    let dest_kdbx = bench.tmp.path().join("out-unsynced.kdbx");
    let dest_kdbx_s = dest_kdbx.to_string_lossy().into_owned();
    let mut ekp_io = MockIo::with_secret("export-pw");
    let ekp_err = bench.run(
        &mut ekp_io,
        &[
            "export-keepass",
            &dest_kdbx_s,
            "--name",
            "Recovery Authored",
        ],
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
    let mut bench = TransferBench::start(0x68, "transfer-misnamed")?;
    let src_s = write_nested_secrets(&bench)?;
    bench.run(
        &mut MockIo::new(),
        &[
            "restore-matrix-secrets",
            &src_s,
            "--name",
            "Restored",
            "--ephemeral",
        ],
    )?;
    {
        let mut st = bench.server.lock()?;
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

    let dest = bench.tmp.path().join("out");
    let dest_s = dest.to_string_lossy().into_owned();
    bench.run(
        &mut MockIo::new(),
        &["export-matrix-secrets", &dest_s, "--name", "Restored"],
    )?;
    assert_eq!(fs::read_to_string(dest.join("app.env"))?, "FOO=bar\n");
    assert_eq!(fs::read_to_string(dest.join("nested/note.txt"))?, "hello");
    Ok(())
}
