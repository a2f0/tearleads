use serde_json::{Value, json};
use tearleads_client::ports::BulkCryptoPort as _;
use tearleads_client::repos::attachments::list_attachment_blob_projections;
use tearleads_client::repos::documents::get_document;
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::crdt::{decode_base64, encode_base64, import_updates};
use tearleads_engine::editing::{DocumentSession, list_pending_downloads};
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
fn wasm_unsaved_edits_refuse_a_close_and_outlive_the_deletion_of_another_folder()
-> Result<(), Box<dyn std::error::Error>> {
    let host = NativeCallbackHost::open_memory()?;
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}))?;
    for input in [
        json!({ "id": "ctr-keep", "organizationId": "org-1", "displayName": "Keep" }),
        json!({ "id": "ctr-del", "organizationId": "org-1", "displayName": "Delete Me", "parentId": "ctr-keep" }),
    ] {
        let _ = call_ok(&host, &mut state, "upsertContainer", &input)?;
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

    let has_unsaved = |state: &WasmEngineState, local_id: &str| {
        let session = state.editing_sessions.get(local_id);
        session.is_some_and(DocumentSession::unsaved_local_edits)
    };

    // 2. A folder with a note in it is not deleted, and both notes keep their edits.
    let input = json!({ "containerId": "ctr-del" });
    let refused = call_raw(&host, &mut state, "deleteContainer", &input);
    assert_eq!(refused["ok"], false);
    let message = refused["message"].as_str().unwrap_or_default();
    assert!(message.contains("is not empty"), "{message}");
    assert!(has_unsaved(&state, "doc-del") && has_unsaved(&state, "doc-keep"));

    // 3. Purged with what is in it, only the note inside goes; the other keeps its edits.
    let _ = call_ok(&host, &mut state, "purgeContainer", &input)?;
    assert!(!state.editing_sessions.is_open("doc-del"));
    let gone = call_raw(
        &host,
        &mut state,
        "readDocument",
        &json!({ "localId": "doc-del" }),
    );
    assert_eq!(gone["code"], "not_found");
    assert!(has_unsaved(&state, "doc-keep"));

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
