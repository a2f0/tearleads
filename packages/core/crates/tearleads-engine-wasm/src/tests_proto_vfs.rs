//! End-to-end Rust tests for stateful `EngineVfsService` binary Protobuf RPCs.

use serde_json::{Value, json};
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, upsert_attachment_blob_projection,
};
use tearleads_client::repos::documents::{
    DocumentSyncFailure, get_document, get_document_projection, upsert_document,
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

fn queued_count(h: &ProtoHarness) -> Result<usize, Box<dyn std::error::Error>> {
    let mut storage = HostStoragePort::new(&h.host);
    Ok(list_queued_history_updates(&mut storage, "documents", "local-note-1")?.len())
}

fn open_and_edit_session(
    h: &mut ProtoHarness,
    seed: &str,
    commit_mode: &str,
    edit: &Value,
) -> Result<(), String> {
    run_json_cmd(
        h,
        "openDocumentSession",
        &json!({
            "localId": "local-note-1",
            "runtimePeerSeed": seed,
            "containerId": "c-work",
        }),
    )?;
    run_json_cmd(
        h,
        "applyDocumentSessionEdit",
        &json!({
            "localId": "local-note-1",
            "commitMode": commit_mode,
            "edit": edit,
        }),
    )
}

fn update_note_req(
    content: &str,
    seed: Option<&str>,
    peer_id: Option<u64>,
) -> VfsUpdateNoteRequest {
    VfsUpdateNoteRequest {
        folder_path: "/Work".to_owned(),
        file_name: "Daily Log.md".to_owned(),
        content_utf8: content.to_owned(),
        runtime_peer_seed: seed.map(str::to_owned),
        user_id: Some("user-1".to_owned()),
        peer_id,
        now_iso: Some("2026-12-15T13:00:00.000Z".to_owned()),
    }
}

fn open_seeded_vfs() -> Result<ProtoHarness, Box<dyn std::error::Error>> {
    let mut h = ProtoHarness::open_migrated()?;
    run_json_cmd(
        &mut h,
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
        &mut h,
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
    Ok(h)
}

#[test]
fn proto_vfs_stat_readdir_and_readfile_round_trip() -> Result<(), Box<dyn std::error::Error>> {
    let mut h = open_seeded_vfs()?;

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
    Ok(())
}

fn open_seeded_vfs_with_edit(
    seed: &str,
    commit_mode: &str,
    edit: &Value,
) -> Result<ProtoHarness, Box<dyn std::error::Error>> {
    let mut h = open_seeded_vfs()?;
    open_and_edit_session(&mut h, seed, commit_mode, edit)?;
    Ok(h)
}

#[test]
fn proto_vfs_update_note_icon_noop_and_slice_revisions() -> Result<(), Box<dyn std::error::Error>> {
    // Set a CRDT-stored custom icon via an interactive session (leaving the
    // clean session open) and verify VFS updates preserve it and close it.
    let mut h = open_seeded_vfs_with_edit(
        "icon-seed",
        "immediate",
        &json!({ "kind": "setIcon", "icon": "lucide:star" }),
    )?;
    assert!(h.state.editing_sessions.is_open("local-note-1"));

    let queued_before = queued_count(&h)?;
    let watched_slices = [
        "explorer",
        "document-session",
        "document-history",
        "favorites",
        "sync-queues",
        "system-monitor",
    ];
    let revs_before: Vec<u64> = watched_slices
        .iter()
        .map(|s| Ok(h.slice_rev(s)?.unwrap_or(0)))
        .collect::<Result<_, Box<dyn std::error::Error>>>()?;

    // Identical-content save MUST NOT queue a 0-op update or bump slices.
    let noop: VfsUpdateNoteResponse = h.call(
        &vfs_rpc("VfsUpdateNote"),
        &update_note_req("Daily Log\n\nInitial body.", Some("proto-vfs-seed"), None),
    )?;
    assert_eq!(noop.queued_update_id, None);
    for (idx, slice) in watched_slices.iter().enumerate() {
        assert_eq!(h.slice_rev(slice)?, Some(revs_before[idx]));
    }
    assert_eq!(queued_count(&h)?, queued_before);

    // Real content update queues a Loro update, closes the clean session,
    // preserves the custom icon, and bumps all 6 write-affected slices.
    let updated: VfsUpdateNoteResponse = h.call(
        &vfs_rpc("VfsUpdateNote"),
        &update_note_req(
            "Daily Log\n\nUpdated via proto.",
            Some("proto-vfs-seed"),
            None,
        ),
    )?;
    assert_eq!(updated.local_id, "local-note-1");
    assert_eq!(updated.document_id, "srv-doc-1");
    assert_eq!(updated.file_name, "Daily Log.md");
    assert_eq!(updated.title, "Daily Log");
    assert!(
        updated
            .queued_update_id
            .as_deref()
            .is_some_and(|s| !s.is_empty())
    );
    assert!(!h.state.editing_sessions.is_open("local-note-1"));

    for (idx, slice) in watched_slices.iter().enumerate() {
        assert_eq!(h.slice_rev(slice)?, Some(revs_before[idx] + 1));
    }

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
    let proj = get_document_projection(&mut storage, "local-note-1")?.ok_or("missing proj")?;
    assert_eq!(proj.icon.as_deref(), Some("lucide:star"));
    assert_eq!(queued_count(&h)?, queued_before + 1);
    Ok(())
}

#[test]
fn proto_vfs_defer_remote_sync_exports_combined_delta() -> Result<(), Box<dyn std::error::Error>> {
    let mut h = open_seeded_vfs_with_edit(
        "defer-seed",
        "deferRemoteSync",
        &json!({ "kind": "setText", "text": "Daily Log\n\nDeferred edit." }),
    )?;
    let queued_after_defer = queued_count(&h)?;
    let pending_before = get_document(
        &mut HostStoragePort::new(&h.host),
        "documents",
        "local-note-1",
    )?
    .ok_or("missing doc")?
    .pending_base_version;

    // Even saving the exact same text as the deferred edit must flush the
    // unexported deferred ops and advance pending_base_version.
    let flushed: VfsUpdateNoteResponse = h.call(
        &vfs_rpc("VfsUpdateNote"),
        &update_note_req("Daily Log\n\nDeferred edit.", Some("proto-vfs-seed"), None),
    )?;
    assert!(flushed.queued_update_id.is_some());

    assert_eq!(queued_count(&h)?, queued_after_defer + 1);
    let pending_after = get_document(
        &mut HostStoragePort::new(&h.host),
        "documents",
        "local-note-1",
    )?
    .ok_or("missing doc")?
    .pending_base_version;
    assert_ne!(pending_after, pending_before);

    // Repeating the same text a second time is now a true no-op.
    let second: VfsUpdateNoteResponse = h.call(
        &vfs_rpc("VfsUpdateNote"),
        &update_note_req("Daily Log\n\nDeferred edit.", Some("proto-vfs-seed"), None),
    )?;
    assert_eq!(second.queued_update_id, None);
    Ok(())
}

#[test]
fn proto_vfs_error_codes_remotely_purged_and_unsaved_session_guard()
-> Result<(), Box<dyn std::error::Error>> {
    let mut h = open_seeded_vfs()?;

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

    for (seed, peer_id) in [(None, None), (Some("seed"), Some(42))] {
        h.expect_err(
            &vfs_rpc("VfsUpdateNote"),
            &update_note_req("Daily Log\n\nX", seed, peer_id),
            ErrorCode::InvalidArgument,
        )?;
    }

    // Open an editing session with staged (unsaved) edits and prove VFS refuses
    // with a specific message and queues zero updates.
    open_and_edit_session(
        &mut h,
        "session-seed",
        "stageOnly",
        &json!({ "kind": "setText", "text": "Unsaved Draft" }),
    )?;
    let queued_before_unsaved = queued_count(&h)?;
    let unsaved_msg = h.expect_err_message(
        &vfs_rpc("VfsUpdateNote"),
        &update_note_req(
            "Daily Log\n\nOverwrite Attempt",
            Some("proto-vfs-seed"),
            None,
        ),
        ErrorCode::InvalidArgument,
    )?;
    assert!(unsaved_msg.contains("unsaved edits"), "got: {unsaved_msg}");
    assert_eq!(queued_count(&h)?, queued_before_unsaved);
    let _ = h.state.editing_sessions.close_session("local-note-1");

    // Mark the note RemotelyPurged and prove both VfsStat and VfsUpdateNote fail closed.
    {
        let mut storage = HostStoragePort::new(&h.host);
        let mut rec =
            get_document(&mut storage, "documents", "local-note-1")?.ok_or("missing doc")?;
        rec.sync_failure = DocumentSyncFailure::RemotelyPurged {
            message: "purged by admin".to_owned(),
            attempted_at: NOW.to_owned(),
        };
        let _ = upsert_document(&mut storage, &rec)?;
    }
    let purged_stat: VfsStatResponse = h.call(
        &vfs_rpc("VfsStat"),
        &VfsStatRequest {
            path: "/Work/Daily Log.md".to_owned(),
        },
    )?;
    assert!(!purged_stat.attr.ok_or("missing attr")?.writable);
    let purged_msg = h.expect_err_message(
        &vfs_rpc("VfsUpdateNote"),
        &update_note_req("Daily Log\n\nAfter Purge", Some("proto-vfs-seed"), None),
        ErrorCode::InvalidArgument,
    )?;
    assert!(purged_msg.contains("purged"), "got: {purged_msg}");
    Ok(())
}
