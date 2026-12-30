//! End-to-end Rust tests for stateful `EngineBackupService` binary Protobuf
//! RPCs (`.tbu` v19 export/inspect/restore and chunked streaming without base64).

use tearleads_proto::engine::v1::{
    AbortBackupSessionRequest, AbortBackupSessionResponse, AppendBackupRestoreChunkRequest,
    AppendBackupRestoreChunkResponse, BeginBackupExportRequest, BeginBackupExportResponse,
    BeginBackupRestoreRequest, BeginBackupRestoreResponse, ExportBackupRequest,
    ExportBackupResponse, FinishBackupExportRequest, FinishBackupExportResponse,
    FinishBackupRestoreRequest, FinishBackupRestoreResponse, InspectBackupRequest,
    InspectBackupResponse, InstallBlobKeyRequest, InstallBlobKeyResponse,
    OpenDocumentSessionRequest, OpenDocumentSessionResponse, ReadBackupExportChunkRequest,
    ReadBackupExportChunkResponse, ReadBlobRequest, ReadBlobResponse, RestoreBackupRequest,
    RestoreBackupResponse, SaveDocumentResponse, UpsertContainerRequest, UpsertContainerResponse,
    WriteBlobRequest, WriteBlobResponse,
};
use tearleads_proto::v1::ErrorCode;
use tearleads_viewmodels::slice::SliceId;

use crate::test_host::{attachment_input_proto, save_doc_proto_req};
use crate::tests_proto_dispatch::ProtoHarness;

const INSTALL_KEY: &str = "tearleads.engine.v1.EngineSystemService/InstallBlobKey";
const WRITE_BLOB: &str = "tearleads.engine.v1.EngineBlobService/WriteBlob";
const READ_BLOB: &str = "tearleads.engine.v1.EngineBlobService/ReadBlob";
const EXPORT_BACKUP: &str = "tearleads.engine.v1.EngineBackupService/ExportBackup";
const INSPECT_BACKUP: &str = "tearleads.engine.v1.EngineBackupService/InspectBackup";
const RESTORE_BACKUP: &str = "tearleads.engine.v1.EngineBackupService/RestoreBackup";
const BEGIN_EXPORT: &str = "tearleads.engine.v1.EngineBackupService/BeginBackupExport";
const READ_EXPORT_CHUNK: &str = "tearleads.engine.v1.EngineBackupService/ReadBackupExportChunk";
const FINISH_EXPORT: &str = "tearleads.engine.v1.EngineBackupService/FinishBackupExport";
const BEGIN_RESTORE: &str = "tearleads.engine.v1.EngineBackupService/BeginBackupRestore";
const APPEND_RESTORE_CHUNK: &str =
    "tearleads.engine.v1.EngineBackupService/AppendBackupRestoreChunk";
const FINISH_RESTORE: &str = "tearleads.engine.v1.EngineBackupService/FinishBackupRestore";
const ABORT_SESSION: &str = "tearleads.engine.v1.EngineBackupService/AbortBackupSession";

fn install_backup_key(h: &mut ProtoHarness) -> Result<(), Box<dyn std::error::Error>> {
    let _: InstallBlobKeyResponse = h.call(
        INSTALL_KEY,
        &InstallBlobKeyRequest {
            blob_key: vec![0x5a_u8; 32],
            blob_namespace: "proto-backup-ns".to_owned(),
            allow_local_seeding: false,
        },
    )?;
    Ok(())
}

fn seed_backup_source() -> Result<ProtoHarness, Box<dyn std::error::Error>> {
    let mut h = ProtoHarness::open_migrated()?;
    install_backup_key(&mut h)?;
    let payload = vec![0xbe_u8; 2_500];
    let _: WriteBlobResponse = h.call(
        WRITE_BLOB,
        &WriteBlobRequest {
            storage_key: "attachments/doc-bk/bin".to_owned(),
            data: payload.clone(),
            encryption: None,
        },
    )?;
    let sha = tearleads_engine::sync::hex_lower(&tearleads_core::hash::sha256_bytes(&payload));
    let _: UpsertContainerResponse = h.call(
        "tearleads.engine.v1.EngineContainerService/UpsertContainer",
        &UpsertContainerRequest {
            id: "ctr-bk".to_owned(),
            organization_id: "org-bk".to_owned(),
            display_name: Some("Backups".to_owned()),
            ..UpsertContainerRequest::default()
        },
    )?;
    let mut save_req = save_doc_proto_req(
        "doc-bk",
        "proto-bk-seed",
        Some("ctr-bk"),
        None,
        None,
        Some(&"protobuf binary backup body ".repeat(80)),
    );
    save_req.attachments = vec![attachment_input_proto(
        "slot-1",
        Some("attachments/doc-bk/bin"),
        Some("blob-bk"),
        "file.bin",
        Some("application/octet-stream"),
        u64::try_from(payload.len())?,
        &sha,
    )];
    let _: SaveDocumentResponse = h.call(
        "tearleads.engine.v1.EngineDocumentService/SaveDocument",
        &save_req,
    )?;
    Ok(h)
}

