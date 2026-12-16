//! End-to-end Rust tests for stateful `EngineVfsService` binary Protobuf RPCs.

use serde_json::{Value, json};
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, upsert_attachment_blob_projection,
};
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_proto::engine::v1::{
    InstallBlobKeyRequest, InstallBlobKeyResponse, VfsEntryKind, VfsReadDirRequest,
    VfsReadDirResponse, VfsReadFileRequest, VfsReadFileResponse, VfsStatRequest, VfsStatResponse,
    VfsUpdateNoteRequest, VfsUpdateNoteResponse, WriteBlobRequest, WriteBlobResponse,
};
use tearleads_proto::v1::ErrorCode;

use crate::commands::dispatch_engine_command_with_state;
use crate::host_bridge::HostStoragePort;
use crate::tests_proto_dispatch::ProtoHarness;

const NOW: &str = "2026-12-15T12:00:00.000Z";
const ATT_SHA256: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

fn vfs_rpc(op: &str) -> String {
    format!("tearleads.engine.v1.EngineVfsService/{op}")
}

fn run_json_cmd(h: &mut ProtoHarness, method: &str, params: &Value) -> Result<(), String> {
    let req = json!({ "method": method, "params": params }).to_string();
    let resp_bytes = dispatch_engine_command_with_state(&h.host, &mut h.state, req.as_bytes());
    let resp: Value = serde_json::from_slice(&resp_bytes).map_err(|e| e.to_string())?;
    if resp.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(format!("{method} failed: {resp}"));
    }
    Ok(())
}

fn seed_vfs_workspace(h: &mut ProtoHarness) -> Result<(), Box<dyn std::error::Error>> {
    run_json_cmd(
        h,
        "upsertContainer",
        &json!({
            "id": "c-work",
            "organizationId": "org-1",
            "parentId": null,
            "displayName": "Work",
            "effectiveAccessLevel": "write",
            "rootLaneMember": true,
        }),
    )?;
    run_json_cmd(
        h,
        "saveDocument",
        &json!({
            "localId": "local-note-1",
            "documentId": "srv-doc-1",
            "documentKind": "note",
            "containerId": "c-work",
            "organizationId": "org-1",
            "effectiveAccessLevel": "write",
            "runtimePeerSeed": "seed-init-peer",
            "text": "Daily Log\n\nInitial body.",
            "attachments": [{
                "slotId": "slot-img",
                "name": "diagram.png",
                "mimeType": "image/png",
                "byteLength": 9,
                "contentSha256": ATT_SHA256,
            }],
        }),
    )?;
    let mut storage = HostStoragePort::new(&h.host);
    upsert_attachment_blob_projection(
        &mut storage,
        &AttachmentBlobProjectionRecord {
            local_id: "local-note-1".to_owned(),
            slot_id: "slot-img".to_owned(),
            blob_id: Some("blob-1".to_owned()),
            storage_key: "vfs-att-key".to_owned(),
            content_sha256: ATT_SHA256.to_owned(),
            mime_type: Some("image/png".to_owned()),
            byte_length: 9,
            detached_at: None,
            updated_at: NOW.to_owned(),
        },
    )?;
    Ok(())
}

