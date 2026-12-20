#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_engine::sync::crypto_kek_wrap::unwrap_container_kek_from_wrap;
use tearleads_engine::sync::mutations::CODE_CONTAINER_ANCESTOR_REKEYS_REQUIRED;

use crate::commands::dispatch_engine_command_with_state;
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests_remote_mutations_fixtures::{
    ActorFixture, build_root_projection, build_share_ack, build_share_command_params,
    encode_projection_query_body, folder_below_a_group,
};

fn call_ok(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Value {
    let req = serde_json::to_vec(&json!({ "method": method, "params": params })).unwrap();
    let resp = dispatch_engine_command_with_state(host, state, &req);
    let val: Value = serde_json::from_slice(&resp).unwrap();
    assert_eq!(val["ok"], true, "expected {method} ok, got {val}");
    val
}

fn setup_authed_sync() -> (NativeCallbackHost, WasmEngineState) {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));
    let _ = call_ok(
        &host,
        &mut state,
        "syncInit",
        &json!({ "apiOrigin": "https://api.example", "userId": "alice", "deviceId": "dev-a" }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "syncSetSession",
        &json!({
            "userId": "alice",
            "token": "tok-1",
            "issuedAtMs": 1_775_044_800_000_u64,
            "loginWsTicket": { "ticket": "ws-1", "issuedAtMs": 1_775_044_800_000_u64 }
        }),
    );
    (host, state)
}

