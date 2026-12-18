//! Persistent write-guard and streaming `.tbu` v19 backup export/restore
//! black-box C ABI conformance helper.

use std::fmt::Write as _;
use std::sync::atomic::{AtomicBool, Ordering};

use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1 as core_pb;

use crate::conformance_abi::{NativeEngineHandle, STATUS_OK, TempDir, call_stateless};
use crate::{bootstrap_engine, save_doc_req};

static WRITE_GUARD_ALLOW: AtomicBool = AtomicBool::new(true);

extern "C" fn test_write_guard() -> i32 {
    i32::from(!WRITE_GUARD_ALLOW.load(Ordering::SeqCst))
}

fn read_doc_text(engine: &NativeEngineHandle, local_id: &str) -> String {
    let resp: pb::ReadDocumentResponse = engine.call(
        "tearleads.engine.v1.EngineDocumentService/ReadDocument",
        &pb::ReadDocumentRequest {
            local_id: local_id.to_owned(),
        },
    );
    resp.text.clone()
}

fn export_streaming_backup(engine: &NativeEngineHandle, password: &str) -> (Vec<Vec<u8>>, Vec<u8>) {
    let mut begin_req = pb::BeginBackupExportRequest::default();
    begin_req.password = Some(password.to_owned());
    begin_req.include_blobs = Some(true);
    begin_req.kdf_iterations = Some(1_000);
    begin_req.chunk_size_bytes = Some(1024);
    let begin_exp: pb::BeginBackupExportResponse = engine.call(
        "tearleads.engine.v1.EngineBackupService/BeginBackupExport",
        &begin_req,
    );
    assert!(begin_exp.chunk_count >= 1);
    let mut chunks = Vec::new();
    let mut archive = Vec::new();
    for idx in 0..begin_exp.chunk_count {
        let chunk: pb::ReadBackupExportChunkResponse = engine.call(
            "tearleads.engine.v1.EngineBackupService/ReadBackupExportChunk",
            &pb::ReadBackupExportChunkRequest {
                session_id: begin_exp.session_id.clone(),
                chunk_index: Some(idx),
            },
        );
        archive.extend_from_slice(&chunk.data);
        chunks.push(chunk.data.clone());
    }
    let fin_exp: pb::FinishBackupExportResponse = engine.call(
        "tearleads.engine.v1.EngineBackupService/FinishBackupExport",
        &pb::FinishBackupExportRequest {
            session_id: begin_exp.session_id,
        },
    );
    assert!(fin_exp.completed);
    assert_eq!(archive.len(), usize::try_from(fin_exp.total_bytes).unwrap());
    (chunks, archive)
}

fn restore_streaming_backup(
    dst: &NativeEngineHandle,
    password: &str,
    chunks: Vec<Vec<u8>>,
    total_bytes: u64,
) -> pb::FinishBackupRestoreResponse {
    let mut begin_rst_req = pb::BeginBackupRestoreRequest::default();
    begin_rst_req.password = Some(password.to_owned());
    begin_rst_req.total_bytes = Some(total_bytes);
    let begin_rst: pb::BeginBackupRestoreResponse = dst.call(
        "tearleads.engine.v1.EngineBackupService/BeginBackupRestore",
        &begin_rst_req,
    );
    for (idx, data) in chunks.into_iter().enumerate() {
        let _: pb::AppendBackupRestoreChunkResponse = dst.call(
            "tearleads.engine.v1.EngineBackupService/AppendBackupRestoreChunk",
            &pb::AppendBackupRestoreChunkRequest {
                session_id: begin_rst.session_id.clone(),
                data,
                chunk_index: Some(u32::try_from(idx).unwrap()),
            },
        );
    }
    dst.call(
        "tearleads.engine.v1.EngineBackupService/FinishBackupRestore",
        &pb::FinishBackupRestoreRequest {
            session_id: begin_rst.session_id,
            password: Some(password.to_owned()),
        },
    )
}

fn seed_backup_source(src: &NativeEngineHandle, blob_payload: &[u8]) {
    let _: pb::UpsertContainerResponse = src.call(
        "tearleads.engine.v1.EngineContainerService/UpsertContainer",
        &pb::UpsertContainerRequest {
            id: "ctr-bkp".to_owned(),
            organization_id: "org-bkp".to_owned(),
            display_name: Some("Archive Folder".to_owned()),
            ..Default::default()
        },
    );
    let wrote_blob: pb::WriteBlobResponse = src.call(
        "tearleads.engine.v1.EngineBlobService/WriteBlob",
        &pb::WriteBlobRequest {
            storage_key: "blobs/conf-item".to_owned(),
            data: blob_payload.to_vec(),
            encryption: None,
        },
    );
    assert_eq!(
        wrote_blob.byte_length,
        u64::try_from(blob_payload.len()).unwrap()
    );
    let digest: core_pb::Sha256Response = call_stateless(
        "tearleads.core.v1.HashService/Sha256",
        &core_pb::Sha256Request {
            data: blob_payload.to_vec(),
        },
    );
    let mut content_sha256 = String::with_capacity(digest.digest.len() * 2);
    for byte in &digest.digest {
        write!(&mut content_sha256, "{byte:02x}").unwrap();
    }
    let mut doc_req = save_doc_req(
        "doc-bkp",
        None,
        "ctr-bkp",
        Some("org-bkp"),
        "backup-seed",
        "Backup Note\n\nMust survive streaming .tbu restore.",
    );
    doc_req.attachments.push(pb::DocumentAttachmentInput {
        slot_id: "att-1".to_owned(),
        storage_key: Some("blobs/conf-item".to_owned()),
        blob_id: None,
        name: "conf.bin".to_owned(),
        mime_type: Some("application/octet-stream".to_owned()),
        byte_length: u64::try_from(blob_payload.len()).unwrap(),
        content_sha256,
    });
    let _: pb::SaveDocumentResponse = src.call(
        "tearleads.engine.v1.EngineDocumentService/SaveDocument",
        &doc_req,
    );
}

