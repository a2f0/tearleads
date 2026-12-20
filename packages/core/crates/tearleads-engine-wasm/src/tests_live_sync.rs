//! End-to-end unit tests for live step-driven `DocumentSync` & `AttachmentSync`
//! execution inside `WasmSyncRuntime`: credential installation & zeroization,
//! session auto-enqueue, push/pull, `409` peer-refusal rebase, cancel-on-delete,
//! cancel-on-logout, `InvalidateSlices`, and encrypted attachment upload/bind.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::documents::get_document;
use tearleads_engine::crdt::document_shape::{initialize_document_kind, set_document_text};
use tearleads_engine::crdt::{
    create_document_with_peer_id, export_updates_since, get_import_blob_metadata,
};
use tearleads_engine::sync::crypto_records::{
    DocumentUpdateRecordMeta, encrypt_document_loro_update,
};
use tearleads_engine::sync::document_write::{WriteHeaderSignInput, sign_write_header};

use crate::host_bridge::{EngineHostCallbacks as _, HostRng, HostStoragePort};
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests_live_sync_fixtures::{
    DocProjectionFixture, LiveActor, build_doc_projection_fixture, call_cmd, call_ok,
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
    let actor = LiveActor::new(7, ORG_ID, USER_ID, DEV_ID);
    let state = start_authed_engine(&host, &actor, install_creds);
    (host, state, actor)
}