#[test]
fn proto_vfs_stat_readdir_readfile_and_update_note_round_trip()
-> Result<(), Box<dyn std::error::Error>> {
    let mut h = ProtoHarness::open_migrated()?;
    seed_vfs_workspace(&mut h)?;

    // Reading root and note file works even before a blob key is installed.
    let root_stat: VfsStatResponse = h.call(
        &vfs_rpc("VfsStat"),
        &VfsStatRequest {
            path: "/".to_owned(),
        },
    )?;
    let root_attr = root_stat.attr.ok_or("missing root attr")?;
    assert_eq!(root_attr.inode, 1);
    assert_eq!(root_attr.kind, i32::from(VfsEntryKind::Directory));
    assert!(!root_attr.writable);

    let dir: VfsReadDirResponse = h.call(
        &vfs_rpc("VfsReadDir"),
        &VfsReadDirRequest {
            path: "/Work".to_owned(),
        },
    )?;
    let names: Vec<&str> = dir.entries.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(names, vec!["Daily Log.md", "Daily Log.md.attachments"]);

    let note_bytes: VfsReadFileResponse = h.call(
        &vfs_rpc("VfsReadFile"),
        &VfsReadFileRequest {
            path: "/Work/Daily Log.md".to_owned(),
            encryption: None,
        },
    )?;
    assert_eq!(
        std::str::from_utf8(&note_bytes.data)?,
        "Daily Log\n\nInitial body."
    );

    // Reading an attachment without an installed blob key fails with InvalidArgument.
    h.expect_err(
        &vfs_rpc("VfsReadFile"),
        &VfsReadFileRequest {
            path: "/Work/Daily Log.md.attachments/diagram.png".to_owned(),
            encryption: None,
        },
        ErrorCode::InvalidArgument,
    )?;

    // Install blob key, write attachment blob, and read it through VFS.
    let _: InstallBlobKeyResponse = h.call(
        "tearleads.engine.v1.EngineSystemService/InstallBlobKey",
        &InstallBlobKeyRequest {
            blob_key: vec![0x5a_u8; 32],
            blob_namespace: "vfs-ns".to_owned(),
            allow_local_seeding: false,
        },
    )?;
    let _: WriteBlobResponse = h.call(
        "tearleads.engine.v1.EngineBlobService/WriteBlob",
        &WriteBlobRequest {
            storage_key: "vfs-att-key".to_owned(),
            data: b"PNG-BYTES".to_vec(),
            encryption: None,
        },
    )?;
    let att: VfsReadFileResponse = h.call(
        &vfs_rpc("VfsReadFile"),
        &VfsReadFileRequest {
            path: "/Work/Daily Log.md.attachments/diagram.png".to_owned(),
            encryption: None,
        },
    )?;
    assert_eq!(att.data.as_slice(), b"PNG-BYTES");

    let mut storage = HostStoragePort::new(&h.host);
    let queued_before =
        list_queued_history_updates(&mut storage, "documents", "local-note-1")?.len();

    // In-place note update queues a Loro history update and refreshes projections.
    let updated: VfsUpdateNoteResponse = h.call(
        &vfs_rpc("VfsUpdateNote"),
        &VfsUpdateNoteRequest {
            folder_path: "/Work".to_owned(),
            file_name: "Daily Log.md".to_owned(),
            content_utf8: "Daily Log\n\nUpdated via proto.".to_owned(),
            runtime_peer_seed: Some("proto-vfs-seed".to_owned()),
            user_id: Some("user-1".to_owned()),
            peer_id: None,
            now_iso: Some("2026-12-15T13:00:00.000Z".to_owned()),
        },
    )?;
    assert_eq!(updated.local_id, "local-note-1");
    assert_eq!(updated.document_id, "srv-doc-1");
    assert_eq!(updated.file_name, "Daily Log.md");
    assert_eq!(updated.title, "Daily Log");
    assert_ne!(updated.queued_update_id, "");

    let updated_bytes: VfsReadFileResponse = h.call(
        &vfs_rpc("VfsReadFile"),
        &VfsReadFileRequest {
            path: "/Work/Daily Log.md".to_owned(),
            encryption: None,
        },
    )?;
    assert_eq!(
        std::str::from_utf8(&updated_bytes.data)?,
        "Daily Log\n\nUpdated via proto."
    );

    let mut storage = HostStoragePort::new(&h.host);
    let queued_after =
        list_queued_history_updates(&mut storage, "documents", "local-note-1")?.len();
    assert_eq!(queued_after, queued_before + 1);
    Ok(())
}

#[test]
fn proto_vfs_error_codes_and_unsaved_session_guard() -> Result<(), Box<dyn std::error::Error>> {
    let mut h = ProtoHarness::open_migrated()?;
    seed_vfs_workspace(&mut h)?;

    // NotFound vs InvalidArgument vs traversal.
    h.expect_err(
        &vfs_rpc("VfsStat"),
        &VfsStatRequest {
            path: "/Missing".to_owned(),
        },
        ErrorCode::NotFound,
    )?;
    h.expect_err(
        &vfs_rpc("VfsStat"),
        &VfsStatRequest {
            path: "/Work/../secret".to_owned(),
        },
        ErrorCode::InvalidArgument,
    )?;
    h.expect_err(
        &vfs_rpc("VfsReadDir"),
        &VfsReadDirRequest {
            path: "/Work/Daily Log.md".to_owned(),
        },
        ErrorCode::InvalidArgument,
    )?;
    h.expect_err(
        &vfs_rpc("VfsReadFile"),
        &VfsReadFileRequest {
            path: "/Work".to_owned(),
            encryption: None,
        },
        ErrorCode::InvalidArgument,
    )?;

    // Peer-ID argument validation.
    for (seed, peer_id) in [(None, None), (Some("seed"), Some(42))] {
        h.expect_err(
            &vfs_rpc("VfsUpdateNote"),
            &VfsUpdateNoteRequest {
                folder_path: "/Work".to_owned(),
                file_name: "Daily Log.md".to_owned(),
                content_utf8: "# X".to_owned(),
                runtime_peer_seed: seed.map(str::to_owned),
                user_id: None,
                peer_id,
                now_iso: None,
            },
            ErrorCode::InvalidArgument,
        )?;
    }

    // Open an editing session with staged (unsaved) edits and prove VFS refuses to clobber it.
    run_json_cmd(
        &mut h,
        "openDocumentSession",
        &json!({
            "localId": "local-note-1",
            "runtimePeerSeed": "session-seed",
            "containerId": "c-work",
        }),
    )?;
    run_json_cmd(
        &mut h,
        "applyDocumentSessionEdit",
        &json!({
            "localId": "local-note-1",
            "commitMode": "stageOnly",
            "edit": { "kind": "setText", "text": "Unsaved Draft" },
        }),
    )?;

    h.expect_err(
        &vfs_rpc("VfsUpdateNote"),
        &VfsUpdateNoteRequest {
            folder_path: "/Work".to_owned(),
            file_name: "Daily Log.md".to_owned(),
            content_utf8: "# Overwrite Attempt".to_owned(),
            runtime_peer_seed: Some("proto-vfs-seed".to_owned()),
            user_id: None,
            peer_id: None,
            now_iso: None,
        },
        ErrorCode::InvalidArgument,
    )?;
    Ok(())
}
