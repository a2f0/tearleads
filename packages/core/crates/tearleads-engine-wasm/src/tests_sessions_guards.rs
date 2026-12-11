use serde_json::{Value, json};
use tearleads_client::ports::BulkCryptoPort as _;
use tearleads_client::repos::attachments::list_attachment_blob_projections;
use tearleads_client::repos::documents::{get_document, upsert_document};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, SettledTailOrigin, append_history_updates,
    list_queued_history_updates,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::crdt::document_shape::set_document_text;
use tearleads_engine::crdt::{
    create_document_with_peer_id, decode_base64, encode_base64, encode_version_vector,
    export_updates_since, get_import_blob_metadata, import_updates,
};
use tearleads_engine::editing::list_pending_downloads;
use tearleads_engine::sync::hex_lower;

use crate::WasmEngineState;
use crate::commands::dispatch_engine_command_with_state;
use crate::host_bridge::HostStoragePort;
use crate::test_host::NativeCallbackHost;

fn call_raw(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Value {
    let req = json!({ "method": method, "params": params })
        .to_string()
        .into_bytes();
    let resp = dispatch_engine_command_with_state(host, state, &req);
    serde_json::from_slice(&resp).unwrap_or(Value::Null)
}

fn call_ok(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Result<Value, String> {
    let resp = call_raw(host, state, method, params);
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

#[test]
fn wasm_close_refuses_unsaved_edits_and_delete_containers_preserves_unrelated_sessions()
-> Result<(), Box<dyn std::error::Error>> {
    let host = NativeCallbackHost::open_memory()?;
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}))?;
    for (id, name) in [("ctr-keep", "Keep"), ("ctr-del", "Delete Me")] {
        let _ = call_ok(
            &host,
            &mut state,
            "upsertContainer",
            &json!({ "id": id, "organizationId": "org-1", "displayName": name }),
        )?;
    }

    for (lid, cid, text) in [
        ("doc-keep", "ctr-keep", "Keep base"),
        ("doc-del", "ctr-del", "Del base"),
    ] {
        let _ = call_ok(
            &host,
            &mut state,
            "openDocumentSession",
            &json!({
                "localId": lid,
                "runtimePeerSeed": "seed-g1",
                "containerId": cid,
                "createIfMissing": true,
                "initialText": text,
            }),
        )?;
        let _ = call_ok(
            &host,
            &mut state,
            "applyDocumentSessionEdit",
            &json!({
                "localId": lid,
                "commitMode": "stageOnly",
                "edit": { "kind": "setText", "text": format!("{text} + staged") }
            }),
        )?;
    }

    // 1. Default closeDocumentSession refuses unsaved stageOnly edits.
    let refused_close = call_raw(
        &host,
        &mut state,
        "closeDocumentSession",
        &json!({ "localId": "doc-keep" }),
    );
    assert_eq!(refused_close["ok"], false);
    assert_eq!(refused_close["code"], "unsaved_session_edits");
    assert!(state.editing_sessions.is_open("doc-keep"));

    // 2. deleteContainers(["ctr-del"]) closes (after flushing!) ONLY doc-del;
    // doc-keep remains open with its stageOnly edits completely intact!
    let _ = call_ok(
        &host,
        &mut state,
        "deleteContainers",
        &json!({ "ids": ["ctr-del"] }),
    )?;
    assert!(!state.editing_sessions.is_open("doc-del"));
    assert!(state.editing_sessions.is_open("doc-keep"));
    let read_del = call_ok(
        &host,
        &mut state,
        "readDocument",
        &json!({ "localId": "doc-del" }),
    )?;
    assert_eq!(read_del["text"], "Del base + staged");

    // doc-keep can continue editing and explicitly discard on close with discardUnsaved: true.
    let discarded = call_ok(
        &host,
        &mut state,
        "closeDocumentSession",
        &json!({ "localId": "doc-keep", "discardUnsaved": true }),
    )?;
    assert_eq!(discarded["closed"], true);
    assert_eq!(discarded["discardedUnsavedEdits"], true);
    assert!(!state.editing_sessions.is_open("doc-keep"));
    Ok(())
}

