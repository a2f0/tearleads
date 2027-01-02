use std::fs;
use std::path::Path;

use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, upsert_attachment_blob_projection,
};
use tearleads_client::repos::containers::upsert_container;
use tearleads_client::repos::documents::upsert_document;
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, SettledTailOrigin, append_history_updates,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_engine::blobs::envelope::ENCRYPTED_BLOB_CHUNK_SIZE;
use tearleads_engine::blobs::{BlobStorePort, SliceBlobSource};
use tearleads_engine::crdt::document_shape::{
    DocumentAttachment, add_document_attachments, initialize_document_kind, set_document_text,
};
use tearleads_engine::crdt::{
    create_document_with_peer_id, encode_base64, encode_version_vector, export_all_updates,
};
use tearleads_engine::materializer::{
    DocumentMaterializationInput, materialize_document_projections,
};
use tearleads_engine::sync::hex_lower;
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::disk_paths::{clear_store, store_location};
use tearleads_host::keychain::MemoryKeychain;
use tearleads_host::targets::TargetName;

use crate::cli_backup_fs_tests::make_saved_env;
use crate::error::CliError;
use crate::io_ctx::CliEnv;
use crate::runner::{NativeHttpFactory, run_cli};
use crate::test_support::{
    MockIo, TempDirGuard, TestIdentity, argv, local_document, local_folder, make_identity, run_on,
    run_stdout, run_with_secret,
};

const NOW: &str = "2026-04-01T12:00:00.000Z";

fn seed_media_doc(
    store: &mut NativeAccountStore,
    blob_len: u64,
    blob_sha: &str,
) -> Result<(), CliError> {
    let doc = create_document_with_peer_id(77).map_err(CliError::runtime)?;
    initialize_document_kind(&doc, "note").map_err(CliError::runtime)?;
    set_document_text(&doc, "Large\n\nMulti-chunk attachment\n").map_err(CliError::runtime)?;
    add_document_attachments(
        &doc,
        &[DocumentAttachment {
            slot_id: "slot-big".to_owned(),
            name: "video.bin".to_owned(),
            mime_type: Some("application/octet-stream".to_owned()),
            byte_length: blob_len,
            content_sha256: blob_sha.to_owned(),
        }],
    )
    .map_err(CliError::runtime)?;
    let updates = export_all_updates(&doc).map_err(CliError::runtime)?;
    let vv = encode_version_vector(&doc);
    let _ = upsert_document(
        store.db_mut(),
        &local_document("doc-big", "srv-big", vv, NOW),
    )?;
    append_history_updates(
        store.db_mut(),
        &[DocumentHistoryUpdate {
            id: "seed:big".to_owned(),
            app_kind: "documents".to_owned(),
            local_id: "doc-big".to_owned(),
            update_data: encode_base64(&updates),
            created_at: NOW.to_owned(),
            state: HistoryUpdateState::SettledTail {
                origin: SettledTailOrigin::Remote,
                rekey_count: 0,
            },
        }],
    )?;
    let _ = materialize_document_projections(
        store.db_mut(),
        &doc,
        &DocumentMaterializationInput {
            local_id: "doc-big",
            document_id: Some("srv-big"),
            container_id: Some("c-media"),
            organization_id: Some("org-1"),
            icon: None,
            updated_at: NOW,
        },
    )
    .map_err(CliError::runtime)?;
    Ok(())
}

fn seed_large_attachment_store(
    data_dir: &Path,
    id: &TestIdentity,
    big_payload: &[u8],
) -> Result<(), CliError> {
    let blob_sha = hex_lower(&sha256_bytes(big_payload));
    let mut store = id.open_store(data_dir, TargetName::Production)?;
    upsert_container(
        store.db_mut(),
        &local_folder("c-media", "org-1", "Media", NOW),
    )?;
    seed_media_doc(
        &mut store,
        u64::try_from(big_payload.len()).unwrap_or(0),
        &blob_sha,
    )?;
    let (db, blobs) = store.split_mut();
    blobs
        .write_byte_source("blob-big-6m", &SliceBlobSource(big_payload))
        .map_err(CliError::runtime)?;
    upsert_attachment_blob_projection(
        db,
        &AttachmentBlobProjectionRecord {
            local_id: "doc-big".to_owned(),
            slot_id: "slot-big".to_owned(),
            blob_id: Some("b-6m".to_owned()),
            storage_key: "blob-big-6m".to_owned(),
            mime_type: Some("application/octet-stream".to_owned()),
            byte_length: i64::try_from(big_payload.len()).unwrap_or(0),
            content_sha256: blob_sha,
            updated_at: NOW.to_owned(),
            detached_at: None,
        },
    )?;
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
