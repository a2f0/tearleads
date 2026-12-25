#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::documents::replace_document_container_links;
use tearleads_core::keying::base64::encode_canonical_base64;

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

fn list_sessions(host: &NativeCallbackHost, state: &mut WasmEngineState) -> Value {
    let read = json!({ "operation": "listSessions" });
    call_state(host, state, "remoteAuthWorkflow", &read)
}

fn read_folder(host: &NativeCallbackHost, state: &mut WasmEngineState, id: &str) -> Value {
    let read = json!({ "operation": "readFolderAccess", "containerId": id });
    call_state(host, state, "remoteContainerMutation", &read)
}

/// Answers the read `request_id`: nobody is signed in.
fn answer_sessions(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    request_id: u64,
) -> Value {
    let body = serde_json::to_vec(&json!({ "sessions": [] })).unwrap();
    call_state(
        host,
        state,
        "syncDeliverHttpResponse",
        &json!({
            "requestId": request_id,
            "status": 200,
            "headers": [{ "name": "content-type", "value": "application/json" }],
            "bodyBase64": encode_canonical_base64(&body)
        }),
    )
}

fn setup_authenticated_sync() -> (NativeCallbackHost, WasmEngineState) {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));
    let _ = call_ok(
        &host,
        &mut state,
        "syncInit",
        &json!({ "apiOrigin": "https://api.example", "userId": "u-1", "deviceId": "d-1" }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "syncSetSession",
        &json!({
            "userId": "u-1",
            "token": "tok-1",
            "issuedAtMs": 1_775_044_800_000_u64,
            "loginWsTicket": { "ticket": "ws-1", "issuedAtMs": 1_775_044_800_000_u64 }
        }),
    );
    (host, state)
}

fn setup_paused_and_active_orgs() -> (NativeCallbackHost, WasmEngineState) {
    let (host, mut state) = setup_authenticated_sync();
    for (id, org) in [("ctr-paused", "org-paused"), ("ctr-active", "org-active")] {
        let _ = call_ok(
            &host,
            &mut state,
            "upsertContainer",
            &json!({ "id": id, "organizationId": org }),
        );
    }
    let _ = call_ok(
        &host,
        &mut state,
        "setOrgSyncPause",
        &json!({ "organizationId": "org-paused", "paused": true }),
    );
    (host, state)
}

#[test]
fn concurrent_reads_stale_request_error_delivery_and_one_shot_result() {
    let (host, mut state) = setup_authenticated_sync();

    let started = list_sessions(&host, &mut state);
    assert_eq!(started["ok"], true);
    let req_id = started["result"]["pendingHttpRequestId"].as_u64().unwrap();

    // A second read starts beside it and settles on its own.
    let beside = list_sessions(&host, &mut state);
    let beside_req = req_id + 1;
    assert_eq!(
        beside["result"]["activeForegroundWorkflowIds"],
        json!([req_id, beside_req])
    );
    let beside_err = call_state(
        &host,
        &mut state,
        "syncDeliverHttpError",
        &json!({ "requestId": beside_req, "message": "network timeout" }),
    );
    assert_eq!(
        beside_err["result"]["lastWorkflowResult"]["requestId"],
        beside_req
    );

    // Stale/mismatched requestId is ignored without completing the in-flight op.
    let mismatched = call_state(
        &host,
        &mut state,
        "syncDeliverHttpError",
        &json!({ "requestId": req_id + 999, "message": "wrong-id" }),
    );
    assert_eq!(mismatched["result"]["pendingHttpRequestId"], req_id);
    assert!(mismatched["result"]["lastWorkflowResult"].is_null());

    // Valid HTTP delivery returns one-shot workflow result, then clears immediately.
    let delivered = answer_sessions(&host, &mut state, req_id);
    assert_eq!(
        delivered["result"]["lastWorkflowResult"]["kind"],
        "remoteAuthWorkflow"
    );
    assert_eq!(delivered["result"]["lastWorkflowResult"]["ok"], true);
    assert!(
        call_state(&host, &mut state, "syncStatus", &json!({}))["result"]["lastWorkflowResult"]
            .is_null()
    );

    // HTTP error delivery completes the workflow with ok=false and clears in-flight state.
    let failing = list_sessions(&host, &mut state);
    let failing_req = failing["result"]["pendingHttpRequestId"].as_u64().unwrap();
    let failed = call_state(
        &host,
        &mut state,
        "syncDeliverHttpError",
        &json!({ "requestId": failing_req, "message": "network timeout" }),
    );
    assert_eq!(
        failed["result"]["lastWorkflowResult"]["kind"],
        "remoteAuthWorkflow"
    );
    assert_eq!(failed["result"]["lastWorkflowResult"]["ok"], false);
    assert!(failed["result"]["pendingHttpRequestId"].is_null());
}

