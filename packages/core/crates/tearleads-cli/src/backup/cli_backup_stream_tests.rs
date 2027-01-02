use std::fs;
use std::path::Path;

use tearleads_client::repos::containers::upsert_container;
use tearleads_engine::blobs::envelope::ENCRYPTED_BLOB_CHUNK_SIZE;
use tearleads_engine::blobs::{BlobStorePort, SliceBlobSource};
use tearleads_engine::crdt::create_document_with_peer_id;
use tearleads_engine::crdt::document_shape::{
    add_document_attachments, initialize_document_kind, set_document_text,
};
use tearleads_host::disk_paths::{clear_store, store_location};
use tearleads_host::keychain::MemoryKeychain;
use tearleads_host::targets::TargetName;

use crate::cli_backup_fs_tests::{
    binary_attachment, make_saved_env, record_stored_blob, store_synced_doc,
};
use crate::error::CliError;
use crate::io_ctx::CliEnv;
use crate::runner::{NativeHttpFactory, run_cli};
use crate::test_support::{
    MockIo, TempDirGuard, TestIdentity, argv, local_folder, make_identity, run_on, run_stdout,
    run_with_secret,
};

const NOW: &str = "2026-04-01T12:00:00.000Z";

fn seed_large_attachment_store(
    data_dir: &Path,
    id: &TestIdentity,
    big_payload: &[u8],
) -> Result<(), CliError> {
    let mut store = id.open_store(data_dir, TargetName::Production)?;
    upsert_container(
        store.db_mut(),
        &local_folder("c-media", "org-1", "Media", NOW),
    )?;
    let att = binary_attachment("slot-big", "video.bin", big_payload);
    let doc = create_document_with_peer_id(77).map_err(CliError::runtime)?;
    initialize_document_kind(&doc, "note").map_err(CliError::runtime)?;
    set_document_text(&doc, "Large\n\nMulti-chunk attachment\n").map_err(CliError::runtime)?;
    add_document_attachments(&doc, std::slice::from_ref(&att)).map_err(CliError::runtime)?;
    store_synced_doc(&mut store, &doc, "doc-big", "srv-big", "c-media")?;
    let (db, blobs) = store.split_mut();
    blobs
        .write_byte_source("blob-big-6m", &SliceBlobSource(big_payload))
        .map_err(CliError::runtime)?;
    record_stored_blob(db, "doc-big", &att, "b-6m", "blob-big-6m")?;
    store.close_now();
    Ok(())
}

fn verify_path_refusals(
    tmp_dir: &Path,
    archive: &Path,
    env: &mut CliEnv<MemoryKeychain, NativeHttpFactory>,
) -> Result<(), CliError> {
    #[cfg(unix)]
    {
        let link_path = tmp_dir.join("symlink.tbu");
        std::os::unix::fs::symlink(archive, &link_path)?;
        let link_s = link_path.to_string_lossy().into_owned();

        let bk_err = run_stdout(
            env,
            &["backup", &link_s, "--offline", "--no-password", "--force"],
        )
        .err();
        assert!(
            matches!(bk_err, Some(CliError::Runtime(ref m)) if m.contains("non-regular")),
            "expected symlink refusal on backup, got {bk_err:?}"
        );

        let rst_err = run_stdout(env, &["restore", &link_s, "--inspect"]).err();
        assert!(
            matches!(rst_err, Some(CliError::Runtime(ref m)) if m.contains("non-regular")),
            "expected symlink refusal on restore, got {rst_err:?}"
        );
    }
    #[cfg(not(unix))]
    let _ = archive;

    let missing_out = tmp_dir.join("no-such-dir").join("vault.tbu");
    let missing_s = missing_out.to_string_lossy().into_owned();
    let mut missing_io = MockIo::new();
    assert!(
        run_cli(
            &argv(&["backup", &missing_s, "--offline", "--no-password"]),
            env,
            &mut missing_io,
        )
        .is_err()
    );
    Ok(())
}

