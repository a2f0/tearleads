#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_core::keying::base64::encode_canonical_base64;

use crate::commands::dispatch_engine_command_with_state;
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

fn setup_authenticated_sync() -> (NativeCallbackHost, WasmEngineState) {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    assert_eq!(
        call_state(&host, &mut state, "migrateSchema", &json!({}))["ok"],
        true
    );
    assert_eq!(
        call_state(
            &host,
            &mut state,
            "syncInit",
            &json!({ "apiOrigin": "https://api.example", "userId": "u-1", "deviceId": "d-1" })
        )["ok"],
        true
    );
    assert_eq!(
        call_state(
            &host,
            &mut state,
            "syncSetSession",
            &json!({
                "userId": "u-1",
                "token": "tok-1",
                "issuedAtMs": 1_775_044_800_000_u64,
                "loginWsTicket": { "ticket": "ws-1", "issuedAtMs": 1_775_044_800_000_u64 }
            })
        )["ok"],
        true
    );
    (host, state)
}

#[test]
fn workflow_busy_stale_request_error_delivery_and_one_shot_result() {
    let (host, mut state) = setup_authenticated_sync();

    let started = call_state(
        &host,
        &mut state,
        "syncFetchPurgeProof",
        &json!({ "documentId": "doc-1" }),
    );
    assert_eq!(started["ok"], true);
    let req_id = started["result"]["pendingHttpRequestId"].as_u64().unwrap();

    // Second concurrent workflow fails with sync_http_busy.
    let busy = call_state(
        &host,
        &mut state,
        "syncListDocumentAttachments",
        &json!({ "documentId": "doc-1" }),
    );
    assert_eq!(busy["ok"], false);
    assert_eq!(busy["code"], "sync_http_busy");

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
    let proof_bytes =
        serde_json::to_vec(&json!({ "documentId": "doc-1", "purged": true })).unwrap();
    let delivered = call_state(
        &host,
        &mut state,
        "syncDeliverHttpResponse",
        &json!({
            "requestId": req_id,
            "status": 200,
            "headers": [{ "name": "content-type", "value": "application/json" }],
            "bodyBase64": encode_canonical_base64(&proof_bytes)
        }),
    );
    assert_eq!(
        delivered["result"]["lastWorkflowResult"]["kind"],
        "purgeProofFetch"
    );
    assert_eq!(delivered["result"]["lastWorkflowResult"]["ok"], true);
    assert!(
        call_state(&host, &mut state, "syncStatus", &json!({}))["result"]["lastWorkflowResult"]
            .is_null()
    );

    // HTTP error delivery completes the workflow with ok=false and clears in-flight state.
    let att_start = call_state(
        &host,
        &mut state,
        "syncListDocumentAttachments",
        &json!({ "documentId": "doc-2" }),
    );
    let att_req = att_start["result"]["pendingHttpRequestId"]
        .as_u64()
        .unwrap();
    let att_err = call_state(
        &host,
        &mut state,
        "syncDeliverHttpError",
        &json!({ "requestId": att_req, "message": "network timeout" }),
    );
    assert_eq!(
        att_err["result"]["lastWorkflowResult"]["kind"],
        "documentAttachmentsList"
    );
    assert_eq!(att_err["result"]["lastWorkflowResult"]["ok"], false);
    assert!(att_err["result"]["pendingHttpRequestId"].is_null());
}

#[test]
fn paused_organization_refuses_step_driven_sync_workflows_and_logout_clears() {
    let (host, mut state) = setup_authenticated_sync();
    assert_eq!(
        call_state(
            &host,
            &mut state,
            "upsertContainer",
            &json!({ "id": "ctr-paused", "organizationId": "org-paused" })
        )["ok"],
        true
    );
    assert_eq!(
        call_state(
            &host,
            &mut state,
            "setOrgSyncPause",
            &json!({ "organizationId": "org-paused", "paused": true })
        )["ok"],
        true
    );

    let ctr_refused = call_state(
        &host,
        &mut state,
        "syncQueryContainerProjections",
        &json!({ "containerIds": ["ctr-paused"] }),
    );
    assert_eq!(ctr_refused["ok"], false);
    assert_eq!(ctr_refused["code"], "org_sync_paused");

    let doc_refused = call_state(
        &host,
        &mut state,
        "syncListDocumentAttachments",
        &json!({ "documentId": "doc-in-paused" }),
    );
    assert_eq!(doc_refused["ok"], false);
    assert_eq!(doc_refused["code"], "org_sync_paused");

    let purge_refused = call_state(
        &host,
        &mut state,
        "syncFetchPurgeProof",
        &json!({ "documentId": "doc-in-paused" }),
    );
    assert_eq!(purge_refused["ok"], false);
    assert_eq!(purge_refused["code"], "org_sync_paused");

    let logged_out = call_state(&host, &mut state, "syncLogout", &json!({}));
    assert!(logged_out["result"]["lastWorkflowResult"].is_null());
}
