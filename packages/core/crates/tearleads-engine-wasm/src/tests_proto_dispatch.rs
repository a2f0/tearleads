//! End-to-end Rust tests for stateful `tearleads.engine.v1.*` binary Protobuf
//! RPC dispatch over `WasmEngineState` and `NativeTestHost`.

use tearleads_client::ports::{SqlQuery, StoragePort as _};
use tearleads_proto::Message as _;
use tearleads_proto::engine::v1::{
    BlobEncryptionOverride, BlobInfoAttachmentKind, BlobInfoSort, BlobInfoSortDirection,
    BlobInfoSortKey, BlobThumbnailStatus, ClearSessionRequest, ClearSessionResponse,
    DeleteBlobRequest, DeleteBlobResponse, DeleteBlobThumbnailRequest, DeleteBlobThumbnailResponse,
    GetBlobThumbnailRequest, GetBlobThumbnailResponse, GetDatabaseCharacteristicsRequest,
    GetDatabaseCharacteristicsResponse, GetVersionRequest, GetVersionResponse,
    InstallBlobKeyRequest, InstallBlobKeyResponse, ListBlobInfoRequest, ListBlobInfoResponse,
    ListBlobsNeedingThumbnailsRequest, ListBlobsNeedingThumbnailsResponse,
    ListSliceRevisionsRequest, ListSliceRevisionsResponse, MigrateSchemaRequest,
    MigrateSchemaResponse, ReadBlobRequest, ReadBlobResponse, RecordBlobThumbnailRequest,
    RecordBlobThumbnailResponse, WriteBlobRequest, WriteBlobResponse,
};
use tearleads_proto::v1::{ErrorCode, RpcRequest, RpcResponse, rpc_response};

use crate::proto_dispatch::{
    dispatch_engine_proto_owned_with_state, dispatch_engine_proto_with_state,
};
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;

fn call_proto_raw<Req: tearleads_proto::Message>(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    method: &str,
    request: &Req,
) -> Result<RpcResponse, Box<dyn std::error::Error>> {
    let envelope = RpcRequest {
        method: method.to_owned(),
        payload: request.encode_to_vec(),
    };
    let resp_bytes = dispatch_engine_proto_owned_with_state(host, state, envelope.encode_to_vec());
    Ok(RpcResponse::decode(resp_bytes.as_slice())?)
}

fn call_proto<Req: tearleads_proto::Message, Resp: tearleads_proto::Message + Default>(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    method: &str,
    request: &Req,
) -> Result<Resp, Box<dyn std::error::Error>> {
    let resp = call_proto_raw(host, state, method, request)?;
    match &resp.result {
        Some(rpc_response::Result::Payload(bytes)) => Ok(Resp::decode(bytes.as_slice())?),
        Some(rpc_response::Result::Error(err)) => {
            Err(format!("unexpected RPC error ({}): {}", err.code, err.message).into())
        }
        None => Err("empty RPC response".into()),
    }
}

fn expect_error_code<Req: tearleads_proto::Message>(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    method: &str,
    request: &Req,
    expected: ErrorCode,
) -> Result<(), Box<dyn std::error::Error>> {
    let resp = call_proto_raw(host, state, method, request)?;
    match &resp.result {
        Some(rpc_response::Result::Error(err)) => {
            assert_eq!(err.code, i32::from(expected));
            Ok(())
        }
        other => Err(format!("expected error {expected:?}, got {other:?}").into()),
    }
}

