use serde_json::{Value, json};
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

use crate::WasmEngineState;
use crate::commands::dispatch_engine_command_with_state;
use crate::host_bridge::HostStoragePort;
use crate::test_host::NativeCallbackHost;

fn call_ok(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Result<Value, String> {
    let req = json!({ "method": method, "params": params })
        .to_string()
        .into_bytes();
    let resp: Value =
        serde_json::from_slice(&dispatch_engine_command_with_state(host, state, &req))
            .unwrap_or(Value::Null);
    if resp.get("ok").and_then(Value::as_bool) == Some(true) {
        Ok(resp.get("result").cloned().unwrap_or(Value::Null))
    } else {
        Err(resp
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("command failed")
            .to_owned())
    }
}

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
    let host = NativeCallbackHost::open_memory()?;
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}))?;
    let _ = call_ok(
        &host,
        &mut state,
        "upsertContainer",
        &json!({ "id": "ctr-1", "organizationId": "org-1", "displayName": "Notes" }),
    )?;
    let opened = call_ok(
        &host,
        &mut state,
        "openDocumentSession",
        &json!({
            "localId": "doc-pull-save",
            "runtimePeerSeed": "seed-local",
            "containerId": "ctr-1",
            "createIfMissing": true,
            "initialText": "Local birth",
        }),
    )?;
    let _ = call_ok(
        &host,
        &mut state,
        "closeDocumentSession",
        &json!({ "localId": "doc-pull-save" }),
    )?;
    let initial_uid = opened["queuedUpdateId"]
        .as_str()
        .ok_or("missing initial queuedUpdateId")?
        .to_owned();

    let remote_peer: loro::PeerID = 9_999;
    seed_remote_pull_from_peer(
        &host,
        "doc-pull-save",
        remote_peer,
        "Local birth + remote edit",
    )?;

    let saved = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({
            "localId": "doc-pull-save",
            "runtimePeerSeed": "seed-local",
            "containerId": "ctr-1",
            "text": "Local birth + remote edit + local follow-up"
        }),
    )?;
    let saved_uid = saved["queuedUpdateId"]
        .as_str()
        .ok_or("missing saved queuedUpdateId")?;
    assert_ne!(saved_uid, initial_uid);

    let mut storage = HostStoragePort::new(&host);
    let queued = list_queued_history_updates(&mut storage, "documents", "doc-pull-save")?;
    let saved_row = queued
        .iter()
        .find(|row| {
            matches!(
                &row.state,
                HistoryUpdateState::QueuedLocal { update_id, .. } if update_id == saved_uid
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

#[test]
fn wasm_open_session_preserves_move_and_noop_flush_does_not_mark_persisted()
-> Result<(), Box<dyn std::error::Error>> {
    let host = NativeCallbackHost::open_memory()?;
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}))?;
    for input in [
        json!({ "id": "ctr-a", "organizationId": "org-1", "displayName": "Folder A" }),
        json!({ "id": "ctr-b", "organizationId": "org-1", "displayName": "Folder B", "parentId": "ctr-a" }),
    ] {
        let _ = call_ok(&host, &mut state, "upsertContainer", &input)?;
    }

    let _ = call_ok(
        &host,
        &mut state,
        "openDocumentSession",
        &json!({
            "localId": "doc-move",
            "runtimePeerSeed": "seed-move",
            "containerId": "ctr-a",
            "createIfMissing": true,
            "initialText": "Before move",
        }),
    )?;

    let revs_before = call_ok(&host, &mut state, "listSliceRevisions", &json!({}))?;
    let noop_flush = call_ok(
        &host,
        &mut state,
        "applyDocumentSessionEdit",
        &json!({ "localId": "doc-move", "action": "flush" }),
    )?;
    assert_eq!(noop_flush["persisted"], false);
    let noop_settle = call_ok(
        &host,
        &mut state,
        "applyDocumentSessionEdit",
        &json!({ "localId": "doc-move", "action": "settleDeferredInitialUpdate" }),
    )?;
    assert_eq!(noop_settle["persisted"], false);
    let noop_edit = call_ok(
        &host,
        &mut state,
        "applyDocumentSessionEdit",
        &json!({
            "localId": "doc-move",
            "edit": { "kind": "setText", "text": "Before move" }
        }),
    )?;
    assert_eq!(noop_edit["persisted"], false);
    let revs_after = call_ok(&host, &mut state, "listSliceRevisions", &json!({}))?;
    assert_eq!(revs_before["revisions"][1], revs_after["revisions"][1]);

    let _ = call_ok(
        &host,
        &mut state,
        "relinkDocument",
        &json!({ "localId": "doc-move", "sourceContainerId": "ctr-a", "targetContainerId": "ctr-b" }),
    )?;
    let edited = call_ok(
        &host,
        &mut state,
        "applyDocumentSessionEdit",
        &json!({
            "localId": "doc-move",
            "edit": { "kind": "setText", "text": "Edited after move" }
        }),
    )?;
    assert_eq!(edited["persisted"], true);
    assert_eq!(edited["containerId"], "ctr-b");
    let mut storage = HostStoragePort::new(&host);
    let proj = get_document_projection(&mut storage, "doc-move")?.ok_or("missing projection")?;
    assert_eq!(proj.container_id.as_deref(), Some("ctr-b"));

    // An edit that cannot be saved any more, because the note was moved elsewhere,
    // keeps the note open, and its folder is not deleted around it.
    let _ = call_ok(
        &host,
        &mut state,
        "applyDocumentSessionEdit",
        &json!({
            "localId": "doc-move",
            "commitMode": "stageOnly",
            "edit": { "kind": "setText", "text": "Staged before relink" }
        }),
    )?;
    let _ = call_ok(
        &host,
        &mut state,
        "applyDocumentSessionEdit",
        &json!({ "localId": "doc-move", "action": "markRelinkedElsewhere" }),
    )?;
    let refused = call_ok(
        &host,
        &mut state,
        "deleteContainer",
        &json!({ "containerId": "ctr-b" }),
    );
    assert!(refused.is_err_and(|message| message.contains("is not empty")));
    let session = state.editing_sessions.get("doc-move");
    assert!(session.is_some_and(DocumentSession::unsaved_local_edits));
    Ok(())
}