fn seed_restore_target_with_session() -> Result<ProtoHarness, Box<dyn std::error::Error>> {
    let mut dst = ProtoHarness::open_migrated()?;
    install_backup_key(&mut dst)?;
    let save_req = save_doc_proto_req("stale-doc", "s", Some("ctr-old"), None, None, Some("old"));
    let _: SaveDocumentResponse = dst.call(
        "tearleads.engine.v1.EngineDocumentService/SaveDocument",
        &save_req,
    )?;
    let mut open_req = OpenDocumentSessionRequest::default();
    open_req.local_id = "stale-doc".to_owned();
    open_req.runtime_peer_seed = "s".to_owned();
    let _: OpenDocumentSessionResponse = dst.call(
        "tearleads.engine.v1.EngineDocumentSessionService/OpenDocumentSession",
        &open_req,
    )?;
    assert!(!dst.state.editing_sessions.is_empty());
    Ok(dst)
}

fn export_req(
    password: Option<&str>,
    allow_unencrypted: bool,
    kdf_iterations: Option<u32>,
) -> ExportBackupRequest {
    ExportBackupRequest {
        password: password.map(str::to_owned),
        allow_unencrypted,
        include_blobs: Some(true),
        kdf_iterations,
        database_id: None,
        signing_fingerprint: None,
        user_agent: None,
        encryption: None,
    }
}

fn assert_restored_blob(dst: &mut ProtoHarness) -> Result<(), Box<dyn std::error::Error>> {
    let read_blob: ReadBlobResponse = dst.call(
        READ_BLOB,
        &ReadBlobRequest {
            storage_key: "attachments/doc-bk/bin".to_owned(),
            encryption: None,
        },
    )?;
    assert_eq!(read_blob.data, Some(vec![0xbe_u8; 2_500]));
    Ok(())
}

#[test]
fn proto_oneshot_backup_export_inspect_restore_clears_sessions_and_bumps_slices()
-> Result<(), Box<dyn std::error::Error>> {
    let mut src = seed_backup_source()?;

    for req in [
        export_req(None, false, None),
        export_req(Some(""), false, None),
        export_req(Some("pw"), true, None),
        export_req(Some("pw"), false, Some(0)),
    ] {
        src.expect_err(EXPORT_BACKUP, &req, ErrorCode::InvalidArgument)?;
    }

    let exported: ExportBackupResponse = src.call(
        EXPORT_BACKUP,
        &ExportBackupRequest {
            password: Some("proto-backup-pass".to_owned()),
            allow_unencrypted: false,
            include_blobs: Some(true),
            kdf_iterations: Some(1_000),
            database_id: Some("db-proto".to_owned()),
            signing_fingerprint: Some("f".repeat(64)),
            user_agent: Some("proto-test".to_owned()),
            encryption: None,
        },
    )?;
    assert!(exported.archive.len() > 56);
    assert_eq!(exported.blob_count, 1);

    let inspected: InspectBackupResponse = src.call(
        INSPECT_BACKUP,
        &InspectBackupRequest {
            archive: exported.archive.clone(),
            password: Some("proto-backup-pass".to_owned()),
        },
    )?;
    assert!(inspected.encrypted);
    assert_eq!(inspected.version, 19);
    assert_eq!(inspected.blob_count, 1);
    assert_eq!(
        inspected.signing_fingerprint.as_deref(),
        Some("f".repeat(64).as_str())
    );

    let mut dst = seed_restore_target_with_session()?;
    let before_revs: Vec<(&str, u64)> = SliceId::ALL
        .iter()
        .map(|s| Ok((s.key(), dst.slice_rev(s.key())?.unwrap_or(0))))
        .collect::<Result<_, Box<dyn std::error::Error>>>()?;

    let restored: RestoreBackupResponse = dst.call(
        RESTORE_BACKUP,
        &RestoreBackupRequest {
            archive: exported.archive.clone(),
            password: Some("proto-backup-pass".to_owned()),
            allow_unencrypted: false,
            trust_domain: Some("https://api.tearleads.com".to_owned()),
            encryption: None,
        },
    )?;
    assert_eq!(restored.restored_blob_count, 1);
    assert!(dst.state.editing_sessions.is_empty());
    for (slice_key, before) in before_revs {
        assert!(
            dst.slice_rev(slice_key)?.unwrap_or(0) > before,
            "slice {slice_key} should bump on restore"
        );
    }
    assert_restored_blob(&mut dst)
}