#[test]
fn cli_streaming_multi_chunk_backup_dir_output_inspect_and_restore_roundtrip()
-> Result<(), CliError> {
    let id = make_identity(0x9A)?;
    let (tmp, data_dir) = TempDirGuard::with_data_dir("cli-stream-bk")?;

    let big_len = ENCRYPTED_BLOB_CHUNK_SIZE + 1024 * 1024;
    let big_payload: Vec<u8> = (0..big_len)
        .map(|i| u8::try_from((i * 29 + 3) % 251).unwrap_or(0))
        .collect();
    seed_large_attachment_store(&data_dir, &id, &big_payload)?;

    let mut env = make_saved_env(data_dir.clone(), &id)?;
    let out_dir = tmp.path().join("exports");
    fs::create_dir_all(&out_dir)?;
    let out_dir_s = out_dir.to_string_lossy().into_owned();

    // 1. Existing directory operand writes `<dir>/tearleads-local-backup-*.tbu` with 0600 perms.
    let _ = run_with_secret(
        &mut env,
        "stream-pw-123",
        &["backup", &out_dir_s, "--offline"],
    )?;
    let mut files = Vec::new();
    for entry in fs::read_dir(&out_dir)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        assert!(!name.contains(".tmp."), "temp file leaked: {name}");
        files.push(entry.path());
    }
    assert_eq!(files.len(), 1);
    let archive = files
        .into_iter()
        .next()
        .ok_or_else(|| CliError::Runtime("missing generated backup".to_owned()))?;
    let archive_name = archive
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default();
    assert!(archive_name.starts_with("tearleads-local-backup-"));
    assert!(
        archive
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("tbu"))
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let mode = fs::metadata(&archive)?.permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    // 2. Inspect reads manifest from FileBlobSource.
    let archive_s = archive.to_string_lossy().into_owned();
    let inspect_io = run_with_secret(
        &mut env,
        "stream-pw-123",
        &["restore", &archive_s, "--inspect"],
    )?;
    assert!(inspect_io.stdout_str().contains("6.0 MiB"));

    // 3. Symlink and missing parent directory refusals.
    verify_path_refusals(tmp.path(), &archive, &mut env)?;

    // 4. Clear store, stream restore --force, and verify every byte of the 6 MiB attachment!
    let loc = store_location(&data_dir, TargetName::Production, &id.fingerprint)?;
    assert!(clear_store(&loc)?);
    let restore_io = run_with_secret(
        &mut env,
        "stream-pw-123",
        &["restore", &archive_s, "--force"],
    )?;
    assert!(restore_io.stdout_str().contains("1 blobs"));

    let cat_io = run_on(
        &mut env,
        MockIo::new(),
        &["fs", "cat", "/Media/Large.md.attachments/video.bin"],
    )?;
    assert_eq!(cat_io.stdout.len(), big_payload.len());
    assert_eq!(cat_io.stdout, big_payload);
    Ok(())
}

#[test]
fn cli_backup_refuses_existing_file_without_force_before_acquiring_lock() -> Result<(), CliError> {
    let id = make_identity(0x9B)?;
    let (tmp, data_dir) = TempDirGuard::with_data_dir("cli-bk-prelock")?;
    let mut env = make_saved_env(data_dir.clone(), &id)?;

    let existing = tmp.path().join("existing.tbu");
    fs::write(&existing, b"already-here")?;
    let existing_s = existing.to_string_lossy().into_owned();

    // Hold the exclusive StoreLock open; backup without --force must reject the
    // existing destination BEFORE trying to acquire StoreLock (not StoreBusy).
    let mut held = id.open_store(&data_dir, TargetName::Production)?;
    let err = run_stdout(
        &mut env,
        &["backup", &existing_s, "--offline", "--no-password"],
    )
    .err();
    held.close_now();
    assert!(
        matches!(err, Some(CliError::Runtime(ref msg)) if msg.contains("already exists; pass --force to overwrite")),
        "expected pre-lock overwrite refusal, got {err:?}"
    );
    Ok(())
}
