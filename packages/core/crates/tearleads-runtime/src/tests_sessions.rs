use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, StoragePort as _};
use tearleads_client::repos::document_attribution::{
    AttributionAuthorityKind, IncomingAttributionSpan, IncomingAttributionUpdate,
    TransparencyProofCoords, replace_document_verified_attribution,
};
use tearleads_engine::editing::DOCUMENTS_APP_KIND;

use crate::WasmEngineState;
use crate::host_bridge::HostStoragePort;
use crate::test_host::{
    NativeCallbackHost, call_state_raw as call_cmd_raw_with_state,
    call_state_result as call_cmd_with_state,
};

#[test]
fn wasm_session_lifecycle_edits_history_blame_and_eviction()
-> Result<(), Box<dyn std::error::Error>> {
    let host = NativeCallbackHost::open_memory()?;
    let mut state = WasmEngineState::new();
    let _ = call_cmd_with_state(&host, &mut state, "migrateSchema", &json!({}))?;
    let _ = call_cmd_with_state(
        &host,
        &mut state,
        "upsertContainer",
        &json!({
            "id": "c-main",
            "organizationId": "org-1",
            "displayName": "Main",
            "effectiveAccessLevel": "admin",
        }),
    )?;

    // Create deferred session, apply pre-attach edit, then settle on attachment.
    let opened = call_cmd_with_state(
        &host,
        &mut state,
        "openDocumentSession",
        &json!({
            "localId": "doc-s1",
            "runtimePeerSeed": "seed-device-1",
            "userId": "user-alice",
            "containerId": "c-main",
            "organizationId": "org-1",
            "documentKind": "todo_list",
            "createIfMissing": true,
            "deferInitialUpdate": true,
            "initialText": "Launch checklist",
            "initialSeedTag": "seed-1",
        }),
    )?;
    assert_eq!(opened["documentKind"], "todo_list");
    assert_eq!(opened["deferInitialUpdate"], true);
    assert!(opened["queuedUpdateId"].is_null());

    // Stage two edits in memory without persisting.
    let staged = call_cmd_with_state(
        &host,
        &mut state,
        "applyDocumentSessionEdit",
        &json!({
            "localId": "doc-s1",
            "commitMode": "stageOnly",
            "edit": {
                "kind": "batch",
                "edits": [
                    { "kind": "spliceText", "pos": 16, "deleteLen": 0, "insert": " v2" },
                    {
                        "kind": "upsertRow",
                        "rowId": "r1",
                        "fields": { "title": "Ship Wave 3" }
                    },
                    {
                        "kind": "upsertRow",
                        "rowId": "r2",
                        "fields": { "title": "Verify WASM budget" }
                    }
                ]
            }
        }),
    )?;
    assert_eq!(staged["text"], "Launch checklist v2");
    assert_eq!(staged["unsavedLocalEdits"], true);
    assert_eq!(staged["rows"][0]["id"], "r1");
    assert_eq!(staged["rows"][1]["id"], "r2");

    // Settle deferred hold with attachment add.
    let settled = call_cmd_with_state(
        &host,
        &mut state,
        "applyDocumentSessionEdit",
        &json!({
            "localId": "doc-s1",
            "edit": {
                "kind": "addAttachments",
                "settleDeferredInitialUpdate": true,
                "attachments": [{
                    "slotId": "slot-1",
                    "name": "plan.pdf",
                    "mimeType": "application/pdf",
                    "byteLength": 512,
                    "contentSha256": "aa".repeat(32)
                }]
            }
        }),
    )?;
    assert_eq!(settled["deferInitialUpdate"], false);
    assert_eq!(settled["unsavedLocalEdits"], false);
    assert!(settled["queuedUpdateId"].is_string());
    verify_history_blame_and_relink(&host, &mut state)
}