#[test]
fn proto_system_and_slice_services_round_trip() -> Result<(), Box<dyn std::error::Error>> {
    let host = NativeCallbackHost::open_memory()?;
    let mut state = WasmEngineState::new();

    let version: GetVersionResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineSystemService/GetVersion",
        &GetVersionRequest {},
    )?;
    assert_eq!(version.version, tearleads_core::CORE_VERSION);
    assert!(version.schema_version >= 1);
    assert!(version.table_count >= 70);
    assert!(version.registered_kinds.iter().any(|k| k == "note"));

    let migrated: MigrateSchemaResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineSystemService/MigrateSchema",
        &MigrateSchemaRequest {},
    )?;
    assert_eq!(migrated.schema_version, version.schema_version);
    assert_eq!(migrated.table_count, version.table_count);

    // MigrateSchema bumps every slice revision from 0 -> 1.
    let slices: ListSliceRevisionsResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineSliceService/ListSliceRevisions",
        &ListSliceRevisionsRequest {},
    )?;
    assert_eq!(
        slices.revisions.len(),
        tearleads_viewmodels::slice::SliceId::ALL.len()
    );
    assert!(slices.revisions.iter().all(|entry| entry.revision == 1));

    let chars: GetDatabaseCharacteristicsResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineSystemService/GetDatabaseCharacteristics",
        &GetDatabaseCharacteristicsRequest {},
    )?;
    assert_eq!(chars.table_count as usize, chars.tables.len());
    assert!(chars.table_count >= 50);

    // Install blob key with allow_local_seeding = false, then prove escalation fails closed.
    let installed: InstallBlobKeyResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineSystemService/InstallBlobKey",
        &InstallBlobKeyRequest {
            blob_key: vec![0x42_u8; 32],
            blob_namespace: "proto-test-ns".to_owned(),
            allow_local_seeding: false,
        },
    )?;
    assert!(installed.installed);
    assert!(!state.local_seeding_enabled());

    expect_error_code(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineSystemService/InstallBlobKey",
        &InstallBlobKeyRequest {
            blob_key: vec![0x42_u8; 32],
            blob_namespace: "proto-test-ns".to_owned(),
            allow_local_seeding: true,
        },
        ErrorCode::InvalidArgument,
    )?;

    // Invalid key length is rejected.
    expect_error_code(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineSystemService/InstallBlobKey",
        &InstallBlobKeyRequest {
            blob_key: vec![0x42_u8; 16],
            blob_namespace: "proto-test-ns".to_owned(),
            allow_local_seeding: false,
        },
        ErrorCode::InvalidArgument,
    )?;

    let cleared: ClearSessionResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineSystemService/ClearSession",
        &ClearSessionRequest {},
    )?;
    assert!(cleared.cleared);

    // ClearSession bumps every slice revision from 1 -> 2 and preserves the seeding latch.
    let slices_after: ListSliceRevisionsResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineSliceService/ListSliceRevisions",
        &ListSliceRevisionsRequest {},
    )?;
    assert!(
        slices_after
            .revisions
            .iter()
            .all(|entry| entry.revision == 2)
    );
    assert!(!state.local_seeding_enabled());
    Ok(())
}

#[test]
fn proto_blob_io_and_info_round_trip() -> Result<(), Box<dyn std::error::Error>> {
    let host = NativeCallbackHost::open_memory()?;
    let mut state = WasmEngineState::new();
    let _: MigrateSchemaResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineSystemService/MigrateSchema",
        &MigrateSchemaRequest {},
    )?;

    // Without installed key or override, WriteBlob fails closed.
    expect_error_code(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineBlobService/WriteBlob",
        &WriteBlobRequest {
            storage_key: "blob-a".to_owned(),
            data: b"secret-bytes".to_vec(),
            encryption: None,
        },
        ErrorCode::InvalidArgument,
    )?;

    // Stateless encryption override works with raw 32-byte key (no base64).
    let override_enc = Some(BlobEncryptionOverride {
        blob_key: vec![0x77_u8; 32],
        blob_namespace: "proto-blobs-ns".to_owned(),
    });
    let payload = b"\x00binary\xffpayload\x01".to_vec();
    let written: WriteBlobResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineBlobService/WriteBlob",
        &WriteBlobRequest {
            storage_key: "blob-a".to_owned(),
            data: payload.clone(),
            encryption: override_enc.clone(),
        },
    )?;
    assert_eq!(written.storage_key, "blob-a");
    assert_eq!(written.byte_length, payload.len() as u64);

    let read_back: ReadBlobResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineBlobService/ReadBlob",
        &ReadBlobRequest {
            storage_key: "blob-a".to_owned(),
            encryption: override_enc.clone(),
        },
    )?;
    assert_eq!(read_back.storage_key, "blob-a");
    assert_eq!(read_back.data, Some(payload));

    let deleted: DeleteBlobResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineBlobService/DeleteBlob",
        &DeleteBlobRequest {
            storage_key: "blob-a".to_owned(),
            encryption: override_enc.clone(),
        },
    )?;
    assert!(deleted.deleted);

    let missing: ReadBlobResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineBlobService/ReadBlob",
        &ReadBlobRequest {
            storage_key: "blob-a".to_owned(),
            encryption: override_enc,
        },
    )?;
    assert_eq!(missing.data, None);

    // Seed one pending attachment row and verify ListBlobInfo over Protobuf.
    let _ = host.db.borrow_mut().exec(&SqlQuery {
        sql: "INSERT INTO document_pending_attachments \
              (local_id, slot_id, content_sha256, mime_type, byte_length, storage_key, name, created_at) \
              VALUES ('doc-1', 'slot-1', 'abc123', 'image/png', 1024, 'blob-local-abc123', 'photo.png', '2026-12-15T10:00:00.000Z')"
            .to_owned(),
        bindings: Vec::new(),
    })?;
    let info: ListBlobInfoResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineBlobService/ListBlobInfo",
        &ListBlobInfoRequest {
            query: Some("photo".to_owned()),
            limit: Some(10),
            offset: Some(0),
            sort: Some(BlobInfoSort {
                key: BlobInfoSortKey::ByteLength.into(),
                direction: BlobInfoSortDirection::Asc.into(),
            }),
        },
    )?;
    assert_eq!(info.total_count, 1);
    let row = info.rows.first().ok_or("expected one blob info row")?;
    assert_eq!(row.storage_key, "blob-local-abc123");
    assert_eq!(row.byte_length, 1024);
    assert_eq!(row.reference_count, 1);
    let first_ref = row.references.first().ok_or("expected one reference")?;
    assert_eq!(
        first_ref.attachment_kind,
        i32::from(BlobInfoAttachmentKind::Pending)
    );
    assert_eq!(first_ref.local_id, "doc-1");
    Ok(())
}