#[test]
fn paused_organization_refuses_step_driven_sync_workflows_and_logout_clears() {
    let (host, mut state) = setup_paused_and_active_orgs();
    let ctr_refused = read_folder(&host, &mut state, "ctr-paused");
    assert_eq!(ctr_refused["ok"], false);
    assert_eq!(ctr_refused["code"], "org_sync_paused");

    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({
            "localId": "doc-paused-resolved",
            "containerId": "ctr-paused",
            "runtimePeerSeed": "seed-p",
            "text": "in paused org"
        }),
    );
    // Neither this document is synced, nor one whose organization is not known.
    for document_id in ["doc-paused-resolved", "doc-unresolved"] {
        let _ = call_ok(
            &host,
            &mut state,
            "syncRequestDocumentSync",
            &json!({ "localId": document_id, "documentId": document_id }),
        );
    }
    let stepped = call_ok(&host, &mut state, "syncStep", &json!({}));
    assert_eq!(stepped["result"]["pendingDocumentSyncs"], json!([]));

    let logged_out = call_state(&host, &mut state, "syncLogout", &json!({}));
    assert!(logged_out["result"]["lastWorkflowResult"].is_null());
}

#[test]
fn pause_gate_blocks_mixed_keys_and_allows_unpaused_org_docs() {
    let (host, mut state) = setup_paused_and_active_orgs();
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({
            "localId": "doc-active-only",
            "containerId": "ctr-active",
            "runtimePeerSeed": "seed-p",
            "text": "in active org"
        }),
    );
    // Only the keys to check it with are missing here.
    let active_allowed = read_folder(&host, &mut state, "ctr-active");
    assert_eq!(active_allowed["code"], "sync_error", "{active_allowed}");
    // One whose organization is not known may be of the paused one.
    for refused in ["ctr-paused", "ctr-unknown"] {
        let refused = read_folder(&host, &mut state, refused);
        assert_eq!(refused["code"], "org_sync_paused", "{refused}");
    }

    // Mixed-key adversarial case: local_id -> active org, server document_id -> paused org.
    // Must stay blocked (never fail open via &&).
    {
        let mut storage = HostStoragePort::new(&host);
        replace_document_container_links(
            &mut storage,
            "loc-mixed",
            &["ctr-active"],
            "2026-04-01T00:00:00Z",
        )
        .unwrap();
        replace_document_container_links(
            &mut storage,
            "srv-mixed",
            &["ctr-paused"],
            "2026-04-01T00:00:00Z",
        )
        .unwrap();
    }
    let active = json!({ "localId": "doc-active-only", "documentId": "doc-active-only" });
    let mixed = json!({ "localId": "loc-mixed", "documentId": "srv-mixed" });
    for request in [&active, &mixed] {
        let _ = call_ok(&host, &mut state, "syncRequestDocumentSync", request);
    }
    let stepped = call_ok(&host, &mut state, "syncStep", &json!({}));
    assert_eq!(stepped["result"]["pendingDocumentSyncs"], json!([active]));
}

#[test]
fn delete_document_prevalidates_blob_store_and_prunes_pending_syncs() {
    let (host, mut state) = setup_authenticated_sync();
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({ "localId": "doc-keep", "containerId": "ctr-1", "runtimePeerSeed": "s1", "text": "keep" }),
    );
    // No blob key installed -> purgeBlobs fails BEFORE deleting SQLite row.
    let failed = call_state(
        &host,
        &mut state,
        "deleteDocument",
        &json!({ "localId": "doc-keep", "force": true, "purgeBlobs": true }),
    );
    assert_eq!(failed["ok"], false);
    let _ = call_ok(
        &host,
        &mut state,
        "readDocument",
        &json!({ "localId": "doc-keep" }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "syncRequestDocumentSync",
        &json!({ "localId": "doc-keep", "documentId": "srv-keep" }),
    );
    let stepped = call_ok(&host, &mut state, "syncStep", &json!({}));
    assert_eq!(
        stepped["result"]["pendingDocumentSyncs"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let deleted = call_ok(
        &host,
        &mut state,
        "deleteDocument",
        &json!({ "localId": "doc-keep", "force": true }),
    );
    assert_eq!(deleted["result"]["deleted"], true);
    assert_eq!(
        call_state(&host, &mut state, "syncStatus", &json!({}))["result"]["pendingDocumentSyncs"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
}