fn seed_session_alice_attribution(
    host: &NativeCallbackHost,
    local_id: &str,
    peer_id: String,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut storage = HostStoragePort::new(host);
    replace_document_verified_attribution(
        &mut storage,
        DOCUMENTS_APP_KIND,
        local_id,
        &[IncomingAttributionUpdate {
            update_id: "upd-s1".to_owned(),
            writer_user_id: "user-alice".to_owned(),
            writer_device_id: "dev-alice".to_owned(),
            writer_key_fingerprint: "fp-alice".to_owned(),
            authority_kind: AttributionAuthorityKind::Direct,
            signed_at: "2026-04-10T10:00:00Z".to_owned(),
            server_created_at: "2026-04-10T10:00:01Z".to_owned(),
            transparency: TransparencyProofCoords::default(),
            spans: vec![IncomingAttributionSpan {
                peer_id,
                start_counter: 0,
                end_counter: 1000,
            }],
        }],
    )?;
    Ok(())
}

fn verify_history_blame_and_relink(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
) -> Result<(), Box<dyn std::error::Error>> {
    // Inspect history timeline, view, diff, founding update, and blame!
    let first_inspect = call_cmd_with_state(
        host,
        state,
        "inspectDocumentHistory",
        &json!({
            "localId": "doc-s1",
            "includeFoundingUpdate": true,
        }),
    )?;
    let stop_count = first_inspect["stopCount"].as_u64().unwrap_or(0);
    assert!(stop_count >= 1);
    assert_eq!(first_inspect["foundingUpdate"]["seedTag"], "seed-1");
    let peer_id = first_inspect["stops"][0]["peerId"]
        .as_str()
        .ok_or("missing peerId")?
        .to_owned();
    let last_stop_idx = i64::try_from(stop_count.saturating_sub(1)).unwrap_or(0);

    seed_session_alice_attribution(host, "doc-s1", peer_id)?;

    let full_inspect = call_cmd_with_state(
        host,
        state,
        "inspectDocumentHistory",
        &json!({
            "localId": "doc-s1",
            "stopIndex": last_stop_idx,
            "includeDiff": true,
            "includeBlame": true,
        }),
    )?;
    assert_eq!(full_inspect["view"]["text"], "Launch checklist v2");
    assert_eq!(
        full_inspect["blame"]["textBlame"]["writers"][0]["writerUserId"],
        "user-alice"
    );
    assert_eq!(
        full_inspect["headVersion"].as_array().map(Vec::len),
        Some(1)
    );

    // Inspect an empty detached snapshot without touching storage.
    let detached_empty = call_cmd_with_state(
        host,
        state,
        "inspectDocumentHistory",
        &json!({
            "localId": "detached-doc",
            "snapshotBase64": "",
        }),
    )?;
    assert_eq!(detached_empty["stopCount"], 0);
    assert_eq!(
        detached_empty["headVersion"].as_array().map(Vec::len),
        Some(0)
    );

    // Mark relinked elsewhere -> subsequent edits rejected with relinked_elsewhere.
    let relinked = call_cmd_with_state(
        host,
        state,
        "applyDocumentSessionEdit",
        &json!({ "localId": "doc-s1", "action": "markRelinkedElsewhere" }),
    )?;
    assert_eq!(relinked["writeAccess"], "relinked_elsewhere");
    assert_eq!(relinked["canWrite"], false);
    let blocked = call_cmd_raw_with_state(
        host,
        state,
        "applyDocumentSessionEdit",
        &json!({
            "localId": "doc-s1",
            "edit": { "kind": "setText", "text": "denied" }
        }),
    );
    assert_eq!(blocked["ok"], false);
    assert_eq!(blocked["code"], "relinked_elsewhere");

    // Closing session returns closed: true, then false on repeat.
    let c1 = call_cmd_with_state(
        host,
        state,
        "closeDocumentSession",
        &json!({ "localId": "doc-s1" }),
    )?;
    assert_eq!(c1["closed"], true);
    let c2 = call_cmd_with_state(
        host,
        state,
        "closeDocumentSession",
        &json!({ "localId": "doc-s1" }),
    )?;
    assert_eq!(c2["closed"], false);
    Ok(())
}

