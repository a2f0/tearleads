//! Fault-injection tests proving `PortError::StorageFull` and
//! `BlobError::StorageFull` map to `ErrorCode::ResourceExhausted` with
//! `[storage_full]` across Protobuf RPCs and `"storage_full"` in sync error
//! payloads.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::HashMap;

use tearleads_client::ports::{PortError, SqlQuery, StoragePort as _};
use tearleads_client::repos::RepoError;
use tearleads_engine::blobs::BlobError;
use tearleads_engine::sync::SyncError;
use tearleads_proto::engine::v1::{
    InstallBlobKeyRequest, InstallBlobKeyResponse, SaveDocumentRequest, UpsertContainerRequest,
    WriteBlobRequest,
};
use tearleads_proto::v1::ErrorCode;

use crate::remote_tape_codec::encode_sync_error_payload;
use crate::tests_proto_dispatch::ProtoHarness;

fn save_note_req(local_id: &str, text: String, seed: &str) -> SaveDocumentRequest {
    SaveDocumentRequest {
        local_id: local_id.to_owned(),
        organization_id: Some("org-1".to_owned()),
        document_kind: Some("note".to_owned()),
        text: Some(text),
        runtime_peer_seed: seed.to_owned(),
        document_id: None,
        container_id: None,
        icon: None,
        effective_access_level: None,
        fields: HashMap::new(),
        rows: Vec::new(),
        attachments: Vec::new(),
        user_id: None,
        encryption: None,
    }
}

fn assert_storage_full_rpc<Req: tearleads_proto::Message>(
    h: &mut ProtoHarness,
    method: &str,
    request: &Req,
) {
    let msg = h
        .expect_err_message(method, request, ErrorCode::ResourceExhausted)
        .unwrap();
    assert!(
        msg.starts_with("[storage_full] "),
        "{method}: expected [storage_full] prefix, got {msg:?}"
    );
}

#[test]
fn proto_rpcs_surface_resource_exhausted_with_storage_full_tag() {
    let mut h = ProtoHarness::open_migrated().unwrap();
    let _: InstallBlobKeyResponse = h
        .call(
            "tearleads.engine.v1.EngineSystemService/InstallBlobKey",
            &InstallBlobKeyRequest {
                blob_key: vec![0x11_u8; 32],
                blob_namespace: "ns-full".to_owned(),
                allow_local_seeding: false,
            },
        )
        .unwrap();

    // Blob quota exhaustion -> RESOURCE_EXHAUSTED + [storage_full].
    h.host.set_disk_full(true);
    assert_storage_full_rpc(
        &mut h,
        "tearleads.engine.v1.EngineBlobService/WriteBlob",
        &WriteBlobRequest {
            storage_key: "k-full".to_owned(),
            data: b"payload".to_vec(),
            encryption: None,
        },
    );
    h.host.set_disk_full(false);

    // SQLite disk full -> RESOURCE_EXHAUSTED + [storage_full] on container and document writes.
    h.host.set_sql_full(true);
    assert_storage_full_rpc(
        &mut h,
        "tearleads.engine.v1.EngineContainerService/UpsertContainer",
        &UpsertContainerRequest {
            id: "ctr-full".to_owned(),
            organization_id: "org-1".to_owned(),
            display_name: Some("Full".to_owned()),
            effective_access_level: Some("admin".to_owned()),
            root_lane_member: Some(false),
            ..UpsertContainerRequest::default()
        },
    );
    assert_storage_full_rpc(
        &mut h,
        "tearleads.engine.v1.EngineDocumentService/SaveDocument",
        &save_note_req("doc-full", "hello".to_owned(), "seed-full"),
    );
}

#[test]
fn real_sqlite_max_page_count_surfaces_storage_full_through_proto_save_document() {
    let mut h = ProtoHarness::open_migrated().unwrap();
    // Clamping max_page_count to the current page count forces the next page-growing write
    // to fail inside real SQLite with SQLITE_FULL.
    let _ = h
        .host
        .db
        .borrow_mut()
        .exec(&SqlQuery {
            sql: "PRAGMA max_page_count = 1".to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();

    assert_storage_full_rpc(
        &mut h,
        "tearleads.engine.v1.EngineDocumentService/SaveDocument",
        &save_note_req("doc-real-full", "A".repeat(128 * 1024), "seed-real-full"),
    );
}

#[test]
fn encode_sync_error_payload_tags_all_storage_full_variants() {
    let cases = [
        SyncError::Port(PortError::StorageFull("SQLITE_FULL".to_owned())),
        SyncError::Repo(RepoError::Storage(PortError::StorageFull(
            "SQLITE_FULL".to_owned(),
        ))),
        SyncError::Blob(BlobError::StorageFull("ENOSPC".to_owned())),
        SyncError::FolderKeyNotRenewed {
            container_id: "c-1".to_owned(),
            reason: Box::new(SyncError::Port(PortError::StorageFull(
                "SQLITE_FULL".to_owned(),
            ))),
        },
    ];
    for err in &cases {
        let encoded = encode_sync_error_payload(err, false);
        assert_eq!(encoded["errorCode"], "storage_full", "{encoded}");
    }
}
