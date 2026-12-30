//! End-to-end Rust tests for stateful `EngineVfsService` binary Protobuf RPCs.

use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, upsert_attachment_blob_projection,
};
use tearleads_client::repos::documents::{
    DocumentSyncFailure, get_document, get_document_projection, upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, list_queued_history_updates,
};
use tearleads_proto::engine::v1::{
    ApplyDocumentSessionEditRequest, ApplyDocumentSessionEditResponse, ApplySessionEditOperation,
    DocumentSessionCommitMode, DocumentSessionEdit, InstallBlobKeyRequest, InstallBlobKeyResponse,
    OpenDocumentSessionRequest, OpenDocumentSessionResponse, SetIconSessionEdit,
    SetTextSessionEdit, VfsEntryKind, VfsReadDirRequest, VfsReadDirResponse, VfsReadFileRequest,
    VfsReadFileResponse, VfsStatRequest, VfsStatResponse, VfsUpdateNoteRequest,
    VfsUpdateNoteResponse, WriteBlobRequest, WriteBlobResponse,
    apply_document_session_edit_request, document_session_edit,
};
use tearleads_proto::v1::ErrorCode;

use crate::host_bridge::HostStoragePort;
use crate::test_host::{SeedFolderNote, attachment_input_proto, upsert_and_save_note_proto};
use crate::tests_proto_dispatch::ProtoHarness;

const NOW: &str = "2026-12-15T12:00:00.000Z";
const ATT_SHA256: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

fn vfs_rpc(op: &str) -> String {
    format!("tearleads.engine.v1.EngineVfsService/{op}")
}

fn queued_partial_range(row: &DocumentHistoryUpdate) -> Option<(&str, &str, &str)> {
    match &row.state {
        HistoryUpdateState::QueuedLocal {
            update_id,
            partial: Some(r),
            ..
        } => Some((
            update_id.as_str(),
            r.start_version_vector.as_str(),
            r.end_version_vector.as_str(),
        )),
        _ => None,
    }
}

fn stat_req(path: &str) -> VfsStatRequest {
    VfsStatRequest {
        path: path.to_owned(),
    }
}

fn read_file_req(path: &str) -> VfsReadFileRequest {
    VfsReadFileRequest {
        path: path.to_owned(),
        encryption: None,
    }
}

fn queued_count(h: &ProtoHarness) -> Result<usize, Box<dyn std::error::Error>> {
    let mut storage = HostStoragePort::new(&h.host);
    Ok(list_queued_history_updates(&mut storage, "documents", "local-note-1")?.len())
}

fn open_and_edit_session(
    h: &mut ProtoHarness,
    seed: &str,
    commit_mode: DocumentSessionCommitMode,
    edit: document_session_edit::Edit,
) -> Result<ApplyDocumentSessionEditResponse, Box<dyn std::error::Error>> {
    let mut open_req = OpenDocumentSessionRequest::default();
    "local-note-1".clone_into(&mut open_req.local_id);
    seed.clone_into(&mut open_req.runtime_peer_seed);
    open_req.container_id = Some("c-work".to_owned());
    let _: OpenDocumentSessionResponse = h.call(
        "tearleads.engine.v1.EngineDocumentSessionService/OpenDocumentSession",
        &open_req,
    )?;
    h.call(
        "tearleads.engine.v1.EngineDocumentSessionService/ApplyDocumentSessionEdit",
        &ApplyDocumentSessionEditRequest {
            local_id: "local-note-1".to_owned(),
            operation: Some(
                apply_document_session_edit_request::Operation::EditOperation(
                    ApplySessionEditOperation {
                        edit: Some(DocumentSessionEdit { edit: Some(edit) }),
                        commit_mode: commit_mode.into(),
                        user_id: None,
                        base_version: None,
                    },
                ),
            ),
            encryption: None,
        },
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
        now_iso: None,
    }
}

