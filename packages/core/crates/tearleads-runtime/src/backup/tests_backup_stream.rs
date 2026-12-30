#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_core::hash::sha256_bytes;
use tearleads_engine::sync::hex_lower;
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1::ErrorCode;
use tearleads_viewmodels::slice::SliceId;

use crate::session_state::WasmEngineState;
use crate::test_host::{
    NativeCallbackHost, assert_proto_cmd_err_tag, attachment_input_proto, call_proto,
    call_proto_err, install_blob_key_proto, read_blob_proto, save_doc_proto_req, save_note_proto,
    setup_migrated_host, upsert_container_proto, write_blob_proto,
};

const M_BEGIN_EXPORT: &str = "tearleads.engine.v1.EngineBackupService/BeginBackupExport";
const M_READ_CHUNK: &str = "tearleads.engine.v1.EngineBackupService/ReadBackupExportChunk";
const M_FINISH_EXPORT: &str = "tearleads.engine.v1.EngineBackupService/FinishBackupExport";
const M_BEGIN_RESTORE: &str = "tearleads.engine.v1.EngineBackupService/BeginBackupRestore";
const M_APPEND_CHUNK: &str = "tearleads.engine.v1.EngineBackupService/AppendBackupRestoreChunk";
const M_FINISH_RESTORE: &str = "tearleads.engine.v1.EngineBackupService/FinishBackupRestore";
const M_ABORT_SESSION: &str = "tearleads.engine.v1.EngineBackupService/AbortBackupSession";

fn export_req(
    password: Option<&str>,
    allow_unencrypted: bool,
    include_blobs: Option<bool>,
    kdf_iterations: Option<u32>,
    chunk_size_bytes: Option<u32>,
) -> pb::BeginBackupExportRequest {
    let mut req = pb::BeginBackupExportRequest::default();
    req.password = password.map(str::to_owned);
    req.allow_unencrypted = allow_unencrypted;
    req.include_blobs = include_blobs;
    req.kdf_iterations = kdf_iterations;
    req.chunk_size_bytes = chunk_size_bytes;
    req
}

fn restore_req(
    password: Option<&str>,
    allow_unencrypted: bool,
    total_bytes: Option<u64>,
) -> pb::BeginBackupRestoreRequest {
    let mut req = pb::BeginBackupRestoreRequest::default();
    req.password = password.map(str::to_owned);
    req.allow_unencrypted = allow_unencrypted;
    req.total_bytes = total_bytes;
    req
}

fn append_chunk(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    session_id: &str,
    chunk_index: Option<u32>,
    data: &[u8],
) -> pb::AppendBackupRestoreChunkResponse {
    call_proto(
        host,
        state,
        M_APPEND_CHUNK,
        &pb::AppendBackupRestoreChunkRequest {
            session_id: session_id.to_owned(),
            data: data.to_vec(),
            chunk_index,
        },
    )
    .unwrap()
}

fn abort_session(host: &NativeCallbackHost, state: &mut WasmEngineState, session_id: &str) -> bool {
    let resp: pb::AbortBackupSessionResponse = call_proto(
        host,
        state,
        M_ABORT_SESSION,
        &pb::AbortBackupSessionRequest {
            session_id: session_id.to_owned(),
        },
    )
    .unwrap();
    resp.aborted
}

fn revision_map(host: &NativeCallbackHost, state: &mut WasmEngineState) -> Vec<(String, u64)> {
    let res: pb::ListSliceRevisionsResponse = call_proto(
        host,
        state,
        "tearleads.engine.v1.EngineSliceService/ListSliceRevisions",
        &pb::ListSliceRevisionsRequest {},
    )
    .unwrap();
    res.revisions
        .into_iter()
        .map(|entry| (entry.slice, entry.revision))
        .collect()
}