#[test]
fn wasm_session_attachment_storage_key_verifies_blob_and_prevents_pending_download()
-> Result<(), Box<dyn std::error::Error>> {
    let host = NativeCallbackHost::open_memory()?;
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}))?;
    let blob_key_b64 = encode_base64(&[0x42_u8; 32]);
    let _ = call_ok(
        &host,
        &mut state,
        "installBlobKey",
        &json!({ "blobKeyBase64": blob_key_b64, "blobNamespace": "att-test" }),
    )?;
    let _ = call_ok(
        &host,
        &mut state,
        "upsertContainer",
        &json!({ "id": "ctr-att", "organizationId": "org-1", "displayName": "Files" }),
    )?;
    let _ = call_ok(
        &host,
        &mut state,
        "openDocumentSession",
        &json!({
            "localId": "doc-att",
            "documentId": "srv-att-1",
            "runtimePeerSeed": "seed-att",
            "containerId": "ctr-att",
            "documentKind": "file",
            "createIfMissing": true,
        }),
    )?;

    let payload = b"encrypted attachment bytes for verification";
    let sha = hex_lower(&PureRustBulkCrypto.sha256(payload));
    let _ = call_ok(
        &host,
        &mut state,
        "writeBlob",
        &json!({ "storageKey": "blob-k1", "dataBase64": encode_base64(payload) }),
    )?;

    // Mismatched SHA-256 is refused with integrity_error before touching the CRDT doc!
    let bad_sha = call_raw(
        &host,
        &mut state,
        "applyDocumentSessionEdit",
        &json!({
            "localId": "doc-att",
            "edit": {
                "kind": "addAttachments",
                "attachments": [{
                    "slotId": "s1",
                    "name": "doc.bin",
                    "mimeType": "application/octet-stream",
                    "byteLength": payload.len(),
                    "contentSha256": "00".repeat(32),
                    "storageKey": "blob-k1"
                }]
            }
        }),
    );
    assert_eq!(bad_sha["ok"], false);
    assert_eq!(bad_sha["code"], "integrity_error");

    // Valid storageKey verifies blob, writes document_attachment_blob_projection,
    // and keeps list_pending_downloads empty for this locally-added attachment!
    let ok_add = call_ok(
        &host,
        &mut state,
        "applyDocumentSessionEdit",
        &json!({
            "localId": "doc-att",
            "edit": {
                "kind": "addAttachments",
                "attachments": [{
                    "slotId": "s1",
                    "name": "doc.bin",
                    "mimeType": "application/octet-stream",
                    "byteLength": payload.len(),
                    "contentSha256": sha,
                    "storageKey": "blob-k1"
                }]
            }
        }),
    )?;
    assert_eq!(ok_add["attachments"].as_array().map(Vec::len), Some(1));

    let mut storage = HostStoragePort::new(&host);
    let projections = list_attachment_blob_projections(&mut storage, "doc-att")?;
    assert_eq!(projections.len(), 1);
    assert_eq!(
        projections.first().map(|p| p.storage_key.as_str()),
        Some("blob-k1")
    );
    assert_eq!(list_pending_downloads(&mut storage)?, Vec::new());
    Ok(())
}

#[test]
fn wasm_defer_remote_sync_followed_by_save_document_exports_combined_delta()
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
    let _ = call_ok(
        &host,
        &mut state,
        "openDocumentSession",
        &json!({
            "localId": "doc-def",
            "runtimePeerSeed": "seed-def",
            "containerId": "ctr-1",
            "createIfMissing": true,
            "initialText": "Seed",
        }),
    )?;
    // Apply a DeferRemoteSync edit: persists to settled tail, does NOT enqueue a second update.
    let deferred = call_ok(
        &host,
        &mut state,
        "applyDocumentSessionEdit",
        &json!({
            "localId": "doc-def",
            "commitMode": "deferRemoteSync",
            "edit": { "kind": "setText", "text": "Seed + deferred" }
        }),
    )?;
    assert!(deferred["queuedUpdateId"].is_null());

    // Calling saveDocument must export BOTH the deferred edit and the saveDocument edit
    // into its queued update and advance pending_base_version!
    let saved = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({
            "localId": "doc-def",
            "runtimePeerSeed": "seed-def",
            "containerId": "ctr-1",
            "text": "Seed + deferred + saved"
        }),
    )?;
    assert!(saved["queuedUpdateId"].is_string());

    let mut storage = HostStoragePort::new(&host);
    let rec = get_document(&mut storage, "documents", "doc-def")?.ok_or("missing doc")?;
    assert_eq!(
        rec.pending_base_version.as_deref(),
        Some(rec.snapshot_end_version.as_str())
    );
    let queued = list_queued_history_updates(&mut storage, "documents", "doc-def")?;
    assert_eq!(queued.len(), 2);
    // Replaying ONLY the queued updates reproduces the complete final text (deferred op was NOT dropped!).
    let replay = loro::LoroDoc::new();
    for row in &queued {
        let bytes = decode_base64(&row.update_data)?;
        import_updates(&replay, &[bytes.as_slice()])?;
    }
    assert_eq!(
        replay.get_text("text").to_string(),
        "Seed + deferred + saved"
    );
    Ok(())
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

    // Inspect the newly queued update: it must NOT re-export peer 9999's remote ops!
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