fn open_seeded_vfs() -> Result<ProtoHarness, Box<dyn std::error::Error>> {
    let mut h = ProtoHarness::open_migrated()?;
    let _ = upsert_and_save_note_proto(
        &h.host,
        &mut h.state,
        &SeedFolderNote {
            container_id: "c-work",
            display_name: "Work",
            local_id: "local-note-1",
            document_id: "srv-doc-1",
            runtime_peer_seed: "seed-init-peer",
            text: "Daily Log\n\nInitial body.",
        },
        vec![attachment_input_proto(
            "slot-img",
            None,
            None,
            "diagram.png",
            Some("image/png"),
            9,
            ATT_SHA256,
        )],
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
    let root_stat: VfsStatResponse = h.call(&vfs_rpc("VfsStat"), &stat_req("/"))?;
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
        &read_file_req("/Work/Daily Log.md"),
    )?;
    assert_eq!(
        std::str::from_utf8(&note_bytes.data)?,
        "Daily Log\n\nInitial body."
    );

    // Reading an attachment without an installed blob key fails with InvalidArgument.
    h.expect_err(
        &vfs_rpc("VfsReadFile"),
        &read_file_req("/Work/Daily Log.md.attachments/diagram.png"),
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
        &read_file_req("/Work/Daily Log.md.attachments/diagram.png"),
    )?;
    assert_eq!(att.data.as_slice(), b"PNG-BYTES");
    Ok(())
}

fn open_seeded_vfs_with_edit(
    seed: &str,
    commit_mode: DocumentSessionCommitMode,
    edit: document_session_edit::Edit,
) -> Result<ProtoHarness, Box<dyn std::error::Error>> {
    let mut h = open_seeded_vfs()?;
    let _ = open_and_edit_session(&mut h, seed, commit_mode, edit)?;
    Ok(h)
}

#[test]
fn proto_vfs_update_note_icon_noop_and_slice_revisions() -> Result<(), Box<dyn std::error::Error>> {
    // Set a CRDT-stored custom icon via an interactive session (leaving the
    // clean session open) and verify VFS updates preserve it and close it.
    let mut h = open_seeded_vfs_with_edit(
        "icon-seed",
        DocumentSessionCommitMode::Immediate,
        document_session_edit::Edit::SetIcon(SetIconSessionEdit {
            icon: Some("lucide:star".to_owned()),
        }),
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
        &read_file_req("/Work/Daily Log.md"),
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
        DocumentSessionCommitMode::DeferRemoteSync,
        document_session_edit::Edit::SetText(SetTextSessionEdit {
            text: "Daily Log\n\nDeferred edit.".to_owned(),
        }),
    )?;
    let queued_after_defer = queued_count(&h)?;
    let pending_of = |host: &crate::test_host::NativeCallbackHost| {
        get_document(&mut HostStoragePort::new(host), "documents", "local-note-1")
            .ok()
            .flatten()
            .and_then(|d| d.pending_base_version)
    };
    let pending_before = pending_of(&h.host);

    // Even saving the exact same text as the deferred edit must flush the
    // unexported deferred ops and advance pending_base_version.
    let flushed: VfsUpdateNoteResponse = h.call(
        &vfs_rpc("VfsUpdateNote"),
        &update_note_req("Daily Log\n\nDeferred edit.", Some("proto-vfs-seed"), None),
    )?;
    assert!(flushed.queued_update_id.is_some());

    assert_eq!(queued_count(&h)?, queued_after_defer + 1);
    assert_ne!(pending_of(&h.host), pending_before);

    // Repeating the same text a second time is now a true no-op.
    let second: VfsUpdateNoteResponse = h.call(
        &vfs_rpc("VfsUpdateNote"),
        &update_note_req("Daily Log\n\nDeferred edit.", Some("proto-vfs-seed"), None),
    )?;
    assert_eq!(second.queued_update_id, None);
    Ok(())
}