#[test]
fn wasm_backfill_batch_and_clear_session_eviction() -> Result<(), Box<dyn std::error::Error>> {
    let host = NativeCallbackHost::open_memory()?;
    let mut state = WasmEngineState::new();
    let _ = call_cmd_with_state(&host, &mut state, "migrateSchema", &json!({}))?;
    let _ = call_cmd_with_state(
        &host,
        &mut state,
        "upsertContainer",
        &json!({
            "id": "c-bf",
            "organizationId": "org-1",
            "displayName": "Backfill Folder",
            "effectiveAccessLevel": "admin",
        }),
    )?;
    let _ = call_cmd_with_state(
        &host,
        &mut state,
        "openDocumentSession",
        &json!({
            "localId": "doc-bf",
            "runtimePeerSeed": "seed-bf",
            "containerId": "c-bf",
            "documentKind": "note",
            "createIfMissing": true,
            "initialText": "SearchableBackfillPhrase",
        }),
    )?;

    // Drop search rows directly to simulate stale/missing index state.
    {
        let mut storage = HostStoragePort::new(&host);
        let _ = storage.exec(&SqlQuery {
            sql: r#"DELETE FROM "document_search_content""#.to_owned(),
            bindings: Vec::new(),
        })?;
        let _ = storage.exec(&SqlQuery {
            sql: r#"DELETE FROM "container_search_content""#.to_owned(),
            bindings: Vec::new(),
        })?;
    }

    // Read-only probe reports remaining work without mutating.
    let probe = call_cmd_with_state(
        &host,
        &mut state,
        "runIndexBackfillBatch",
        &json!({ "readOnly": true }),
    )?;
    assert_eq!(probe["processedDocuments"], 0);
    assert_eq!(probe["remainingDocuments"], 1);
    assert_eq!(probe["remainingContainers"], 1);
    assert_eq!(probe["done"], false);

    // Execute bounded batch and confirm slices bumped + search works.
    let batch = call_cmd_with_state(
        &host,
        &mut state,
        "runIndexBackfillBatch",
        &json!({ "batchLimit": 10 }),
    )?;
    assert_eq!(batch["processedDocuments"], 1);
    assert_eq!(batch["processedContainers"], 1);
    assert_eq!(batch["done"], true);

    let hits = call_cmd_with_state(
        &host,
        &mut state,
        "searchDocuments",
        &json!({ "query": "SearchableBackfillPhrase" }),
    )?;
    assert_eq!(hits["localIds"], json!(["doc-bf"]));

    // clearSession drops all open in-memory editing sessions.
    let _ = call_cmd_with_state(&host, &mut state, "clearSession", &json!({}))?;
    let closed_after_clear = call_cmd_with_state(
        &host,
        &mut state,
        "closeDocumentSession",
        &json!({ "localId": "doc-bf" }),
    )?;
    assert_eq!(closed_after_clear["closed"], false);
    Ok(())
}

fn rev_for(revs: &Value, slice: &str) -> u64 {
    revs["revisions"]
        .as_array()
        .and_then(|arr| {
            arr.iter()
                .find(|entry| entry["slice"].as_str() == Some(slice))
        })
        .and_then(|entry| entry["revision"].as_u64())
        .unwrap_or(0)
}

