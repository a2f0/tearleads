use tearleads_client::repos::documents::{get_document, get_document_projection, upsert_document};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, SettledTailOrigin, append_history_updates,
    list_queued_history_updates,
};
use tearleads_engine::crdt::document_shape::set_document_text;
use tearleads_engine::crdt::{
    create_document_with_peer_id, decode_base64, encode_base64, encode_version_vector,
    export_updates_since, get_import_blob_metadata, import_updates,
};
use tearleads_engine::editing::DocumentSession;
use tearleads_proto::engine::v1 as pb;

use crate::WasmEngineState;
use crate::host_bridge::HostStoragePort;
use crate::test_host::{
    NativeCallbackHost, apply_session_action_proto, apply_session_edit_proto, call_proto,
    call_proto_err, close_session_proto, install_blob_key_proto, list_slice_revisions_proto,
    open_new_session_proto, open_session_proto, open_session_req, queue_attachment_sync_proto,
    save_doc_proto_req, save_document_proto, set_text_edit, setup_migrated_host, sync_step_proto,
    upsert_child_container_proto, upsert_container_proto,
};

fn seed_remote_pull_from_peer(
    host: &NativeCallbackHost,
    local_id: &str,
    remote_peer: loro::PeerID,
    new_text: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut storage = HostStoragePort::new(host);
    let local_rec = tearleads_engine::sync::tail_settlement::reconstruct_document_from_storage(
        &mut storage,
        "documents",
        local_id,
        1,
    )?;
    let remote_doc = create_document_with_peer_id(remote_peer)?;
    let local_all = export_updates_since(&local_rec.doc, None)?;
    import_updates(&remote_doc, &[local_all.as_slice()])?;
    let pre_remote_vv = encode_version_vector(&remote_doc);
    set_document_text(&remote_doc, new_text)?;
    let remote_delta = export_updates_since(&remote_doc, Some(&pre_remote_vv))?;
    let remote_vv = encode_version_vector(&remote_doc);
    append_history_updates(
        &mut storage,
        &[DocumentHistoryUpdate {
            id: "remote:pull-1".to_owned(),
            app_kind: "documents".to_owned(),
            local_id: local_id.to_owned(),
            update_data: encode_base64(&remote_delta),
            created_at: "2026-04-01T00:01:00Z".to_owned(),
            state: HistoryUpdateState::SettledTail {
                origin: SettledTailOrigin::Remote,
                rekey_count: 0,
            },
        }],
    )?;
    let mut rec = get_document(&mut storage, "documents", local_id)?.ok_or("missing")?;
    rec.snapshot_end_version.clone_from(&remote_vv);
    rec.committed_version = Some(remote_vv);
    let _ = upsert_document(&mut storage, &rec)?;
    Ok(())
}

#[test]
fn wasm_save_document_after_remote_pull_exports_only_local_peer_ops()
-> Result<(), Box<dyn std::error::Error>> {
    let (host, mut state) = setup_migrated_host();
    upsert_container_proto(&host, &mut state, "ctr-1", "org-1", Some("Notes"));
    let opened = open_new_session_proto(
        &host,
        &mut state,
        "doc-pull-save",
        "seed-local",
        Some("ctr-1"),
        Some("Local birth"),
    );
    let _ = close_session_proto(&host, &mut state, "doc-pull-save", false);
    let initial_uid = opened
        .queued_update_id
        .clone()
        .ok_or("missing initial queuedUpdateId")?;

    let remote_peer: loro::PeerID = 9_999;
    seed_remote_pull_from_peer(
        &host,
        "doc-pull-save",
        remote_peer,
        "Local birth + remote edit",
    )?;

    let saved = save_document_proto(
        &host,
        &mut state,
        &save_doc_proto_req(
            "doc-pull-save",
            "seed-local",
            Some("ctr-1"),
            None,
            None,
            Some("Local birth + remote edit + local follow-up"),
        ),
    );
    assert_ne!(saved.queued_update_id, initial_uid);

    let mut storage = HostStoragePort::new(&host);
    let queued = list_queued_history_updates(&mut storage, "documents", "doc-pull-save")?;
    let saved_row = queued
        .iter()
        .find(|row| {
            matches!(
                &row.state,
                HistoryUpdateState::QueuedLocal { update_id, .. }
                    if update_id == &saved.queued_update_id
            )
        })
        .ok_or("missing saved queued row")?;
    let raw = decode_base64(&saved_row.update_data)?;
    let meta = get_import_blob_metadata(&raw)?;
    let start_vv =
        loro::VersionVector::decode(&decode_base64(&meta.partial_start_version_vector)?)?;
    let end_vv = loro::VersionVector::decode(&decode_base64(&meta.partial_end_version_vector)?)?;
    assert_eq!(
        start_vv.get(&remote_peer).copied().unwrap_or(0),
        end_vv.get(&remote_peer).copied().unwrap_or(0),
        "saveDocument queued update must never re-export another peer's remote ops"
    );
    Ok(())
}