type ExportedChunks = (Vec<Vec<u8>>, u64);

fn export_stream_chunks(
    src: &mut ProtoHarness,
    password: &str,
) -> Result<ExportedChunks, Box<dyn std::error::Error>> {
    let begin: BeginBackupExportResponse = src.call(
        BEGIN_EXPORT,
        &BeginBackupExportRequest {
            password: Some(password.to_owned()),
            allow_unencrypted: false,
            include_blobs: Some(true),
            kdf_iterations: Some(1_000),
            chunk_size_bytes: Some(1024),
            database_id: None,
            signing_fingerprint: None,
            user_agent: None,
            encryption: None,
        },
    )?;
    assert!(begin.chunk_count >= 2);

    let mut chunks = Vec::new();
    let mut total_read = 0_u64;
    loop {
        let idx = u32::try_from(chunks.len())?;
        let chunk: ReadBackupExportChunkResponse = src.call(
            READ_EXPORT_CHUNK,
            &ReadBackupExportChunkRequest {
                session_id: begin.session_id.clone(),
                chunk_index: Some(idx),
            },
        )?;
        assert_eq!(chunk.chunk_index, idx);
        assert_eq!(chunk.byte_length as usize, chunk.data.len());
        total_read += u64::from(chunk.byte_length);
        assert_eq!(chunk.bytes_read, total_read);
        if idx == 0 {
            let reread: ReadBackupExportChunkResponse = src.call(
                READ_EXPORT_CHUNK,
                &ReadBackupExportChunkRequest {
                    session_id: begin.session_id.clone(),
                    chunk_index: Some(0),
                },
            )?;
            assert_eq!(reread.data, chunk.data);
            assert_eq!(reread.bytes_read, total_read);
            src.expect_err(
                READ_EXPORT_CHUNK,
                &ReadBackupExportChunkRequest {
                    session_id: begin.session_id.clone(),
                    chunk_index: Some(5),
                },
                ErrorCode::InvalidArgument,
            )?;
        }
        chunks.push(chunk.data.clone());
        if chunk.done {
            break;
        }
    }
    assert_eq!(total_read, begin.total_bytes);

    let finished: FinishBackupExportResponse = src.call(
        FINISH_EXPORT,
        &FinishBackupExportRequest {
            session_id: begin.session_id.clone(),
        },
    )?;
    assert!(finished.completed);
    src.expect_err(
        FINISH_EXPORT,
        &FinishBackupExportRequest {
            session_id: begin.session_id,
        },
        ErrorCode::NotFound,
    )?;
    Ok((chunks, begin.total_bytes))
}

fn append_req(
    session_id: &str,
    data: Vec<u8>,
    chunk_index: u32,
) -> AppendBackupRestoreChunkRequest {
    AppendBackupRestoreChunkRequest {
        session_id: session_id.to_owned(),
        data,
        chunk_index: Some(chunk_index),
    }
}