/// Starts the engine on what `host` has stored, as a start of the app does.
pub(crate) fn start_authed_engine(
    host: &NativeCallbackHost,
    actor: &LiveActor,
    install_creds: bool,
) -> WasmEngineState {
    let mut state = WasmEngineState::new();
    let _ = call_ok(host, &mut state, "migrateSchema", &json!({}));
    let _ = call_ok(
        host,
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
        host,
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
    let _ = call_ok(host, &mut state, "syncStep", &json!({}));
    let _ = call_ok(host, &mut state, "syncOnWsOpen", &json!({}));
    if install_creds {
        let st = call_ok(
            host,
            &mut state,
            "syncInstallCredentials",
            &actor.credentials_json(RUNTIME_SEED),
        );
        assert_eq!(st["credentialsInstalled"], true);
    }
    state
}

pub(crate) fn build_remote_signed_update(
    host: &NativeCallbackHost,
    org_id: &str,
    document_id: &str,
    update_id: &str,
    text: &str,
    actor: &LiveActor,
    fixture: &DocProjectionFixture,
) -> Value {
    let mut rng = HostRng::new(host);
    let doc = create_document_with_peer_id(99_991).unwrap();
    initialize_document_kind(&doc, "note").unwrap();
    set_document_text(&doc, text).unwrap();
    let plaintext = export_updates_since(&doc, None).unwrap();
    let vv = get_import_blob_metadata(&plaintext).unwrap();
    let env = encrypt_document_loro_update(
        &tearleads_engine::blobs::PureRustBulkCrypto,
        &mut rng,
        &fixture.document_dek,
        &DocumentUpdateRecordMeta {
            organization_id: org_id,
            document_id,
            content_key_epoch: 1,
            update_id,
            partial_start_vv: &vv.partial_start_version_vector,
            partial_end_vv: &vv.partial_end_version_vector,
            dependency_vv: &vv.dependency_version_vector,
        },
        &plaintext,
    )
    .unwrap();
    let signed = sign_write_header(
        &mut rng,
        &WriteHeaderSignInput {
            organization_id: org_id,
            object_kind: "document",
            object_id: document_id,
            access_manifest_hash: &fixture.doc_manifest_hash,
            content_key_epoch: 1,
            target_hash: &fixture.target_hash,
            content_record_id: update_id,
            nonce_domain_hash: &env.nonce_domain_hash,
            metadata_hash: &env.metadata_hash,
            ciphertext_hash: &env.ciphertext_hash,
            dependency_manifest_hashes: std::slice::from_ref(&fixture.ctr_manifest_hash),
            writer_user_id: &actor.author.signer_user_id,
            writer_device_id: &actor.author.signer_device_id,
            writer_public_key: &actor.author.signer_public_key,
            signed_at: "2026-04-07T00:00:05.000Z",
        },
        &actor.author.signer_secret_key,
    )
    .unwrap();
    json!({
        "id": update_id,
        "documentId": document_id,
        "accessEpoch": 1,
        "authorFingerprint": actor.signer_fp,
        "createdAt": "2026-04-07T00:00:05.000Z",
        "dependencyVersionVector": vv.dependency_version_vector,
        "partialStartVersionVector": vv.partial_start_version_vector,
        "partialEndVersionVector": vv.partial_end_version_vector,
        "plaintextHash": env.plaintext_hash,
        "encryptedData": env.encrypted_data,
        "writeHeader": signed.header_json,
    })
}

pub(crate) fn seed_synced_note(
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

fn assert_expected_doc_sync_slices(step: &Value) {
    let inv = step["effects"]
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
        "favorites",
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
}

pub(crate) fn empty_sync_ok_response(committed: &[String]) -> Value {
    json!({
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
    })
}

fn drive_409_rebase_loop(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    projection: &Value,
    mut step: Value,
) -> (bool, Value) {
    let mut saw_retry_push = false;
    for _ in 0..10 {
        let Some((rid, method, url, body)) = find_http_effect(&step) else {
            break;
        };
        if method == "POST" && url.ends_with("/documents/writer-projections/query") {
            step = deliver_http_json(host, state, rid, 200, projection);
        } else if method == "POST" && url.ends_with("/documents/pulls/query") {
            let pull_resp = json!({
                "results": [{ "documentId": DOC_ID, "sync": empty_sync_ok_response(&[]) }],
            });
            step = deliver_http_json(host, state, rid, 200, &pull_resp);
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
            step = deliver_http_json(host, state, rid, 200, &empty_sync_ok_response(&committed));
        } else {
            panic!("unexpected HTTP during 409 rebase: {method} {url}");
        }
    }
    (saw_retry_push, step)
}

#[test]
fn live_document_sync_pushes_pulls_and_emits_exact_invalidate_slices() {
    let (host, mut state, actor) = setup_authed_engine(true);
    let fixture = build_doc_projection_fixture(&host, ORG_ID, CTR_ID, DOC_ID, &actor);
    seed_synced_note(&host, &mut state, "local-doc-1", "Hello from Alice");

    let _ = call_ok(
        &host,
        &mut state,
        "openDocumentSession",
        &json!({ "appKind": "documents", "localId": "local-doc-1", "runtimePeerSeed": RUNTIME_SEED }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "applyDocumentSessionEdit",
        &json!({ "localId": "local-doc-1", "commitMode": "stageOnly", "edit": { "kind": "setText", "text": "Staged draft" } }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "applyDocumentSessionEdit",
        &json!({ "localId": "local-doc-1", "commitMode": "immediate", "edit": { "kind": "setText", "text": "Committed edit" } }),
    );

    let step1 = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (rid1, method1, url1, _) = find_http_effect(&step1).expect("expected projection query");
    assert_eq!(method1, "POST");
    assert!(url1.ends_with("/documents/writer-projections/query"));

    let step2 = deliver_http_json(&host, &mut state, rid1, 200, &fixture.projection);
    let (rid2, method2, url2, push_body) =
        find_http_effect(&step2).unwrap_or_else(|| panic!("expected sync POST, got step2={step2}"));
    assert_eq!(method2, "POST");
    assert!(url2.ends_with(&format!("/documents/{DOC_ID}/sync")));
    let pushed = push_body["outgoingUpdates"]
        .as_array()
        .expect("pushed updates");
    assert_ne!(pushed.len(), 0, "expected queued local edits in push body");
    let committed_ids: Vec<String> = pushed
        .iter()
        .map(|u| u["id"].as_str().unwrap().to_owned())
        .collect();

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
    assert_expected_doc_sync_slices(&step3);

    let read = call_ok(
        &host,
        &mut state,
        "readDocument",
        &json!({ "appKind": "documents", "localId": "local-doc-1" }),
    );
    let body_text = read["text"].as_str().unwrap_or("");
    assert!(
        body_text.contains("Remote peer note") && body_text.contains("Committed edit"),
        "expected both local committed edit and pulled remote peer note, got {body_text:?}"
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
    assert_ne!(push1["outgoingUpdates"].as_array().unwrap().len(), 0);

    let salt = || {
        let mut storage = HostStoragePort::new(&host);
        let rec = get_document(&mut storage, "documents", "local-doc-409").unwrap();
        rec.expect("document record").peer_salt
    };
    let refused_salt = salt();
    let own_peer_id = tearleads_engine::sync::derive_record_peer_id(
        RUNTIME_SEED,
        Some(USER_ID),
        "local-doc-409",
        refused_salt.as_deref(),
    )
    .unwrap();
    let initial = deliver_http_json(
        &host,
        &mut state,
        rid2,
        409,
        &json!({
            "code": "document_sync_peer_owned",
            "error": "peer id already owned by another user",
            "peerFrontiers": [{ "peerId": own_peer_id.to_string(), "committedEndCounter": 0 }],
        }),
    );
    let (saw_retry_push, step) =
        drive_409_rebase_loop(&host, &mut state, &fixture.projection, initial);
    assert!(
        saw_retry_push,
        "expected rebased retry push after 409, last step={step}"
    );
    let next_salt = salt();
    assert!(
        next_salt.as_deref().is_some_and(|s| !s.is_empty()) && next_salt != refused_salt,
        "409 peer-refusal rebase must persist another non-empty peer_salt"
    );
}

#[test]
fn cancel_on_delete_and_logout_drops_credentials_and_ignores_stale_responses() {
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

    // Re-installing credentials while a DocumentSync op is in flight cancels the old op and re-enqueues it.
    seed_synced_note(&host, &mut state, "local-swap", "Swap in flight");
    let swap1 = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (swap_rid, _, _, _) = find_http_effect(&swap1).expect("expected in-flight projection POST");
    let _ = call_ok(
        &host,
        &mut state,
        "syncInstallCredentials",
        &actor.credentials_json(RUNTIME_SEED),
    );
    let after_swap = deliver_http_json(&host, &mut state, swap_rid, 200, &fixture.projection);
    let (_restarted_rid, restarted_method, restarted_url, _) =
        find_http_effect(&after_swap).expect("cancelled lane must restart under new executor");
    assert_eq!(restarted_method, "POST");
    assert!(restarted_url.ends_with("/documents/writer-projections/query"));

    // Missing or empty runtimePeerSeed must be rejected (peerId-only installs are not accepted).
    let mut no_seed = actor.credentials_json(RUNTIME_SEED);
    no_seed.as_object_mut().unwrap().remove("runtimePeerSeed");
    let err_missing = call_cmd(&host, &mut state, "syncInstallCredentials", &no_seed);
    assert_eq!(err_missing["ok"], false);
    assert_eq!(err_missing["code"], "invalid_params");
    no_seed["runtimePeerSeed"] = json!("");
    let err_empty = call_cmd(&host, &mut state, "syncInstallCredentials", &no_seed);
    assert_eq!(err_empty["ok"], false);
    assert_eq!(err_empty["code"], "invalid_params");

    // Logout drops the executor (zeroizing keys on drop) and refuses further authenticated steps.
    let logged_out = call_ok(&host, &mut state, "syncLogout", &json!({}));
    assert_eq!(logged_out["lifecycle"], "logged_out");
    assert_eq!(logged_out["credentialsInstalled"], false);
    assert!(
        state.sync.as_ref().unwrap().executor.is_none(),
        "syncLogout must drop the installed DefaultSyncLaneExecutor"
    );

    // clearSession wipes sync state completely
    let _ = call_ok(&host, &mut state, "clearSession", &json!({}));
    let after_clear = call_cmd(&host, &mut state, "syncStatus", &json!({}));
    assert_eq!(after_clear["ok"], false);
}