fn assert_noop_session_ops_do_not_persist(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    local_id: &str,
    unchanged_text: &str,
) {
    let revs_before = list_slice_revisions_proto(host, state);
    for action in [
        pb::DocumentSessionAction::Flush,
        pb::DocumentSessionAction::SettleDeferredInitialUpdate,
    ] {
        assert_eq!(
            apply_session_action_proto(host, state, local_id, action).persisted,
            Some(false)
        );
    }
    assert_eq!(
        apply_session_edit_proto(
            host,
            state,
            local_id,
            set_text_edit(unchanged_text),
            pb::DocumentSessionCommitMode::Immediate,
        )
        .persisted,
        Some(false)
    );
    let revs_after = list_slice_revisions_proto(host, state);
    assert_eq!(revs_before.get(1), revs_after.get(1));
}

#[test]
fn wasm_open_session_preserves_move_and_noop_flush_does_not_mark_persisted()
-> Result<(), Box<dyn std::error::Error>> {
    let (host, mut state) = setup_migrated_host();
    upsert_container_proto(&host, &mut state, "ctr-a", "org-1", Some("Folder A"));
    upsert_child_container_proto(
        &host,
        &mut state,
        "ctr-b",
        "org-1",
        "ctr-a",
        Some("Folder B"),
    );
    let _ = open_new_session_proto(
        &host,
        &mut state,
        "doc-move",
        "seed-move",
        Some("ctr-a"),
        Some("Before move"),
    );
    assert_noop_session_ops_do_not_persist(&host, &mut state, "doc-move", "Before move");

    let _: pb::RelinkDocumentResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineDocumentService/RelinkDocument",
        &pb::RelinkDocumentRequest {
            local_id: Some("doc-move".to_owned()),
            source_container_id: Some("ctr-a".to_owned()),
            target_container_id: Some("ctr-b".to_owned()),
            ..Default::default()
        },
    )?;
    let edited = apply_session_edit_proto(
        &host,
        &mut state,
        "doc-move",
        set_text_edit("Edited after move"),
        pb::DocumentSessionCommitMode::Immediate,
    );
    assert_eq!(edited.persisted, Some(true));
    assert_eq!(edited.container_id.as_deref(), Some("ctr-b"));
    let mut storage = HostStoragePort::new(&host);
    let proj = get_document_projection(&mut storage, "doc-move")?.ok_or("missing projection")?;
    assert_eq!(proj.container_id.as_deref(), Some("ctr-b"));

    // An edit that cannot be saved any more, because the note was moved elsewhere,
    // keeps the note open, and its folder is not deleted around it.
    let _ = apply_session_edit_proto(
        &host,
        &mut state,
        "doc-move",
        set_text_edit("Staged before relink"),
        pb::DocumentSessionCommitMode::StageOnly,
    );
    let _ = apply_session_action_proto(
        &host,
        &mut state,
        "doc-move",
        pb::DocumentSessionAction::MarkRelinkedElsewhere,
    );
    let refused = call_proto_err(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineContainerService/DeleteContainer",
        &pb::DeleteContainerRequest {
            container_id: "ctr-b".to_owned(),
            required_ancestor_id: None,
        },
    );
    assert!(
        refused.message.contains("is not empty"),
        "{}",
        refused.message
    );
    let session = state.editing_sessions.get("doc-move");
    assert!(session.is_some_and(DocumentSession::unsaved_local_edits));
    Ok(())
}

fn open_att_session(host: &NativeCallbackHost, state: &mut WasmEngineState, doc_id: &str) {
    let mut req = open_session_req(
        "loc-att",
        "seed-att",
        Some(crate::sync::tests_live_sync::CTR_ID),
        false,
    );
    req.document_id = Some(doc_id.to_owned());
    let _ = open_session_proto(host, state, &req);
}