fn seed_session_for_attachment_backoff(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
) -> Result<(), String> {
    let _ = call_ok(
        host,
        state,
        "installBlobKey",
        &json!({
            "blobKeyBase64": crate::tests::test_blob_key_b64(),
            "blobNamespace": "ns-session-att",
        }),
    )?;
    let _ = call_ok(
        host,
        state,
        "upsertContainer",
        &json!({
            "id": crate::tests_live_sync::CTR_ID,
            "organizationId": crate::tests_live_sync::ORG_ID,
        }),
    )?;
    let _ = call_ok(
        host,
        state,
        "saveDocument",
        &json!({
            "localId": "loc-att",
            "containerId": crate::tests_live_sync::CTR_ID,
            "documentId": crate::tests_live_sync::DOC_ID,
            "runtimePeerSeed": "seed-att",
            "text": "v0",
        }),
    )?;
    let _ = call_ok(
        host,
        state,
        "openDocumentSession",
        &json!({
            "localId": "loc-att",
            "containerId": crate::tests_live_sync::CTR_ID,
            "documentId": crate::tests_live_sync::DOC_ID,
            "runtimePeerSeed": "seed-att",
        }),
    )?;
    Ok(())
}

fn put_blob_in_backoff(
    host: &NativeCallbackHost,
    st: &mut WasmEngineState,
    doc_id: &str,
) -> Result<(), String> {
    let _ = call_ok(
        host,
        st,
        "syncRequestAttachmentSync",
        &json!({ "localId": "loc-att", "documentId": doc_id }),
    )?;
    let mut s = call_ok(host, st, "syncStep", &json!({}))?;
    while let Some(req) = s["pendingHttpRequestId"].as_u64() {
        s = call_ok(
            host,
            st,
            "syncDeliverHttpError",
            &json!({ "requestId": req, "message": "blob fail" }),
        )?;
    }
    Ok(())
}