#[test]
fn proto_thumbnails_and_dispatch_errors() -> Result<(), Box<dyn std::error::Error>> {
    let host = NativeCallbackHost::open_memory()?;
    let mut state = WasmEngineState::new();
    let _: MigrateSchemaResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineSystemService/MigrateSchema",
        &MigrateSchemaRequest {},
    )?;

    // Ready without mimeType fails validation.
    expect_error_code(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineThumbnailService/RecordBlobThumbnail",
        &RecordBlobThumbnailRequest {
            storage_key: "thumb-1".to_owned(),
            status: BlobThumbnailStatus::Ready.into(),
            mime_type: None,
        },
        ErrorCode::InvalidArgument,
    )?;

    // Record ready thumbnail and confirm Explorer + DocumentSession slices bump.
    let recorded: RecordBlobThumbnailResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineThumbnailService/RecordBlobThumbnail",
        &RecordBlobThumbnailRequest {
            storage_key: "thumb-1".to_owned(),
            status: BlobThumbnailStatus::Ready.into(),
            mime_type: Some("image/webp".to_owned()),
        },
    )?;
    assert_eq!(recorded.status, i32::from(BlobThumbnailStatus::Ready));
    assert_eq!(recorded.mime_type.as_deref(), Some("image/webp"));

    let fetched: GetBlobThumbnailResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineThumbnailService/GetBlobThumbnail",
        &GetBlobThumbnailRequest {
            storage_key: "thumb-1".to_owned(),
        },
    )?;
    let entry = fetched.thumbnail.ok_or("expected recorded thumbnail")?;
    assert_eq!(entry.storage_key, "thumb-1");
    assert_eq!(entry.mime_type.as_deref(), Some("image/webp"));

    let slices: ListSliceRevisionsResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineSliceService/ListSliceRevisions",
        &ListSliceRevisionsRequest {},
    )?;
    let explorer_rev = slices
        .revisions
        .iter()
        .find(|e| e.slice == "explorer")
        .map(|e| e.revision);
    assert_eq!(explorer_rev, Some(2));

    let candidates: ListBlobsNeedingThumbnailsResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineThumbnailService/ListBlobsNeedingThumbnails",
        &ListBlobsNeedingThumbnailsRequest {
            after: None,
            limit: Some(50),
        },
    )?;
    assert_eq!(candidates.total_count, 0);

    // limit = 0 fails validation.
    expect_error_code(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineThumbnailService/ListBlobsNeedingThumbnails",
        &ListBlobsNeedingThumbnailsRequest {
            after: None,
            limit: Some(0),
        },
        ErrorCode::InvalidArgument,
    )?;

    let deleted: DeleteBlobThumbnailResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineThumbnailService/DeleteBlobThumbnail",
        &DeleteBlobThumbnailRequest {
            storage_key: "thumb-1".to_owned(),
        },
    )?;
    assert!(deleted.deleted);

    // Unknown method returns UNIMPLEMENTED.
    expect_error_code(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineSystemService/DoesNotExist",
        &GetVersionRequest {},
        ErrorCode::Unimplemented,
    )?;

    // Corrupt outer envelope returns DECODE_ERROR.
    let bad_wire = [0xff_u8; 12];
    let resp_bytes = dispatch_engine_proto_with_state(&host, &mut state, &bad_wire);
    let resp = RpcResponse::decode(resp_bytes.as_slice())?;
    match &resp.result {
        Some(rpc_response::Result::Error(err)) => {
            assert_eq!(err.code, i32::from(ErrorCode::DecodeError));
        }
        other => return Err(format!("expected DecodeError, got {other:?}").into()),
    }
    Ok(())
}
