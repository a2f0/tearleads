#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus, upsert_local_intent,
};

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

#[test]
fn delete_containers_guards_pending_intents_and_cleans_dangling_links() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));
    for id in ["ctr-del", "ctr-keep"] {
        let _ = call_ok(
            &host,
            &mut state,
            "upsertContainer",
            &json!({ "id": id, "organizationId": "org-1" }),
        );
    }
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({ "localId": "doc-relink", "containerId": "ctr-del", "runtimePeerSeed": "s1", "text": "x" }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "setDocumentContainerLinks",
        &json!({ "localId": "doc-relink", "containerIds": ["ctr-del", "ctr-keep"] }),
    );
    {
        let mut storage = HostStoragePort::new(&host);
        upsert_local_intent(
            &mut storage,
            &LocalIntentRecord {
                id: "int-ctr-1".to_owned(),
                lane: LocalIntentLane::ContainerCreate,
                intent_type: "container.create".to_owned(),
                subject_id: "ctr-del".to_owned(),
                local_id: None,
                target_container_id: "root".to_owned(),
                source_container_id: None,
                replace_linked_containers: false,
                remote_container_id: None,
                remote_metadata_document_id: None,
                remote_metadata_access_state_hash: None,
                sync_status: LocalIntentSyncStatus::Pending,
                hold: LocalIntentHold::None,
                failure_code: None,
                last_error: None,
                last_attempted_at: None,
                created_at: "2026-04-01T00:00:00Z".to_owned(),
                updated_at: "2026-04-01T00:00:00Z".to_owned(),
            },
        )
        .unwrap();
    }
    let refused = call_state(
        &host,
        &mut state,
        "deleteContainers",
        &json!({ "ids": ["ctr-del"] }),
    );
    assert_eq!(refused["ok"], false);
    assert_eq!(refused["code"], "pending_local_writes");

    let _ = call_ok(
        &host,
        &mut state,
        "deleteContainers",
        &json!({ "ids": ["ctr-del"], "force": true }),
    );
    assert_eq!(
        call_ok(
            &host,
            &mut state,
            "listDocumentContainerLinks",
            &json!({ "localId": "doc-relink" })
        )["result"]["containerIds"],
        json!(["ctr-keep"])
    );
    assert_eq!(
        call_ok(
            &host,
            &mut state,
            "listDocuments",
            &json!({ "containerId": "ctr-keep" })
        )["result"]["documents"][0]["localId"],
        "doc-relink"
    );
}

#[test]
fn logout_emits_cancelled_workflow_result_and_invalid_limit_rejected() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));
    let bad_limit = call_state(
        &host,
        &mut state,
        "listContacts",
        &json!({ "limit": "bad" }),
    );
    assert_eq!(bad_limit["code"], "invalid_params");
    let zero_limit = call_state(&host, &mut state, "listContacts", &json!({ "limit": 0 }));
    assert_eq!(zero_limit["code"], "invalid_params");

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
    let _ = call_ok(
        &host,
        &mut state,
        "syncFetchPurgeProof",
        &json!({ "documentId": "doc-1" }),
    );
    let logged_out = call_ok(&host, &mut state, "syncLogout", &json!({}));
    assert_eq!(
        logged_out["result"]["lastWorkflowResult"]["kind"],
        "purgeProofFetch"
    );
    assert_eq!(logged_out["result"]["lastWorkflowResult"]["ok"], false);
}