#[test]
fn staged_attachment_flush_clears_blob_backoff_and_close_discards_flag() -> Result<(), String> {
    let (host, mut state, _actor) = crate::tests_live_sync::setup_authed_engine(true);
    seed_session_for_attachment_backoff(&host, &mut state)?;
    let doc_id = crate::tests_live_sync::DOC_ID;
    let att_count = |st: &mut WasmEngineState| -> Result<usize, String> {
        Ok(
            call_ok(&host, st, "syncStatus", &json!({}))?["pendingAttachmentSyncs"]
                .as_array()
                .map_or(0, Vec::len),
        )
    };

    // Plain-text immediate edit must NOT clear blob backoff.
    put_blob_in_backoff(&host, &mut state, doc_id)?;
    assert_eq!(att_count(&mut state)?, 0);
    let _ = call_ok(
        &host,
        &mut state,
        "applyDocumentSessionEdit",
        &json!({ "localId": "loc-att", "edit": { "kind": "setText", "text": "v1" } }),
    )?;
    assert_eq!(att_count(&mut state)?, 0);

    // StageOnly attachment edit followed by Flush clears blob backoff.
    let _ = call_ok(
        &host,
        &mut state,
        "applyDocumentSessionEdit",
        &json!({
            "localId": "loc-att",
            "commitMode": "stageOnly",
            "edit": {
                "kind": "addAttachments",
                "attachments": [{
                    "slotId": "slot-1",
                    "name": "a.bin",
                    "mimeType": "application/octet-stream",
                    "byteLength": 4,
                    "contentSha256": "a".repeat(64),
                }],
            },
        }),
    )?;
    // A no-op settleDeferredInitialUpdate (not in DeferredBirth) must neither
    // clear blob backoff prematurely nor drop the staged-attachment flag.
    let _ = call_ok(
        &host,
        &mut state,
        "applyDocumentSessionEdit",
        &json!({ "localId": "loc-att", "action": "settleDeferredInitialUpdate" }),
    )?;
    assert_eq!(att_count(&mut state)?, 0);
    let _ = call_ok(
        &host,
        &mut state,
        "applyDocumentSessionEdit",
        &json!({ "localId": "loc-att", "action": "flush" }),
    )?;
    assert_eq!(att_count(&mut state)?, 1);

    // Closing a session with a discarded staged attachment edit drops the flag.
    put_blob_in_backoff(&host, &mut state, doc_id)?;
    let _ = call_ok(
        &host,
        &mut state,
        "applyDocumentSessionEdit",
        &json!({
            "localId": "loc-att",
            "commitMode": "stageOnly",
            "edit": { "kind": "removeAttachments", "slotIds": ["slot-1"] },
        }),
    )?;
    let _ = call_ok(
        &host,
        &mut state,
        "closeDocumentSession",
        &json!({ "localId": "loc-att", "discardUnsaved": true }),
    )?;
    let _ = call_ok(
        &host,
        &mut state,
        "openDocumentSession",
        &json!({
            "localId": "loc-att",
            "containerId": crate::tests_live_sync::CTR_ID,
            "documentId": doc_id,
            "runtimePeerSeed": "seed-att",
        }),
    )?;
    let _ = call_ok(
        &host,
        &mut state,
        "applyDocumentSessionEdit",
        &json!({ "localId": "loc-att", "edit": { "kind": "setText", "text": "v2" } }),
    )?;
    assert_eq!(att_count(&mut state)?, 0);
    Ok(())
}