fn seed_host_with_blob(blob_key: &[u8]) -> (NativeCallbackHost, WasmEngineState) {
    let (host, mut state) = setup_migrated_host();
    install_blob_key_proto(&host, &mut state, blob_key, "stream-ns");
    upsert_container_proto(&host, &mut state, "ctr-s1", "org-s1", Some("Archive"));
    let blob_payload = vec![0xA5_u8; 3_000];
    let blob_sha = hex_lower(&sha256_bytes(&blob_payload));
    write_blob_proto(&host, &mut state, "attachments/doc-s1/bin", &blob_payload);
    let body = "streaming backup payload ".repeat(120);
    let mut save_req = save_doc_proto_req(
        "doc-s1",
        "seed-stream-1",
        Some("ctr-s1"),
        None,
        None,
        Some(&body),
    );
    save_req.attachments = vec![attachment_input_proto(
        "slot-1",
        Some("attachments/doc-s1/bin"),
        Some("blob-s1"),
        "payload.bin",
        Some("application/octet-stream"),
        u64::try_from(blob_payload.len()).unwrap(),
        &blob_sha,
    )];
    let _: pb::SaveDocumentResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineDocumentService/SaveDocument",
        &save_req,
    )
    .unwrap();
    (host, state)
}

fn export_all_chunks(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    password: &str,
) -> (Vec<Vec<u8>>, u64) {
    let rejected = call_proto_err(
        host,
        state,
        M_BEGIN_EXPORT,
        &export_req(None, false, Some(true), None, None),
    );
    assert_eq!(rejected.code, i32::from(ErrorCode::InvalidArgument));
    assert_proto_cmd_err_tag(
        host,
        state,
        M_BEGIN_EXPORT,
        &export_req(Some(password), false, Some(true), Some(1), None),
        ErrorCode::Internal,
        "backup_error",
    );

    let begin: pb::BeginBackupExportResponse = call_proto(
        host,
        state,
        M_BEGIN_EXPORT,
        &export_req(Some(password), false, Some(true), Some(100_000), Some(1024)),
    )
    .unwrap();
    let export_id = begin.session_id;
    let total_bytes = begin.total_bytes;
    let chunk_count = u64::from(begin.chunk_count);
    assert!(
        chunk_count >= 2,
        "expected multi-chunk export, got {chunk_count}"
    );
    assert!(begin.blob_count >= 1);

    let has_staged_export_chunks = |h: &NativeCallbackHost| {
        h.blobs
            .borrow()
            .keys()
            .any(|k| k.starts_with("tearleads-backup-stream:export:"))
    };
    assert!(
        has_staged_export_chunks(host),
        "staged export chunks must exist before reading/finishing"
    );

    let mut chunks: Vec<Vec<u8>> = Vec::new();
    let mut accumulated = 0_u64;
    loop {
        let req = pb::ReadBackupExportChunkRequest {
            session_id: export_id.clone(),
            chunk_index: Some(u32::try_from(chunks.len()).unwrap()),
        };
        let read: pb::ReadBackupExportChunkResponse =
            call_proto(host, state, M_READ_CHUNK, &req).unwrap();
        // Verify idempotent re-read of the just-read chunk succeeds (lost-reply safety).
        let reread: pb::ReadBackupExportChunkResponse =
            call_proto(host, state, M_READ_CHUNK, &req).unwrap();
        assert_eq!(reread.data, read.data);
        assert_eq!(reread.bytes_read, read.bytes_read);
        assert_eq!(u32::try_from(read.data.len()).unwrap(), read.byte_length);
        accumulated += u64::try_from(read.data.len()).unwrap();
        assert_eq!(read.bytes_read, accumulated);
        chunks.push(read.data.clone());
        if read.done {
            break;
        }
    }
    assert_eq!(accumulated, total_bytes);
    assert_eq!(u64::try_from(chunks.len()).unwrap(), chunk_count);

    let finished_export: pb::FinishBackupExportResponse = call_proto(
        host,
        state,
        M_FINISH_EXPORT,
        &pb::FinishBackupExportRequest {
            session_id: export_id,
        },
    )
    .unwrap();
    assert!(finished_export.completed);
    assert_eq!(finished_export.bytes_read, total_bytes);
    assert!(
        !has_staged_export_chunks(host),
        "staged export chunks must be cleaned up after finishBackupExport"
    );
    (chunks, total_bytes)
}

fn seed_restore_target_with_open_session(blob_key: &[u8]) -> (NativeCallbackHost, WasmEngineState) {
    let (dst_host, mut dst_state) = setup_migrated_host();
    install_blob_key_proto(&dst_host, &mut dst_state, blob_key, "stream-ns");
    save_note_proto(
        &dst_host,
        &mut dst_state,
        "pre-restore-doc",
        "ctr-old",
        "seed-old",
        "stale content",
    );
    let mut open_req = pb::OpenDocumentSessionRequest::default();
    open_req.local_id = "pre-restore-doc".to_owned();
    open_req.runtime_peer_seed = "seed-old".to_owned();
    let _: pb::OpenDocumentSessionResponse = call_proto(
        &dst_host,
        &mut dst_state,
        "tearleads.engine.v1.EngineDocumentSessionService/OpenDocumentSession",
        &open_req,
    )
    .unwrap();
    assert!(!dst_state.editing_sessions.is_empty());
    (dst_host, dst_state)
}

