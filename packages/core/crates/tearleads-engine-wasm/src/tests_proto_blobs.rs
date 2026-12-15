//! End-to-end Rust tests for stateful `EngineBlobService` binary Protobuf RPCs.

use tearleads_client::ports::{SqlQuery, StoragePort as _};
use tearleads_proto::engine::v1::{
    BlobEncryptionOverride, BlobInfoAttachmentKind, BlobInfoSort, BlobInfoSortDirection,
    BlobInfoSortKey, ClearSessionRequest, ClearSessionResponse, DeleteBlobRequest,
    DeleteBlobResponse, InstallBlobKeyRequest, InstallBlobKeyResponse, ListBlobInfoRequest,
    ListBlobInfoResponse, ReadBlobRequest, ReadBlobResponse, WriteBlobRequest, WriteBlobResponse,
};
use tearleads_proto::v1::ErrorCode;

use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests_proto_dispatch::{call_proto, expect_error_code, open_migrated_engine};

fn list_blob_info_keys(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    query: Option<&str>,
    key: BlobInfoSortKey,
    direction: BlobInfoSortDirection,
) -> Result<ListBlobInfoResponse, Box<dyn std::error::Error>> {
    call_proto(
        host,
        state,
        "tearleads.engine.v1.EngineBlobService/ListBlobInfo",
        &ListBlobInfoRequest {
            query: query.map(str::to_owned),
            limit: Some(10),
            offset: Some(0),
            sort: Some(BlobInfoSort {
                key: key.into(),
                direction: direction.into(),
            }),
        },
    )
}

#[test]
fn proto_blob_io_round_trip() -> Result<(), Box<dyn std::error::Error>> {
    let (host, mut state) = open_migrated_engine()?;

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
    Ok(())
}

#[test]
fn proto_list_blob_info_sorting() -> Result<(), Box<dyn std::error::Error>> {
    let (host, mut state) = open_migrated_engine()?;
    let _ = host.db.borrow_mut().exec(&SqlQuery {
        sql: "INSERT INTO document_pending_attachments \
              (local_id, slot_id, content_sha256, mime_type, byte_length, storage_key, name, created_at) \
              VALUES ('doc-1', 'slot-1', 'abc123', 'image/png', 1024, 'blob-local-abc123', 'photo.png', '2026-12-15T10:00:00.000Z'), \
                     ('doc-2', 'slot-2', 'def456', 'application/pdf', 4096, 'blob-local-def456', 'photo-report.pdf', '2026-12-15T11:00:00.000Z')"
            .to_owned(),
        bindings: Vec::new(),
    })?;

    let cases = [
        (
            Some("photo"),
            BlobInfoSortKey::ByteLength,
            BlobInfoSortDirection::Asc,
            ["blob-local-abc123", "blob-local-def456"],
        ),
        (
            Some("photo"),
            BlobInfoSortKey::ByteLength,
            BlobInfoSortDirection::Desc,
            ["blob-local-def456", "blob-local-abc123"],
        ),
        (
            None,
            BlobInfoSortKey::MimeType,
            BlobInfoSortDirection::Asc,
            ["blob-local-def456", "blob-local-abc123"],
        ),
        (
            None,
            BlobInfoSortKey::MimeType,
            BlobInfoSortDirection::Desc,
            ["blob-local-abc123", "blob-local-def456"],
        ),
    ];
    for (query, key, direction, expected) in cases {
        let resp = list_blob_info_keys(&host, &mut state, query, key, direction)?;
        assert_eq!(resp.total_count, 2);
        let actual: Vec<&str> = resp.rows.iter().map(|r| r.storage_key.as_str()).collect();
        assert_eq!(actual, expected);
    }

    let first_page = list_blob_info_keys(
        &host,
        &mut state,
        Some("photo"),
        BlobInfoSortKey::ByteLength,
        BlobInfoSortDirection::Asc,
    )?;
    let row = first_page
        .rows
        .first()
        .ok_or("expected first blob info row")?;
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
fn proto_installed_blob_key_takes_precedence_and_clears_on_session_reset()
-> Result<(), Box<dyn std::error::Error>> {
    let (host, mut state) = open_migrated_engine()?;

    let installed: InstallBlobKeyResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineSystemService/InstallBlobKey",
        &InstallBlobKeyRequest {
            blob_key: vec![0x33_u8; 32],
            blob_namespace: "session-ns".to_owned(),
            allow_local_seeding: false,
        },
    )?;
    assert!(installed.installed);

    let payload = b"installed-session-secret".to_vec();
    let _: WriteBlobResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineBlobService/WriteBlob",
        &WriteBlobRequest {
            storage_key: "session-blob".to_owned(),
            data: payload.clone(),
            encryption: None,
        },
    )?;

    // Installed key wins even when a conflicting override is supplied.
    let conflicting = Some(BlobEncryptionOverride {
        blob_key: vec![0x99_u8; 32],
        blob_namespace: "other-ns".to_owned(),
    });
    let read_back: ReadBlobResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineBlobService/ReadBlob",
        &ReadBlobRequest {
            storage_key: "session-blob".to_owned(),
            encryption: conflicting,
        },
    )?;
    assert_eq!(read_back.data, Some(payload));

    // After ClearSession, stateless ReadBlob without override fails closed.
    let _: ClearSessionResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineSystemService/ClearSession",
        &ClearSessionRequest {},
    )?;
    expect_error_code(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineBlobService/ReadBlob",
        &ReadBlobRequest {
            storage_key: "session-blob".to_owned(),
            encryption: None,
        },
        ErrorCode::InvalidArgument,
    )?;
    Ok(())
}
