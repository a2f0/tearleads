//! Additional VFS Protobuf edge-case tests: explicit non-zero `peer_id`,
//! `peer_id: Some(0)` rejection, `Active` sync engine queueing, `VfsReadFile`
//! `encryption` override, and oversized projected attachment `byte_length`.

use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, upsert_attachment_blob_projection,
};
use tearleads_proto::engine::v1::{
    BlobEncryptionOverride, VfsReadFileRequest, VfsReadFileResponse, VfsUpdateNoteRequest,
    VfsUpdateNoteResponse, WriteBlobRequest, WriteBlobResponse,
};
use tearleads_proto::v1::ErrorCode;

use crate::backup::commands_backup::MAX_BACKUP_ARCHIVE_BYTES;
use crate::host_bridge::HostStoragePort;
use crate::test_host::{
    SeedFolderNote, attachment_input_proto, init_sync_session, upsert_and_save_note_proto,
};
use crate::tests_proto_dispatch::ProtoHarness;

const NOW: &str = "2026-12-16T00:00:00.000Z";
const ATT_SHA: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

fn seed_edge_vfs() -> Result<ProtoHarness, Box<dyn std::error::Error>> {
    let mut h = ProtoHarness::open_migrated()?;
    let _ = upsert_and_save_note_proto(
        &h.host,
        &mut h.state,
        &SeedFolderNote {
            container_id: "c-vfs-edge",
            display_name: "Edge",
            local_id: "local-edge",
            document_id: "srv-edge",
            runtime_peer_seed: "edge-init",
            text: "Edge Note\n\nBody.",
        },
        vec![
            attachment_input_proto(
                "s-enc",
                None,
                None,
                "secret.bin",
                Some("application/octet-stream"),
                6,
                ATT_SHA,
            ),
            attachment_input_proto(
                "s-big",
                None,
                None,
                "huge.bin",
                Some("application/octet-stream"),
                1,
                ATT_SHA,
            ),
        ],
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

    init_sync_session(&h.host, &mut h.state, "u-1", "dev-1", None);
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