#[test]
fn streaming_encrypted_backup_round_trip_restores_data_bumps_all_slices_and_clears_sessions() {
    let blob_key = [0x42_u8; 32];
    let (src_host, mut src_state) = seed_host_with_blob(&blob_key);
    let (chunks, total_bytes) =
        export_all_chunks(&src_host, &mut src_state, "correct horse battery staple");
    let (dst_host, mut dst_state) = seed_restore_target_with_open_session(&blob_key);

    let revs_before_begin = revision_map(&dst_host, &mut dst_state);
    let begin_restore: pb::BeginBackupRestoreResponse = call_proto(
        &dst_host,
        &mut dst_state,
        M_BEGIN_RESTORE,
        &restore_req(
            Some("correct horse battery staple"),
            false,
            Some(total_bytes),
        ),
    )
    .unwrap();
    let restore_id = begin_restore.session_id;

    // Out-of-order chunkIndex must be rejected.
    let bad_idx = call_proto_err(
        &dst_host,
        &mut dst_state,
        M_APPEND_CHUNK,
        &pb::AppendBackupRestoreChunkRequest {
            session_id: restore_id.clone(),
            chunk_index: Some(5),
            data: chunks[0].clone(),
        },
    );
    assert_eq!(bad_idx.code, i32::from(ErrorCode::InvalidArgument));

    for (idx, chunk) in chunks.iter().enumerate() {
        let idx_u32 = u32::try_from(idx).unwrap();
        let appended = append_chunk(&dst_host, &mut dst_state, &restore_id, Some(idx_u32), chunk);
        assert_eq!(appended.chunk_index, idx_u32);
    }

    // Read-only / staging restore steps do not bump slice revisions yet.
    assert_eq!(revision_map(&dst_host, &mut dst_state), revs_before_begin);

    let restored: pb::FinishBackupRestoreResponse = call_proto(
        &dst_host,
        &mut dst_state,
        M_FINISH_RESTORE,
        &pb::FinishBackupRestoreRequest {
            session_id: restore_id,
            password: None,
        },
    )
    .unwrap();
    assert!(restored.row_count > 0);
    assert!(restored.restored_blob_count >= 1);

    let revs_after = revision_map(&dst_host, &mut dst_state);
    assert_eq!(revs_after.len(), SliceId::ALL.len());
    for ((slice_a, before), (slice_b, after)) in revs_before_begin.iter().zip(revs_after.iter()) {
        assert_eq!(slice_a, slice_b);
        assert!(after > before, "slice {slice_a} should bump on restore");
    }
    assert!(dst_state.editing_sessions.is_empty());

    let doc: pb::ReadDocumentResponse = call_proto(
        &dst_host,
        &mut dst_state,
        "tearleads.engine.v1.EngineDocumentService/ReadDocument",
        &pb::ReadDocumentRequest {
            local_id: "doc-s1".to_owned(),
        },
    )
    .unwrap();
    assert_eq!(doc.text, "streaming backup payload ".repeat(120));
    assert_eq!(
        read_blob_proto(&dst_host, &mut dst_state, "attachments/doc-s1/bin").as_deref(),
        Some(vec![0xA5_u8; 3_000].as_slice())
    );
}

fn has_staged_stream_chunks(host: &NativeCallbackHost) -> bool {
    host.blobs
        .borrow()
        .keys()
        .any(|k| k.starts_with("tearleads-backup-stream:"))
}

