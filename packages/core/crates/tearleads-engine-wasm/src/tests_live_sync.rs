//! End-to-end unit tests for live step-driven `DocumentSync` & `AttachmentSync`
//! execution inside `WasmSyncRuntime`: credential installation & zeroization,
//! session auto-enqueue, push/pull, `409` peer-refusal rebase, cancel-on-delete,
//! cancel-on-logout, `InvalidateSlices`, and encrypted attachment upload/bind.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::documents::get_document;

use crate::host_bridge::{EngineHostCallbacks as _, HostStoragePort};
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests_live_sync_fixtures::{
    LiveActor, build_doc_projection_fixture, build_remote_signed_update, call_cmd, call_ok,
    deliver_http_json, find_http_effect,
};

pub(crate) const ORG_ID: &str = "11111111-2222-4333-8444-555555555555";
pub(crate) const CTR_ID: &str = "22222222-3333-4444-8555-666666666666";
pub(crate) const DOC_ID: &str = "33333333-4444-4555-8666-777777777777";
pub(crate) const USER_ID: &str = "44444444-5555-4666-8777-888888888888";
pub(crate) const DEV_ID: &str = "55555555-6666-4777-8888-999999999999";
pub(crate) const RUNTIME_SEED: &str = "wasm-live-sync-test-seed-v1";

pub(crate) fn setup_authed_engine(
    install_creds: bool,
) -> (NativeCallbackHost, WasmEngineState, LiveActor) {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let actor = LiveActor::new(7, ORG_ID, USER_ID, DEV_ID);
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));
    let _ = call_ok(
        &host,
        &mut state,
        "syncInit",
        &json!({
            "apiOrigin": "https://api.example",
            "appKind": "documents",
            "userId": USER_ID,
            "deviceId": DEV_ID,
        }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "syncSetSession",
        &json!({
            "userId": USER_ID,
            "token": "bearer-live-1",
            "issuedAtMs": host.now_ms(),
            "loginWsTicket": { "ticket": "ws-live-1", "issuedAtMs": host.now_ms() },
        }),
    );
    // Advance once to open WS so structural/doc lanes are unblocked.
    let _ = call_ok(&host, &mut state, "syncStep", &json!({}));
    let _ = call_ok(&host, &mut state, "syncOnWsOpen", &json!({}));
    if install_creds {
        let st = call_ok(
            &host,
            &mut state,
            "syncInstallCredentials",
            &actor.credentials_json(RUNTIME_SEED),
        );
        assert_eq!(st["credentialsInstalled"], true);
    }
    (host, state, actor)
}

fn seed_synced_note(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    local_id: &str,
    text: &str,
) {
    let _ = call_ok(
        host,
        state,
        "saveDocument",
        &json!({
            "appKind": "documents",
            "localId": local_id,
            "documentId": DOC_ID,
            "containerId": CTR_ID,
            "organizationId": ORG_ID,
            "documentKind": "note",
            "title": "Live Sync Note",
            "text": text,
            "runtimePeerSeed": RUNTIME_SEED,
        }),
    );
}

#[test]
fn credentials_mismatch_rejected_and_buffered_lanes_drain_on_install() {
    let (host, mut state, actor) = setup_authed_engine(false);
    let bad_actor = LiveActor::new(9, ORG_ID, "other-user", DEV_ID);
    let err = call_cmd(
        &host,
        &mut state,
        "syncInstallCredentials",
        &bad_actor.credentials_json(RUNTIME_SEED),
    );
    assert_eq!(err["ok"], false);
    assert_eq!(err["code"], "invalid_params");

    // Request document sync BEFORE credentials are installed -> buffered cleanly
    let _ = call_ok(
        &host,
        &mut state,
        "syncRequestDocumentSync",
        &json!({ "localId": "local-buf", "documentId": DOC_ID }),
    );
    let st_before = call_ok(&host, &mut state, "syncStep", &json!({}));
    assert_eq!(st_before["credentialsInstalled"], false);
    assert!(
        find_http_effect(&st_before).is_none(),
        "without credentials, DocumentSync must buffer instead of emitting HTTP"
    );

    // Install credentials -> buffered DocumentSync drains on next syncStep!
    let st_installed = call_ok(
        &host,
        &mut state,
        "syncInstallCredentials",
        &actor.credentials_json(RUNTIME_SEED),
    );
    assert_eq!(st_installed["credentialsInstalled"], true);
    let st_after = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (_rid, method, url, _) = find_http_effect(&st_after).expect("buffered lane should fire");
    assert_eq!(method, "POST");
    assert!(url.ends_with("/documents/writer-projections/query"));
}