pub(crate) fn run_persistent_write_guard_and_streaming_backup_restore_round_trip() {
    WRITE_GUARD_ALLOW.store(true, Ordering::SeqCst);
    let src_dir = TempDir::new("backup-src");
    let dst_dir = TempDir::new("backup-dst");
    let blob_payload = b"conformance-encrypted-blob-payload-0123456789".to_vec();

    let src = NativeEngineHandle::open_persistent(
        &src_dir.path().join("vault.sqlite"),
        &[0x71_u8; 32],
        &src_dir.path().join("blobs"),
        Some(test_write_guard),
    );
    bootstrap_engine(&src, [0x72_u8; 32], "backup-conformance-ns");
    seed_backup_source(&src, &blob_payload);

    // Flipping write guard to blocked MUST refuse mutating RPCs cleanly and
    // leave the handle usable once writes are re-permitted.
    WRITE_GUARD_ALLOW.store(false, Ordering::SeqCst);
    let blocked = src.call_err(
        "tearleads.engine.v1.EngineDocumentService/SaveDocument",
        &save_doc_req(
            "doc-blocked",
            None,
            "ctr-bkp",
            None,
            "backup-seed",
            "Blocked",
        ),
    );
    WRITE_GUARD_ALLOW.store(true, Ordering::SeqCst);
    assert_eq!(blocked.code, i32::from(core_pb::ErrorCode::Internal));
    assert!(
        blocked.message.contains("write guard"),
        "expected write guard refusal message, got: {}",
        blocked.message
    );
    let blocked_read = src.call_err(
        "tearleads.engine.v1.EngineDocumentService/ReadDocument",
        &pb::ReadDocumentRequest {
            local_id: "doc-blocked".to_owned(),
        },
    );
    assert_eq!(blocked_read.code, i32::from(core_pb::ErrorCode::NotFound));

    // Confirm a subsequent write succeeds after re-enabling the guard.
    let _: pb::SaveDocumentResponse = src.call(
        "tearleads.engine.v1.EngineDocumentService/SaveDocument",
        &save_doc_req(
            "doc-after-guard",
            None,
            "ctr-bkp",
            Some("org-bkp"),
            "backup-seed",
            "Recovered After Guard",
        ),
    );
    assert_eq!(
        read_doc_text(&src, "doc-after-guard"),
        "Recovered After Guard"
    );

    let password = "conformance-backup-pass";
    let (chunks, archive) = export_streaming_backup(&src, password);
    let total_bytes = u64::try_from(archive.len()).unwrap();
    let inspected: pb::InspectBackupResponse = src.call(
        "tearleads.engine.v1.EngineBackupService/InspectBackup",
        &pb::InspectBackupRequest {
            archive,
            password: Some(password.to_owned()),
        },
    );
    assert_eq!(inspected.version, 19);
    assert!(inspected.encrypted);
    assert_eq!(src.close(), STATUS_OK);

    let dst = NativeEngineHandle::open_persistent(
        &dst_dir.path().join("restored.sqlite"),
        &[0x81_u8; 32],
        &dst_dir.path().join("blobs"),
        None,
    );
    bootstrap_engine(&dst, [0x82_u8; 32], "restored-conformance-ns");
    let fin_rst = restore_streaming_backup(&dst, password, chunks, total_bytes);
    assert_eq!(fin_rst.table_count, inspected.table_count);

    assert_eq!(
        read_doc_text(&dst, "doc-bkp"),
        "Backup Note\n\nMust survive streaming .tbu restore."
    );
    let restored_blob: pb::ReadBlobResponse = dst.call(
        "tearleads.engine.v1.EngineBlobService/ReadBlob",
        &pb::ReadBlobRequest {
            storage_key: "blobs/conf-item".to_owned(),
            encryption: None,
        },
    );
    assert_eq!(restored_blob.data.as_deref(), Some(blob_payload.as_slice()));
    assert_eq!(dst.close(), STATUS_OK);
}