fn first_send_http_with_body(val: &Value) -> (u64, String, Value) {
    let eff = val["result"]["effects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["type"] == "sendHttp")
        .expect("expected sendHttp effect");
    let body = eff["bodyBase64"].as_str().map_or(Value::Null, |b64| {
        serde_json::from_slice(&decode_canonical_base64(b64).unwrap()).unwrap()
    });
    (
        eff["requestId"].as_u64().unwrap(),
        eff["url"].as_str().unwrap().to_owned(),
        body,
    )
}

fn deliver_json(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    request_id: u64,
    status: u16,
    body: &Value,
) -> Value {
    let bytes = serde_json::to_vec(body).unwrap();
    call_ok(
        host,
        state,
        "syncDeliverHttpResponse",
        &json!({
            "requestId": request_id,
            "status": status,
            "headers": [{ "name": "content-type", "value": "application/json" }],
            "bodyBase64": encode_canonical_base64(&bytes),
        }),
    )
}

fn held_bundle_count(state: &mut WasmEngineState) -> usize {
    state
        .sync
        .as_mut()
        .unwrap()
        .engine
        .held_citations_mut()
        .bundles
        .len()
}

fn has_held_bundle(state: &mut WasmEngineState, hash: &str) -> bool {
    state
        .sync
        .as_mut()
        .unwrap()
        .engine
        .held_citations_mut()
        .bundles
        .contains_key(hash)
}

fn insert_held_bundle(state: &mut WasmEngineState, hash: &str) {
    state
        .sync
        .as_mut()
        .unwrap()
        .engine
        .held_citations_mut()
        .bundles
        .insert(hash.to_owned(), json!({ "manifestHash": hash }));
}

/// The page shows a folder until a change of it finds that it is refused.
#[test]
fn a_refused_folder_change_makes_the_page_read_its_folders_again() {
    let (host, mut state) = setup_authed_sync();
    let known = json!({
        "id": "ctr-root", "organizationId": "org-2", "displayName": "Root",
        "serverCreatedAt": "2026-04-01T00:00:00.000Z",
    });
    let _ = call_ok(&host, &mut state, "upsertContainer", &known);
    let alice = ActorFixture::new(0x11, "org-1", "alice", "dev-a");
    let bob = ActorFixture::new(0x33, "org-1", "bob", "dev-b");
    let (elsewhere, _, _) = build_root_projection(&host, "org-1", "ctr-root", &alice);
    let params = build_share_command_params(&alice, &bob, &elsewhere);
    let refused = call_ok(&host, &mut state, "remoteContainerMutation", &params);
    let refused = &refused["result"];
    assert_eq!(refused["lastWorkflowResult"]["ok"], false, "{refused}");
    let effects = refused["effects"].as_array().unwrap();
    let read_again = json!({ "type": "invalidateSlices", "sliceKeys": ["containers"] });
    assert!(effects.contains(&read_again), "{refused}");
}

#[test]
fn remote_container_mutation_multi_step_share_replays_rng_and_defers_held_citations() {
    let (host, mut state) = setup_authed_sync();
    let alice = ActorFixture::new(0x11, "org-1", "alice", "dev-a");
    let bob = ActorFixture::new(0x33, "org-1", "bob", "dev-b");
    let (root_proj, root_kek, prev_state) =
        build_root_projection(&host, "org-1", "ctr-root", &alice);
    let params = build_share_command_params(&alice, &bob, &root_proj);
    let stale_hash = "f".repeat(64);
    insert_held_bundle(&mut state, &stale_hash);
    assert_eq!(held_bundle_count(&mut state), 1);

    // Step 1: initial POST /containers/ctr-root/share.
    let step1 = call_ok(&host, &mut state, "remoteContainerMutation", &params);
    let (req1_id, url1, body1) = first_send_http_with_body(&step1);
    assert!(url1.ends_with("/containers/ctr-root/share"));
    assert_eq!(held_bundle_count(&mut state), 1);

    // Concurrent background sync inserting a fresh citation between steps must NOT
    // trigger replay_diverged (step replay uses the frozen start-time snapshot)
    // and must be preserved when the completed workflow merges its citation delta.
    let concurrent_hash = "e".repeat(64);
    insert_held_bundle(&mut state, &concurrent_hash);
    assert_eq!(held_bundle_count(&mut state), 2);

    // Rotating bearer token via syncSetSession mid-workflow must NOT trigger replay_diverged
    // (http_request_digest ignores Authorization headers).
    let _ = call_ok(
        &host,
        &mut state,
        "syncSetSession",
        &json!({
            "userId": "alice",
            "token": "tok-rotated-2",
            "issuedAtMs": 1_775_044_800_500_u64,
            "loginWsTicket": { "ticket": "ws-2", "issuedAtMs": 1_775_044_800_500_u64 }
        }),
    );

    // Deliver 409 container_ancestor_rekeys_required -> triggers projection query step 2a.
    let proj_step = deliver_json(
        &host,
        &mut state,
        req1_id,
        409,
        &json!({ "code": CODE_CONTAINER_ANCESTOR_REKEYS_REQUIRED, "error": "stale" }),
    );
    let (proj_req_id, proj_url, _) = first_send_http_with_body(&proj_step);
    assert!(proj_url.ends_with("/containers/writer-projections/query"));

    // Return a citation-miss response that evicts stale_hash from held_scratch and retries 2b.
    let retry_proj_step = deliver_json(
        &host,
        &mut state,
        proj_req_id,
        200,
        &json!({
            "bundles": {},
            "omittedBundles": [stale_hash],
            "policyEvidenceByOrganization": {},
            "results": [{ "containerId": "ctr-root", "projection": { "bad": true } }],
        }),
    );
    let (retry_proj_req_id, retry_proj_url, _) = first_send_http_with_body(&retry_proj_step);
    assert!(retry_proj_url.ends_with("/containers/writer-projections/query"));
    // Eviction in held_scratch must NOT be committed while workflow is in flight!
    assert_eq!(held_bundle_count(&mut state), 2);

    // Deliver valid projection query response -> yields retry share step 3.
    let step3 = deliver_json(
        &host,
        &mut state,
        retry_proj_req_id,
        200,
        &encode_projection_query_body(&root_proj),
    );
    let (req3_id, url3, body3) = first_send_http_with_body(&step3);
    assert!(url3.ends_with("/containers/ctr-root/share"));
    assert_eq!(held_bundle_count(&mut state), 2);
    // Retry share must draw fresh RNG entropy (distinct ciphertext) rather than reusing step 1's.
    assert_ne!(body1["wraps"], body3["wraps"]);

    // Deliver verified 200 share ack -> commits held_scratch & SQLite atomically!
    let ack = build_share_ack(&body3, &prev_state);
    let done = deliver_json(&host, &mut state, req3_id, 200, &ack);
    let wf = &done["result"]["lastWorkflowResult"];
    assert_eq!(wf["kind"], "remoteContainerMutation");
    assert_eq!(wf["operation"], "share");
    assert_eq!(
        wf["requestId"], req1_id,
        "multi-step mutation must report initial workflow id"
    );
    assert_eq!(wf["ok"], true);
    assert_eq!(wf["data"]["ack"]["manifestEpoch"], 2);
    // stale_hash evicted while concurrent_hash inserted mid-flight is preserved!
    assert!(!has_held_bundle(&mut state, &stale_hash));
    assert!(has_held_bundle(&mut state, &concurrent_hash));

    // Bob unwraps the shared container KEK and recovers the exact root KEK.
    let bob_wrap = body3["wraps"]
        .as_array()
        .unwrap()
        .iter()
        .find(|w| w["recipientId"] == "bob")
        .unwrap();
    let unwrapped = unwrap_container_kek_from_wrap(
        &bob.kem_sk,
        bob_wrap["recipientKeyFingerprint"].as_str().unwrap(),
        bob_wrap["kemCipherText"].as_str().unwrap(),
        bob_wrap["wrappedKey"].as_str().unwrap(),
    )
    .unwrap();
    assert_eq!(*unwrapped, root_kek);
}

/// A new device: the page loads a folder and shares it before any sync pass has run.
/// A group has access above the folder, and this device knows nothing of that group.
#[test]
fn a_folder_that_only_the_page_has_loaded_is_shared() {
    for outdated in [false, true] {
        let (host, mut state) = setup_authed_sync();
        let alice = ActorFixture::new(0x11, "org-1", "alice", "dev-a");
        let bob = ActorFixture::new(0x33, "org-1", "bob", "dev-b");
        let folder = folder_below_a_group(&host, &alice, outdated);

        let query = json!({ "containerIds": ["ctr-sub"] });
        let asked = call_ok(&host, &mut state, "syncQueryContainerProjections", &query);
        let (id, url, _) = first_send_http_with_body(&asked);
        assert!(url.ends_with("/writer-projections/query"), "{url}");
        let served = encode_projection_query_body(&folder);
        let answered = deliver_json(&host, &mut state, id, 200, &served);
        let loaded = &answered["result"]["lastWorkflowResult"]["results"][0]["projection"];

        let mut share = build_share_command_params(&alice, &bob, loaded);
        share["containerId"] = json!("ctr-sub");
        let sent = call_ok(&host, &mut state, "remoteContainerMutation", &share);
        let (_, url, _) = first_send_http_with_body(&sent);
        let first = if outdated { "rekey" } else { "share" };
        assert!(
            url.ends_with(&format!("/containers/ctr-sub/{first}")),
            "{url}"
        );
    }
}
