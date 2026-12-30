//! Additional VFS Protobuf edge-case tests: explicit non-zero `peer_id`,
//! `peer_id: Some(0)` rejection, `Active` sync engine queueing, `VfsReadFile`
//! `encryption` override, and oversized projected attachment `byte_length`.

use serde_json::{Value, json};
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, upsert_attachment_blob_projection,
};
use tearleads_proto::engine::v1::{
    BlobEncryptionOverride, UpsertContainerRequest, UpsertContainerResponse, VfsReadFileRequest,
    VfsReadFileResponse, VfsUpdateNoteRequest, VfsUpdateNoteResponse, WriteBlobRequest,
    WriteBlobResponse,
};
use tearleads_proto::v1::ErrorCode;

use crate::backup::commands_backup::MAX_BACKUP_ARCHIVE_BYTES;
use crate::commands::dispatch_engine_command_with_state;
use crate::host_bridge::HostStoragePort;
use crate::tests_proto_dispatch::ProtoHarness;

const NOW: &str = "2026-12-16T00:00:00.000Z";
const ATT_SHA: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

fn run_json(h: &mut ProtoHarness, method: &str, params: &Value) -> Result<Value, String> {
    let req = json!({ "method": method, "params": params }).to_string();
    let resp_bytes = dispatch_engine_command_with_state(&h.host, &mut h.state, req.as_bytes());
    let resp: Value = serde_json::from_slice(&resp_bytes).map_err(|e| e.to_string())?;
    if resp.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(format!("{method} failed: {resp}"));
    }
    Ok(resp)
}

fn seed_edge_vfs() -> Result<ProtoHarness, Box<dyn std::error::Error>> {
    let mut h = ProtoHarness::open_migrated()?;
    let _: UpsertContainerResponse = h.call(
        "tearleads.engine.v1.EngineContainerService/UpsertContainer",
        &UpsertContainerRequest {
            id: "c-vfs-edge".to_owned(),
            organization_id: "org-1".to_owned(),
            display_name: Some("Edge".to_owned()),
            effective_access_level: Some("write".to_owned()),
            root_lane_member: Some(true),
            ..UpsertContainerRequest::default()
        },
    )?;
    run_json(
        &mut h,
        "saveDocument",
        &json!({
            "localId": "local-edge",
            "documentId": "srv-edge",
            "documentKind": "note",
            "containerId": "c-vfs-edge",
            "organizationId": "org-1",
            "effectiveAccessLevel": "write",
            "runtimePeerSeed": "edge-init",
            "text": "Edge Note\n\nBody.",
            "attachments": [
                { "slotId": "s-enc", "name": "secret.bin", "mimeType": "application/octet-stream", "byteLength": 6, "contentSha256": ATT_SHA },
                { "slotId": "s-big", "name": "huge.bin", "mimeType": "application/octet-stream", "byteLength": 1, "contentSha256": ATT_SHA }
            ],
        }),
    )?;
    Ok(h)
}

#[test]
fn proto_vfs_encryption_override_and_oversized_projection_guard()
-> Result<(), Box<dyn std::error::Error>> {
    let mut h = seed_edge_vfs()?;
    let override_enc = BlobEncryptionOverride {
        blob_key: vec![0x77_u8; 32],
        blob_namespace: "override-ns".to_owned(),
    };
    let _: WriteBlobResponse = h.call(
        "tearleads.engine.v1.EngineBlobService/WriteBlob",
        &WriteBlobRequest {
            storage_key: "edge-att-enc".to_owned(),
            data: b"SECRET".to_vec(),
            encryption: Some(override_enc.clone()),
        },
    )?;
    {
        let mut storage = HostStoragePort::new(&h.host);
        for (slot, key, len) in [
            ("s-enc", "edge-att-enc", 6_i64),
            (
                "s-big",
                "edge-att-missing-huge",
                i64::try_from(MAX_BACKUP_ARCHIVE_BYTES + 1)?,
            ),
        ] {
            upsert_attachment_blob_projection(
                &mut storage,
                &AttachmentBlobProjectionRecord {
                    local_id: "local-edge".to_owned(),
                    slot_id: slot.to_owned(),
                    blob_id: Some(format!("b-{slot}")),
                    storage_key: key.to_owned(),
                    content_sha256: ATT_SHA.to_owned(),
                    mime_type: Some("application/octet-stream".to_owned()),
                    byte_length: len,
                    detached_at: None,
                    updated_at: NOW.to_owned(),
                },
            )?;
        }
    }

    let read_override: VfsReadFileResponse = h.call(
        "tearleads.engine.v1.EngineVfsService/VfsReadFile",
        &VfsReadFileRequest {
            path: "/Edge/Edge Note.md.attachments/secret.bin".to_owned(),
            encryption: Some(override_enc),
        },
    )?;
    assert_eq!(read_override.data.as_slice(), b"SECRET");

    h.expect_err(
        "tearleads.engine.v1.EngineVfsService/VfsReadFile",
        &VfsReadFileRequest {
            path: "/Edge/Edge Note.md.attachments/huge.bin".to_owned(),
            encryption: None,
        },
        ErrorCode::ResourceExhausted,
    )?;
    Ok(())
}

#[test]
fn proto_vfs_explicit_peer_id_and_active_sync_queue() -> Result<(), Box<dyn std::error::Error>> {
    let mut h = seed_edge_vfs()?;
    h.expect_err(
        "tearleads.engine.v1.EngineVfsService/VfsUpdateNote",
        &VfsUpdateNoteRequest {
            folder_path: "/Edge".to_owned(),
            file_name: "Edge Note.md".to_owned(),
            content_utf8: "Edge Note\n\nZero peer.".to_owned(),
            runtime_peer_seed: None,
            user_id: None,
            peer_id: Some(0),
            now_iso: None,
        },
        ErrorCode::InvalidArgument,
    )?;

    run_json(
        &mut h,
        "syncInit",
        &json!({ "apiOrigin": "https://api.example", "userId": "u-1", "deviceId": "dev-1" }),
    )?;
    let updated: VfsUpdateNoteResponse = h.call(
        "tearleads.engine.v1.EngineVfsService/VfsUpdateNote",
        &VfsUpdateNoteRequest {
            folder_path: "/Edge".to_owned(),
            file_name: "Edge Note.md".to_owned(),
            content_utf8: "Edge Note\n\nUpdated with explicit peer.".to_owned(),
            runtime_peer_seed: None,
            user_id: None,
            peer_id: Some(777),
            now_iso: Some(NOW.to_owned()),
        },
    )?;
    assert!(updated.queued_update_id.is_some());
    let sync = h
        .state
        .sync
        .as_ref()
        .ok_or("expected active sync runtime")?;
    assert!(sync.engine.scheduler().has_runnable_work(u64::MAX));
    Ok(())
}