fn restore_stream_chunks(
    dst: &mut ProtoHarness,
    session_id: &str,
    chunks: &[Vec<u8>],
) -> Result<(), Box<dyn std::error::Error>> {
    let first_chunk = chunks.first().ok_or("missing chunk 0")?.clone();
    dst.expect_err(
        APPEND_RESTORE_CHUNK,
        &append_req(session_id, first_chunk, 3),
        ErrorCode::InvalidArgument,
    )?;
    for (idx, chunk) in chunks.iter().enumerate() {
        let idx_u32 = u32::try_from(idx)?;
        let appended: AppendBackupRestoreChunkResponse = dst.call(
            APPEND_RESTORE_CHUNK,
            &append_req(session_id, chunk.clone(), idx_u32),
        )?;
        assert_eq!(appended.chunk_index, idx_u32);
        if idx == 0 {
            let retry: AppendBackupRestoreChunkResponse = dst.call(
                APPEND_RESTORE_CHUNK,
                &append_req(session_id, chunk.clone(), 0),
            )?;
            assert_eq!(retry.total_bytes_received, appended.total_bytes_received);
            let mut altered = chunk.clone();
            if let Some(first) = altered.first_mut() {
                *first ^= 0xff;
            }
            dst.expect_err(
                APPEND_RESTORE_CHUNK,
                &append_req(session_id, altered, 0),
                ErrorCode::InvalidArgument,
            )?;
        }
    }
    Ok(())
}

#[test]
fn proto_streaming_backup_export_restore_and_abort_round_trip()
-> Result<(), Box<dyn std::error::Error>> {
    let mut src = seed_backup_source()?;
    let (chunks, total_bytes) = export_stream_chunks(&mut src, "stream-proto-pass")?;

    let to_abort: BeginBackupExportResponse = src.call(
        BEGIN_EXPORT,
        &BeginBackupExportRequest {
            password: None,
            allow_unencrypted: true,
            include_blobs: Some(false),
            kdf_iterations: None,
            chunk_size_bytes: Some(1024),
            database_id: None,
            signing_fingerprint: None,
            user_agent: None,
            encryption: None,
        },
    )?;
    let abort1: AbortBackupSessionResponse = src.call(
        ABORT_SESSION,
        &AbortBackupSessionRequest {
            session_id: to_abort.session_id.clone(),
        },
    )?;
    assert!(abort1.aborted);
    let abort2: AbortBackupSessionResponse = src.call(
        ABORT_SESSION,
        &AbortBackupSessionRequest {
            session_id: to_abort.session_id,
        },
    )?;
    assert!(!abort2.aborted);

    let mut dst = ProtoHarness::open_migrated()?;
    install_backup_key(&mut dst)?;
    let begin_restore: BeginBackupRestoreResponse = dst.call(
        BEGIN_RESTORE,
        &BeginBackupRestoreRequest {
            password: Some("stream-proto-pass".to_owned()),
            allow_unencrypted: false,
            trust_domain: None,
            total_bytes: Some(total_bytes),
            encryption: None,
        },
    )?;
    let before_rev = dst.slice_rev("explorer")?.unwrap_or(0);
    restore_stream_chunks(&mut dst, &begin_restore.session_id, &chunks)?;
    assert_eq!(dst.slice_rev("explorer")?.unwrap_or(0), before_rev);

    let finished_restore: FinishBackupRestoreResponse = dst.call(
        FINISH_RESTORE,
        &FinishBackupRestoreRequest {
            session_id: begin_restore.session_id,
            password: None,
        },
    )?;
    assert_eq!(finished_restore.restored_blob_count, 1);
    assert!(dst.slice_rev("explorer")?.unwrap_or(0) > before_rev);
    assert_restored_blob(&mut dst)
}

#[test]
fn proto_backup_session_limit_maps_to_resource_exhausted() -> Result<(), Box<dyn std::error::Error>>
{
    let mut h = seed_backup_source()?;
    let req = BeginBackupRestoreRequest {
        password: None,
        allow_unencrypted: true,
        trust_domain: None,
        total_bytes: None,
        encryption: None,
    };
    let mut session_ids = Vec::new();
    for _ in 0..4 {
        let resp: BeginBackupRestoreResponse = h.call(BEGIN_RESTORE, &req)?;
        session_ids.push(resp.session_id);
    }
    h.expect_err(BEGIN_RESTORE, &req, ErrorCode::ResourceExhausted)?;
    for sid in session_ids {
        let aborted: AbortBackupSessionResponse = h.call(
            ABORT_SESSION,
            &AbortBackupSessionRequest { session_id: sid },
        )?;
        assert!(aborted.aborted);
    }
    Ok(())
}
