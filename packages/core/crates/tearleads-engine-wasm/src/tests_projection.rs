#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};

use crate::commands::dispatch_engine_command_with_state;
use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;

fn call_state(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Value {
    let req = serde_json::to_vec(&json!({ "method": method, "params": params })).unwrap();
    let resp = dispatch_engine_command_with_state(host, state, &req);
    serde_json::from_slice(&resp).unwrap()
}

fn call_ok(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Value {
    let val = call_state(host, state, method, params);
    assert_eq!(val["ok"], true, "expected {method} ok, got {val}");
    val
}

fn slice_rev(host: &NativeCallbackHost, state: &mut WasmEngineState, slice: &str) -> u64 {
    let res = call_ok(host, state, "listSliceRevisions", &json!({}));
    res["result"]["revisions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["slice"].as_str() == Some(slice))
        .unwrap()["revision"]
        .as_u64()
        .unwrap()
}

#[test]
fn set_container_primary_document_and_inspect_blame_work_and_bump_expected_slices() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));
    let _ = call_ok(
        &host,
        &mut state,
        "upsertContainer",
        &json!({ "id": "ctr-proj", "organizationId": "org-p1", "displayName": "Docs" }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({
            "localId": "doc-primary",
            "documentId": "srv-doc-primary",
            "containerId": "ctr-proj",
            "runtimePeerSeed": "seed-proj-1",
            "text": "First paragraph"
        }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({
            "localId": "doc-primary",
            "documentId": "srv-doc-primary",
            "containerId": "ctr-proj",
            "runtimePeerSeed": "seed-proj-2",
            "text": "First paragraph updated"
        }),
    );

    let explorer_before = slice_rev(&host, &mut state, "explorer");
    let contacts_before = slice_rev(&host, &mut state, "contacts");
    let updated = call_ok(
        &host,
        &mut state,
        "setContainerPrimaryDocument",
        &json!({
            "containerId": "ctr-proj",
            "documentId": "srv-doc-primary",
            "runtimePeerSeed": "seed-proj-1",
        }),
    );
    assert_eq!(updated["result"]["container"]["id"], "ctr-proj");
    assert_eq!(
        updated["result"]["container"]["primaryDocumentId"],
        "srv-doc-primary"
    );
    assert_eq!(
        slice_rev(&host, &mut state, "explorer"),
        explorer_before + 1
    );
    assert_eq!(slice_rev(&host, &mut state, "contacts"), contacts_before);

    // Clearing primaryDocumentId sets it back to null.
    let cleared = call_ok(
        &host,
        &mut state,
        "setContainerPrimaryDocument",
        &json!({
            "containerId": "ctr-proj",
            "documentId": null,
            "runtimePeerSeed": "seed-proj-1",
        }),
    );
    assert!(cleared["result"]["container"]["primaryDocumentId"].is_null());

    // Focused document blame at default latest stop and explicit stopIndex 0.
    let latest_blame = call_ok(
        &host,
        &mut state,
        "inspectDocumentBlame",
        &json!({ "localId": "doc-primary" }),
    );
    let stop_count = latest_blame["result"]["stopCount"].as_u64().unwrap();
    assert!(stop_count >= 2);
    assert_eq!(
        latest_blame["result"]["stopIndex"].as_i64().unwrap(),
        i64::try_from(stop_count - 1).unwrap()
    );
    assert!(latest_blame["result"]["blame"]["textBlame"]["ranges"].is_array());
    assert!(
        latest_blame["result"]["blame"]["textBlame"]["totalCharacterCount"]
            .as_u64()
            .unwrap()
            > 0
    );

    let first_blame = call_ok(
        &host,
        &mut state,
        "inspectDocumentBlame",
        &json!({ "localId": "doc-primary", "stopIndex": 0 }),
    );
    assert_eq!(first_blame["result"]["stopIndex"].as_i64().unwrap(), 0);

    // Missing document returns not_found.
    let missing = call_state(
        &host,
        &mut state,
        "inspectDocumentBlame",
        &json!({ "localId": "no-such-doc" }),
    );
    assert_eq!(missing["ok"], false);
    assert_eq!(missing["code"], "not_found");
}

fn seed_recovery_and_pending_fixtures(host: &NativeCallbackHost, state: &mut WasmEngineState) {
    {
        let mut storage = HostStoragePort::new(host);
        storage
            .exec(&SqlQuery {
                sql: r#"INSERT INTO "dormant_container_metadata" (container_id, organization_id, retained_at)
                        VALUES (?1, ?2, ?3)"#
                    .to_owned(),
                bindings: vec![
                    SqlValue::Text("ctr-dormant".to_owned()),
                    SqlValue::Text("org-rec".to_owned()),
                    SqlValue::Text("2026-04-01T00:00:00.000Z".to_owned()),
                ],
            })
            .unwrap();
    }
    let _ = call_ok(
        host,
        state,
        "upsertContainer",
        &json!({ "id": "ctr-live", "organizationId": "org-rec", "displayName": "Live Folder" }),
    );
    let _ = call_ok(
        host,
        state,
        "saveDocument",
        &json!({
            "localId": "doc-cont",
            "containerId": "ctr-live",
            "runtimePeerSeed": "seed-dl-1",
            "title": "Syncing Note",
            "text": "partial body"
        }),
    );
    let _ = call_ok(
        host,
        state,
        "saveDocument",
        &json!({
            "localId": "doc-att",
            "containerId": "ctr-live",
            "runtimePeerSeed": "seed-dl-2",
            "title": "Attachment Note",
            "text": "hydrated body"
        }),
    );
    let mut storage = HostStoragePort::new(host);
    for sql in [
        r#"UPDATE "documents"
           SET document_id = 'srv-cont', pull_continuation = '{"cursor":"c1"}', sync_failure_message = 'retry'
           WHERE app_kind = 'documents' AND local_id = 'doc-cont'"#,
        r#"UPDATE "documents"
           SET document_id = 'srv-att', snapshot_end_version = 'vv-1'
           WHERE app_kind = 'documents' AND local_id = 'doc-att'"#,
        r#"UPDATE "document_projection_text"
           SET attachment_names = '{"slot:slot-1":{"name":"brief.pdf"}}'
           WHERE local_id = 'doc-att'"#,
    ] {
        storage
            .exec(&SqlQuery {
                sql: sql.to_owned(),
                bindings: Vec::new(),
            })
            .unwrap();
    }
}

#[test]
fn recovery_folders_and_pending_downloads_surface_in_commands_and_slice_snapshots() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));
    seed_recovery_and_pending_fixtures(&host, &mut state);

    // Verify listPendingDownloads returns both content + attachment items.
    let pending = call_ok(&host, &mut state, "listPendingDownloads", &json!({}));
    let items = pending["result"]["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert!(
        items
            .iter()
            .any(|i| i["kind"] == "content" && i["localId"] == "doc-cont")
    );
    assert!(items.iter().any(|i| i["kind"] == "attachment"
        && i["localId"] == "doc-att"
        && i["fileName"] == "brief.pdf"));

    // Verify Explorer and SyncQueues slices report exact pendingDownloadCount & recoveryFolderCount.
    let explorer = call_ok(
        &host,
        &mut state,
        "getSliceSnapshot",
        &json!({ "slice": "explorer", "params": { "organizationId": "org-rec" } }),
    );
    assert_eq!(explorer["result"]["state"]["pendingDownloadCount"], 2);
    assert_eq!(explorer["result"]["state"]["recoveryFolderCount"], 1);

    let other_org = call_ok(
        &host,
        &mut state,
        "getSliceSnapshot",
        &json!({ "slice": "explorer", "params": { "organizationId": "org-other" } }),
    );
    assert_eq!(other_org["result"]["state"]["pendingDownloadCount"], 0);
    assert_eq!(other_org["result"]["state"]["recoveryFolderCount"], 0);

    let queues = call_ok(
        &host,
        &mut state,
        "getSliceSnapshot",
        &json!({ "slice": "sync-queues" }),
    );
    assert_eq!(queues["result"]["state"]["pendingDownloadCount"], 2);
    assert_eq!(queues["result"]["state"]["recoveryFolderCount"], 1);

    // List recovery folders for org-rec.
    let folders = call_ok(
        &host,
        &mut state,
        "listRecoveryFolders",
        &json!({ "currentOrganizationId": "org-rec" }),
    );
    let folder_arr = folders["result"]["recoveryFolders"].as_array().unwrap();
    assert_eq!(folder_arr.len(), 1);
    assert_eq!(folder_arr[0]["containerId"], "ctr-dormant");
    let revision = folder_arr[0]["revision"].as_str().unwrap().to_owned();

    // Revision mismatch returns discarded: false and does NOT bump slice revisions.
    let explorer_rev = slice_rev(&host, &mut state, "explorer");
    let wrong_discard = call_ok(
        &host,
        &mut state,
        "discardRecoveryFolder",
        &json!({
            "containerId": "ctr-dormant",
            "organizationId": "org-rec",
            "expectedRevision": "wrong-revision",
        }),
    );
    assert_eq!(wrong_discard["result"]["discarded"], false);
    assert_eq!(slice_rev(&host, &mut state, "explorer"), explorer_rev);

    // Matching revision discards the folder, bumps slices, and clears recoveryFolderCount.
    let ok_discard = call_ok(
        &host,
        &mut state,
        "discardRecoveryFolder",
        &json!({
            "containerId": "ctr-dormant",
            "organizationId": "org-rec",
            "expectedRevision": revision,
        }),
    );
    assert_eq!(ok_discard["result"]["discarded"], true);
    assert_eq!(slice_rev(&host, &mut state, "explorer"), explorer_rev + 1);

    let explorer_after = call_ok(
        &host,
        &mut state,
        "getSliceSnapshot",
        &json!({ "slice": "explorer", "params": { "organizationId": "org-rec" } }),
    );
    assert_eq!(explorer_after["result"]["state"]["recoveryFolderCount"], 0);
}