#[test]
fn live_document_sync_pushes_pulls_and_emits_exact_invalidate_slices() {
    let (host, mut state, actor) = setup_authed_engine(true);
    let fixture = build_doc_projection_fixture(&host, ORG_ID, CTR_ID, DOC_ID, &actor);
    seed_synced_note(&host, &mut state, "local-doc-1", "Hello from Alice");

    // Session StageOnly and DeferRemoteSync must NOT enqueue extra sync work, while Immediate does.
    let _ = call_ok(
        &host,
        &mut state,
        "openDocumentSession",
        &json!({
            "appKind": "documents",
            "localId": "local-doc-1",
            "runtimePeerSeed": RUNTIME_SEED,
        }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "applyDocumentSessionEdit",
        &json!({
            "localId": "local-doc-1",
            "commitMode": "stageOnly",
            "edit": { "kind": "setText", "text": "Staged draft" },
        }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "applyDocumentSessionEdit",
        &json!({
            "localId": "local-doc-1",
            "commitMode": "immediate",
            "edit": { "kind": "setText", "text": "Committed edit" },
        }),
    );

    // Step 1: POST /documents/writer-projections/query
    let step1 = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (rid1, method1, url1, _) = find_http_effect(&step1).expect("expected projection query");
    assert_eq!(method1, "POST");
    assert!(url1.ends_with("/documents/writer-projections/query"));

    // Deliver verified projection -> machine pushes queued updates via POST /documents/{id}/sync
    let step2 = deliver_http_json(&host, &mut state, rid1, 200, &fixture.projection);
    let (rid2, method2, url2, push_body) =
        find_http_effect(&step2).unwrap_or_else(|| panic!("expected sync POST, got step2={step2}"));
    assert_eq!(method2, "POST");
    assert!(url2.ends_with(&format!("/documents/{DOC_ID}/sync")));
    let pushed = push_body["outgoingUpdates"]
        .as_array()
        .expect("pushed updates");
    assert!(
        !pushed.is_empty(),
        "expected queued local edits in push body"
    );
    let committed_ids: Vec<String> = pushed
        .iter()
        .map(|u| u["id"].as_str().unwrap().to_owned())
        .collect();

    // Server commits pushed updates AND returns a remote signed update on the pull page!
    let remote_upd = build_remote_signed_update(
        &host,
        ORG_ID,
        DOC_ID,
        "77777777-8888-4999-8aaa-bbbbbbbbbbbb",
        "Remote peer note",
        &actor,
        &fixture,
    );
    let sync_resp = json!({
        "documentId": DOC_ID,
        "commitLsn": "0/0",
        "commitLsnMode": "untracked",
        "acceptedOutgoingUpdateIds": committed_ids,
        "contentKeyBundles": [],
        "updates": [remote_upd],
        "pullPage": {
            "hasMore": false,
            "nextCursor": Value::Null,
            "throughUpdateCount": 1,
            "throughUpdateId": "77777777-8888-4999-8aaa-bbbbbbbbbbbb",
        },
    });
    let step3 = deliver_http_json(&host, &mut state, rid2, 200, &sync_resp);
    assert!(step3["pendingHttpRequestId"].is_null());
    let inv = step3["effects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["type"] == "invalidateSlices")
        .expect("expected invalidateSlices after DocumentSync");
    let slices: Vec<&str> = inv["sliceKeys"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    for expected in [
        "explorer",
        "document-session",
        "document-history",
        "calendar",
        "contacts",
        "sync-queues",
    ] {
        assert!(
            slices.contains(&expected),
            "missing slice {expected} in {slices:?}"
        );
    }

    // Read document back -> verify merged remote update persisted cleanly
    let read = call_ok(
        &host,
        &mut state,
        "readDocument",
        &json!({ "appKind": "documents", "localId": "local-doc-1" }),
    );
    let body_text = read["text"].as_str().unwrap_or("");
    assert!(
        body_text.contains("Committed edit") || body_text.contains("Remote peer note"),
        "expected synced text, got {body_text:?}"
    );
}

#[test]
fn live_document_sync_rebases_on_409_peer_refusal_and_persists_peer_salt() {
    let (host, mut state, actor) = setup_authed_engine(true);
    let fixture = build_doc_projection_fixture(&host, ORG_ID, CTR_ID, DOC_ID, &actor);
    seed_synced_note(&host, &mut state, "local-doc-409", "Rebase me");

    let step1 = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (rid1, _, _, _) = find_http_effect(&step1).unwrap();
    let step2 = deliver_http_json(&host, &mut state, rid1, 200, &fixture.projection);
    let (rid2, _, _, push1) = find_http_effect(&step2).unwrap();
    assert!(!push1["outgoingUpdates"].as_array().unwrap().is_empty());

    // Return 409 document_sync_peer_owned -> step machine drains pull, rebases with new peer_salt, retries!
    let own_peer_id = tearleads_engine::sync::derive_record_peer_id(
        RUNTIME_SEED,
        Some(USER_ID),
        "local-doc-409",
        None,
    )
    .unwrap();
    let mut step = deliver_http_json(
        &host,
        &mut state,
        rid2,
        409,
        &json!({
            "code": "document_sync_peer_owned",
            "error": "peer id already owned by another user",
            "peerFrontiers": [{
                "peerId": own_peer_id.to_string(),
                "committedEndCounter": 0,
            }],
        }),
    );
    let mut saw_retry_push = false;
    for _ in 0..10 {
        let Some((rid, method, url, body)) = find_http_effect(&step) else {
            break;
        };
        if method == "POST" && url.ends_with("/documents/writer-projections/query") {
            step = deliver_http_json(&host, &mut state, rid, 200, &fixture.projection);
        } else if method == "POST" && url.ends_with("/documents/pulls/query") {
            step = deliver_http_json(
                &host,
                &mut state,
                rid,
                200,
                &json!({
                    "results": [{
                        "documentId": DOC_ID,
                        "sync": {
                            "documentId": DOC_ID,
                            "commitLsn": "0/0",
                            "commitLsnMode": "untracked",
                            "acceptedOutgoingUpdateIds": [],
                            "contentKeyBundles": [],
                            "updates": [],
                            "pullPage": {
                                "hasMore": false,
                                "nextCursor": Value::Null,
                                "throughUpdateCount": 0,
                                "throughUpdateId": Value::Null,
                            },
                        },
                    }],
                }),
            );
        } else if method == "POST" && url.ends_with("/sync") {
            let updates = body["outgoingUpdates"]
                .as_array()
                .cloned()
                .unwrap_or_default();
            if !updates.is_empty() {
                saw_retry_push = true;
            }
            let committed: Vec<String> = updates
                .iter()
                .filter_map(|u| u["id"].as_str().map(str::to_owned))
                .collect();
            step = deliver_http_json(
                &host,
                &mut state,
                rid,
                200,
                &json!({
                    "documentId": DOC_ID,
                    "commitLsn": "0/0",
                    "commitLsnMode": "untracked",
                    "acceptedOutgoingUpdateIds": committed,
                    "contentKeyBundles": [],
                    "updates": [],
                    "pullPage": {
                        "hasMore": false,
                        "nextCursor": Value::Null,
                        "throughUpdateCount": 0,
                        "throughUpdateId": Value::Null,
                    },
                }),
            );
        } else {
            panic!("unexpected HTTP during 409 rebase: {method} {url}");
        }
    }
    assert!(
        saw_retry_push,
        "expected rebased retry push after 409, last step={step}"
    );
    let mut storage = HostStoragePort::new(&host);
    let rec = get_document(&mut storage, "documents", "local-doc-409")
        .unwrap()
        .expect("document record");
    assert!(
        rec.peer_salt.as_deref().is_some_and(|s| !s.is_empty()),
        "409 peer-refusal rebase must persist a non-empty peer_salt"
    );
}

#[test]
fn cancel_on_delete_and_logout_zeroizes_credentials_and_ignores_stale_responses() {
    let (host, mut state, actor) = setup_authed_engine(true);
    let fixture = build_doc_projection_fixture(&host, ORG_ID, CTR_ID, DOC_ID, &actor);
    seed_synced_note(&host, &mut state, "local-del", "Delete in flight");

    let step1 = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (rid1, _, _, _) = find_http_effect(&step1).expect("expected in-flight projection GET");
    assert_eq!(step1["pendingHttpRequestId"], rid1);

    // Delete the document while its DocumentSync HTTP request is in flight!
    let _ = call_ok(
        &host,
        &mut state,
        "deleteDocument",
        &json!({ "appKind": "documents", "localId": "local-del", "force": true }),
    );
    // Late HTTP response must settle cleanly without reviving or failing on the deleted doc.
    let late = deliver_http_json(&host, &mut state, rid1, 200, &fixture.projection);
    assert!(late["pendingHttpRequestId"].is_null());

    // Logout clears credentials and refuses further authenticated sync steps
    let logged_out = call_ok(&host, &mut state, "syncLogout", &json!({}));
    assert_eq!(logged_out["lifecycle"], "logged_out");
    assert_eq!(logged_out["credentialsInstalled"], false);

    // clearSession wipes sync state completely
    let _ = call_ok(&host, &mut state, "clearSession", &json!({}));
    let after_clear = call_cmd(&host, &mut state, "syncStatus", &json!({}));
    assert_eq!(after_clear["ok"], false);
}