#[test]
fn proto_vfs_reopen_session_does_not_overlap_and_refuses_relinked()
-> Result<(), Box<dyn std::error::Error>> {
    let mut h = open_seeded_vfs()?;
    // Simulate a previously synced note (committed_version set to initial snapshot).
    {
        let mut storage = HostStoragePort::new(&h.host);
        let mut rec =
            get_document(&mut storage, "documents", "local-note-1")?.ok_or("missing doc")?;
        rec.committed_version = Some(rec.snapshot_end_version.clone());
        let _ = upsert_document(&mut storage, &rec)?;
    }

    let vfs_upd: VfsUpdateNoteResponse = h.call(
        &vfs_rpc("VfsUpdateNote"),
        &update_note_req("Daily Log\n\nFirst VFS edit.", Some("proto-vfs-seed"), None),
    )?;
    let first_id = vfs_upd.queued_update_id.ok_or("expected queued update")?;

    // Reopen session and apply an immediate edit; its queued range must start
    // where the VFS update ended rather than falsely rebasing to committed_version.
    let session_resp = open_and_edit_session(
        &mut h,
        "reopen-seed",
        DocumentSessionCommitMode::Immediate,
        document_session_edit::Edit::SetText(SetTextSessionEdit {
            text: "Daily Log\n\nSecond session edit.".to_owned(),
        }),
    )?;
    let second_id = session_resp
        .snapshot
        .as_ref()
        .and_then(|s| s.queued_update_id.as_deref())
        .ok_or("missing session queuedUpdateId")?;
    let queued = list_queued_history_updates(
        &mut HostStoragePort::new(&h.host),
        "documents",
        "local-note-1",
    )?;
    let vfs_end = queued
        .iter()
        .filter_map(queued_partial_range)
        .find(|(id, _, _)| *id == first_id)
        .map(|(_, _, end)| end)
        .ok_or("missing VFS queued row")?;
    let second_start = queued
        .iter()
        .filter_map(queued_partial_range)
        .find(|(id, _, _)| *id == second_id)
        .map(|(_, start, _)| start)
        .ok_or("missing session queued row")?;
    assert_eq!(second_start, vfs_end);

    // A clean open session marked RelinkedElsewhere is read-only; VFS must
    // refuse to overwrite it and preserve the open session marker.
    assert!(
        h.state
            .editing_sessions
            .mark_relinked_elsewhere("local-note-1")
    );
    let msg = h.expect_err_message(
        &vfs_rpc("VfsUpdateNote"),
        &update_note_req(
            "Daily Log\n\nBlocked relinked",
            Some("proto-vfs-seed"),
            None,
        ),
        ErrorCode::InvalidArgument,
    )?;
    assert!(msg.contains("read-only"), "got: {msg}");
    assert!(h.state.editing_sessions.is_open("local-note-1"));
    Ok(())
}

#[test]
fn proto_vfs_error_codes_remotely_purged_and_unsaved_session_guard()
-> Result<(), Box<dyn std::error::Error>> {
    let mut h = open_seeded_vfs()?;

    h.expect_err(
        &vfs_rpc("VfsStat"),
        &stat_req("/Missing"),
        ErrorCode::NotFound,
    )?;
    h.expect_err(
        &vfs_rpc("VfsStat"),
        &stat_req("/Work/../secret"),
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
        &read_file_req("/Work"),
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
    let _ = open_and_edit_session(
        &mut h,
        "session-seed",
        DocumentSessionCommitMode::StageOnly,
        document_session_edit::Edit::SetText(SetTextSessionEdit {
            text: "Unsaved Draft".to_owned(),
        }),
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

    // Mark the note RemotelyPurged and prove VfsStat reports read-only and VfsUpdateNote fails closed.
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
    let purged_stat: VfsStatResponse =
        h.call(&vfs_rpc("VfsStat"), &stat_req("/Work/Daily Log.md"))?;
    assert!(!purged_stat.attr.ok_or("missing attr")?.writable);
    let purged_msg = h.expect_err_message(
        &vfs_rpc("VfsUpdateNote"),
        &update_note_req("Daily Log\n\nAfter Purge", Some("proto-vfs-seed"), None),
        ErrorCode::InvalidArgument,
    )?;
    assert!(purged_msg.contains("purged"), "got: {purged_msg}");
    Ok(())
}