fn seed_session_for_attachment_backoff(host: &NativeCallbackHost, state: &mut WasmEngineState) {
    install_blob_key_proto(host, state, &[0x42_u8; 32], "ns-session-att");
    upsert_container_proto(
        host,
        state,
        crate::sync::tests_live_sync::CTR_ID,
        crate::sync::tests_live_sync::ORG_ID,
        None,
    );
    let mut save_req = save_doc_proto_req(
        "loc-att",
        "seed-att",
        Some(crate::sync::tests_live_sync::CTR_ID),
        None,
        None,
        Some("v0"),
    );
    save_req.document_id = Some(crate::sync::tests_live_sync::DOC_ID.to_owned());
    let _ = save_document_proto(host, state, &save_req);
    open_att_session(host, state, crate::sync::tests_live_sync::DOC_ID);
}

fn put_blob_in_backoff(
    host: &NativeCallbackHost,
    st: &mut WasmEngineState,
    doc_id: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    queue_attachment_sync_proto(host, st, "loc-att", doc_id);
    let mut s = sync_step_proto(host, st);
    while let Some(req_id) = s.pending_http_request_id {
        let resp: pb::SyncDeliverHttpErrorResponse = call_proto(
            host,
            st,
            "tearleads.engine.v1.EngineSyncService/SyncDeliverHttpError",
            &pb::SyncDeliverHttpErrorRequest {
                request_id: req_id,
                message: "blob fail".to_owned(),
                response_rejected: false,
            },
        )?;
        s = resp.status.ok_or("missing status")?;
    }
    Ok(())
}

#[test]
fn staged_attachment_flush_clears_blob_backoff_and_close_discards_flag()
-> Result<(), Box<dyn std::error::Error>> {
    let (host, mut state, _actor) = crate::sync::tests_live_sync::setup_authed_engine(true);
    seed_session_for_attachment_backoff(&host, &mut state);
    let doc_id = crate::sync::tests_live_sync::DOC_ID;
    let att_count = |st: &mut WasmEngineState| -> Result<usize, Box<dyn std::error::Error>> {
        let resp: pb::GetSyncStatusResponse = call_proto(
            &host,
            st,
            "tearleads.engine.v1.EngineSyncService/GetSyncStatus",
            &pb::GetSyncStatusRequest {},
        )?;
        Ok(resp.status.map_or(0, |s| s.pending_attachment_syncs.len()))
    };

    // Plain-text immediate edit must NOT clear blob backoff.
    put_blob_in_backoff(&host, &mut state, doc_id)?;
    assert_eq!(att_count(&mut state)?, 0);
    let _ = apply_session_edit_proto(
        &host,
        &mut state,
        "loc-att",
        set_text_edit("v1"),
        pb::DocumentSessionCommitMode::Immediate,
    );
    assert_eq!(att_count(&mut state)?, 0);

    // StageOnly attachment edit followed by Flush clears blob backoff.
    let _ = apply_session_edit_proto(
        &host,
        &mut state,
        "loc-att",
        pb::document_session_edit::Edit::AddAttachments(pb::AddAttachmentsSessionEdit {
            settle_deferred_initial_update: false,
            attachments: vec![pb::DocumentAttachmentEditInput {
                slot_id: "slot-1".to_owned(),
                name: "a.bin".to_owned(),
                mime_type: Some("application/octet-stream".to_owned()),
                data: b"abcd".to_vec(),
            }],
        }),
        pb::DocumentSessionCommitMode::StageOnly,
    );
    // A no-op settleDeferredInitialUpdate (not in DeferredBirth) must neither
    // clear blob backoff prematurely nor drop the staged-attachment flag.
    let _ = apply_session_action_proto(
        &host,
        &mut state,
        "loc-att",
        pb::DocumentSessionAction::SettleDeferredInitialUpdate,
    );
    assert_eq!(att_count(&mut state)?, 0);
    let _ = apply_session_action_proto(
        &host,
        &mut state,
        "loc-att",
        pb::DocumentSessionAction::Flush,
    );
    assert_eq!(att_count(&mut state)?, 1);

    // Closing a session with a discarded staged attachment edit drops the flag.
    put_blob_in_backoff(&host, &mut state, doc_id)?;
    let _ = apply_session_edit_proto(
        &host,
        &mut state,
        "loc-att",
        pb::document_session_edit::Edit::RemoveAttachments(pb::RemoveAttachmentsSessionEdit {
            slot_ids: vec!["slot-1".to_owned()],
        }),
        pb::DocumentSessionCommitMode::StageOnly,
    );
    let _ = close_session_proto(&host, &mut state, "loc-att", true);
    open_att_session(&host, &mut state, doc_id);
    let _ = apply_session_edit_proto(
        &host,
        &mut state,
        "loc-att",
        set_text_edit("v2"),
        pb::DocumentSessionCommitMode::Immediate,
    );
    assert_eq!(att_count(&mut state)?, 0);
    Ok(())
}