#[test]
fn wasm_session_dirty_slices_app_kind_guard_and_unsaved_save_refusal()
-> Result<(), Box<dyn std::error::Error>> {
    let host = NativeCallbackHost::open_memory()?;
    let mut state = WasmEngineState::new();
    let _ = call_cmd_with_state(&host, &mut state, "migrateSchema", &json!({}))?;

    // Non-'documents' appKind is rejected on openDocumentSession.
    let bad_kind = call_cmd_raw_with_state(
        &host,
        &mut state,
        "openDocumentSession",
        &json!({
            "localId": "c-meta",
            "appKind": "container-metadata",
            "runtimePeerSeed": "seed-s",
            "createIfMissing": true,
        }),
    );
    assert_eq!(bad_kind["ok"], false);
    assert_eq!(bad_kind["code"], "invalid_params");

    // Creating a deferred session DOES dirty Explorer and DocumentSession.
    let r0 = call_cmd_with_state(&host, &mut state, "listSliceRevisions", &json!({}))?;
    let _ = call_cmd_with_state(
        &host,
        &mut state,
        "openDocumentSession",
        &json!({
            "localId": "doc-sl",
            "runtimePeerSeed": "seed-s",
            "createIfMissing": true,
            "deferInitialUpdate": true,
            "initialText": "Slice check",
        }),
    )?;
    let r1 = call_cmd_with_state(&host, &mut state, "listSliceRevisions", &json!({}))?;
    assert!(rev_for(&r1, "explorer") > rev_for(&r0, "explorer"));
    assert!(rev_for(&r1, "document-session") > rev_for(&r0, "document-session"));

    // Re-opening an already-existing session dirties NO slices.
    let _ = call_cmd_with_state(
        &host,
        &mut state,
        "openDocumentSession",
        &json!({ "localId": "doc-sl", "runtimePeerSeed": "seed-s" }),
    )?;
    let r2 = call_cmd_with_state(&host, &mut state, "listSliceRevisions", &json!({}))?;
    assert_eq!(rev_for(&r2, "explorer"), rev_for(&r1, "explorer"));

    // stageOnly dirties ONLY document-session, and blocks saveDocument until flushed.
    let _ = call_cmd_with_state(
        &host,
        &mut state,
        "applyDocumentSessionEdit",
        &json!({
            "localId": "doc-sl",
            "commitMode": "stageOnly",
            "edit": { "kind": "setText", "text": "Staged text" }
        }),
    )?;
    let r3 = call_cmd_with_state(&host, &mut state, "listSliceRevisions", &json!({}))?;
    assert!(rev_for(&r3, "document-session") > rev_for(&r2, "document-session"));
    assert_eq!(rev_for(&r3, "explorer"), rev_for(&r2, "explorer"));

    let refused_save = call_cmd_raw_with_state(
        &host,
        &mut state,
        "saveDocument",
        &json!({
            "localId": "doc-sl",
            "runtimePeerSeed": "seed-s",
            "text": "Clobber attempt",
        }),
    );
    assert_eq!(refused_save["ok"], false);
    assert_eq!(refused_save["code"], "unsaved_session_edits");

    // markRelinkedElsewhere dirties ONLY document-session (never explorer/sync-queues).
    let _ = call_cmd_with_state(
        &host,
        &mut state,
        "applyDocumentSessionEdit",
        &json!({ "localId": "doc-sl", "action": "markRelinkedElsewhere" }),
    )?;
    let r4 = call_cmd_with_state(&host, &mut state, "listSliceRevisions", &json!({}))?;
    assert!(rev_for(&r4, "document-session") > rev_for(&r3, "document-session"));
    assert_eq!(rev_for(&r4, "explorer"), rev_for(&r3, "explorer"));
    assert_eq!(rev_for(&r4, "sync-queues"), rev_for(&r3, "sync-queues"));

    // readOnly backfill probe dirties NO slices.
    let _ = call_cmd_with_state(
        &host,
        &mut state,
        "runIndexBackfillBatch",
        &json!({ "readOnly": true }),
    )?;
    let r5 = call_cmd_with_state(&host, &mut state, "listSliceRevisions", &json!({}))?;
    assert_eq!(rev_for(&r5, "explorer"), rev_for(&r4, "explorer"));
    Ok(())
}