#[test]
fn abort_and_clear_session_remove_staged_backup_chunks_and_validate_total_bytes() {
    let (host, mut state) = seed_host_with_blob(&[0x77_u8; 32]);

    // Start an unencrypted export, verify staged chunks exist, then abort and verify cleanup.
    let exp: pb::BeginBackupExportResponse = call_proto(
        &host,
        &mut state,
        M_BEGIN_EXPORT,
        &export_req(None, true, Some(false), None, Some(1024)),
    )
    .unwrap();
    let exp_id = exp.session_id;
    assert!(state.backup_sessions.sessions.contains_key(&exp_id));
    assert!(has_staged_stream_chunks(&host));

    assert!(abort_session(&host, &mut state, &exp_id));
    assert!(!state.backup_sessions.sessions.contains_key(&exp_id));
    assert!(!has_staged_stream_chunks(&host));
    // Aborting again returns aborted: false (idempotent).
    assert!(!abort_session(&host, &mut state, &exp_id));

    // Restore session with wrong expected totalBytes fails cleanly while keeping staged chunks
    // intact for retry or explicit abort.
    let rest: pb::BeginBackupRestoreResponse = call_proto(
        &host,
        &mut state,
        M_BEGIN_RESTORE,
        &restore_req(None, true, Some(9999)),
    )
    .unwrap();
    let rest_id = rest.session_id;
    let _ = append_chunk(&host, &mut state, &rest_id, None, b"short");
    let mismatch = call_proto_err(
        &host,
        &mut state,
        M_FINISH_RESTORE,
        &pb::FinishBackupRestoreRequest {
            session_id: rest_id.clone(),
            password: None,
        },
    );
    assert_eq!(mismatch.code, i32::from(ErrorCode::InvalidArgument));
    assert!(state.backup_sessions.sessions.contains_key(&rest_id));
    assert!(abort_session(&host, &mut state, &rest_id));
    assert!(!state.backup_sessions.sessions.contains_key(&rest_id));

    // Active restore session is cleaned up by clearSession.
    let active_restore: pb::BeginBackupRestoreResponse = call_proto(
        &host,
        &mut state,
        M_BEGIN_RESTORE,
        &restore_req(None, true, None),
    )
    .unwrap();
    let _ = append_chunk(
        &host,
        &mut state,
        &active_restore.session_id,
        None,
        b"staged-chunk",
    );
    assert!(has_staged_stream_chunks(&host));
    let _: pb::ClearSessionResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineSystemService/ClearSession",
        &pb::ClearSessionRequest {},
    )
    .unwrap();
    assert!(state.backup_sessions.sessions.is_empty());
    assert!(
        !has_staged_stream_chunks(&host),
        "clearSession must delete staged backup chunks"
    );
}

#[test]
fn migrate_schema_sweeps_orphaned_backup_stream_chunks_and_enforces_size_cap() {
    let (host, mut state) = seed_host_with_blob(&[0x78_u8; 32]);

    // Combining password + allowUnencrypted: true and exceeding 4 GiB cap are rejected.
    let conflict = call_proto_err(
        &host,
        &mut state,
        M_BEGIN_EXPORT,
        &export_req(Some("pw"), true, None, None, None),
    );
    assert_eq!(conflict.code, i32::from(ErrorCode::InvalidArgument));
    let too_big = call_proto_err(
        &host,
        &mut state,
        M_BEGIN_RESTORE,
        &restore_req(None, true, Some(5_000_000_000)),
    );
    assert_eq!(too_big.code, i32::from(ErrorCode::InvalidArgument));

    // Stage export and restore chunks (including idempotent retry of chunk 0), then simulate crash.
    let _: pb::BeginBackupExportResponse = call_proto(
        &host,
        &mut state,
        M_BEGIN_EXPORT,
        &export_req(None, true, Some(false), None, Some(1024)),
    )
    .unwrap();
    let rest: pb::BeginBackupRestoreResponse = call_proto(
        &host,
        &mut state,
        M_BEGIN_RESTORE,
        &restore_req(None, true, None),
    )
    .unwrap();
    let app0 = append_chunk(
        &host,
        &mut state,
        &rest.session_id,
        Some(0),
        b"orphan-chunk",
    );
    let retry0 = append_chunk(
        &host,
        &mut state,
        &rest.session_id,
        Some(0),
        b"orphan-chunk",
    );
    assert_eq!(retry0, app0);
    assert!(has_staged_stream_chunks(&host));
    drop(state);

    // Fresh engine state opening against the same persistent host sweeps orphans on migrateSchema.
    let mut fresh = WasmEngineState::new();
    let _: pb::MigrateSchemaResponse = call_proto(
        &host,
        &mut fresh,
        "tearleads.engine.v1.EngineSystemService/MigrateSchema",
        &pb::MigrateSchemaRequest {},
    )
    .unwrap();
    assert!(
        !has_staged_stream_chunks(&host),
        "migrateSchema must sweep orphaned staged backup chunks after a crash"
    );
}
