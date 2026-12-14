#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_core::canonical::{KeyingHashDomain, keying_domain_hash, parse_canonical_json};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_engine::sync::crypto_kek::{
    compute_container_kek_material_id, derive_container_kek_wrapping_key_pair,
};
use tearleads_engine::sync::crypto_kek_wrap::{
    compute_container_kek_recipient_target_hash, compute_container_key_epoch_hash,
    unwrap_container_kek_from_wrap,
};
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::mutations::{
    AccessEventSignInput, CODE_CONTAINER_ANCESTOR_REKEYS_REQUIRED, ContainerMutationAuthor,
    UserEncryptionTarget, build_container_key_epoch_json, build_container_user_wrap,
    derive_container_manifest_from_state, sign_access_event,
};
use tearleads_engine::sync::projections_wire::{
    compute_access_manifest_bundle_digest, to_served_access_manifest_bundle,
};
use zeroize::Zeroizing;

use crate::commands::dispatch_engine_command_with_state;
use crate::host_bridge::HostRng;
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;

struct ActorFixture {
    author: ContainerMutationAuthor,
    target: UserEncryptionTarget,
    kem_sk: Zeroizing<Vec<u8>>,
    signer_fp: String,
}

impl ActorFixture {
    fn new(seed: u8, org_id: &str, user_id: &str, device_id: &str) -> Self {
        let (verify_key, signing_key) = ml_dsa87_keygen(&[seed; 32]).unwrap();
        let (encap_key, decap_key) = ml_kem1024_keygen(&[seed.wrapping_add(1); 64]).unwrap();
        let signer_fp = hex_lower(&sha256_bytes(&verify_key));
        let kem_fp = hex_lower(&sha256_bytes(&encap_key));
        let state_hash = hex_lower(&sha256_bytes(format!("dev-head:{user_id}").as_bytes()));
        Self {
            author: ContainerMutationAuthor {
                organization_id: org_id.to_owned(),
                signer_user_id: user_id.to_owned(),
                signer_device_id: device_id.to_owned(),
                signer_public_key: verify_key,
                signer_secret_key: Zeroizing::new(signing_key),
            },
            target: UserEncryptionTarget {
                user_id: user_id.to_owned(),
                user_device_state_hash: state_hash,
                user_key_epoch: 1,
                public_key: encap_key,
                key_fingerprint: kem_fp,
            },
            kem_sk: Zeroizing::new(decap_key),
            signer_fp,
        }
    }
}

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

fn build_root_projection(
    host: &NativeCallbackHost,
    org_id: &str,
    container_id: &str,
    alice: &ActorFixture,
) -> (Value, [u8; 32], Value) {
    let mut rng = HostRng::new(host);
    let root_kek = [0x5B_u8; 32];
    let pair = derive_container_kek_wrapping_key_pair(container_id, &root_kek).unwrap();
    let key_pk_b64 = encode_canonical_base64(&pair.public_key);
    let key_epoch_id = compute_container_kek_material_id(container_id, 1, &root_kek).unwrap();
    let user_head = alice.target.referenced_user_device_head_json();
    let body = json!({
        "eventType": "container.create",
        "parentContainerId": Value::Null,
        "parentManifestHash": Value::Null,
        "metadataDocumentId": format!("meta-{container_id}"),
        "systemSlot": Value::Null,
        "containerKeyEpochId": key_epoch_id,
        "containerKeyPublicKey": key_pk_b64,
        "directGrants": [{ "subjectType": "user", "subjectId": "alice", "accessLevel": "admin" }],
        "referencedPrincipalHeads": [],
        "referencedUserDeviceHeads": [user_head],
    });
    let signed = sign_access_event(
        &mut rng,
        &AccessEventSignInput {
            object_kind: "container",
            object_id: container_id,
            organization_id: org_id,
            event_type: "container.create",
            previous_manifest_hash: None,
            dependency_manifest_hashes: &[],
            body: &body,
            event_id: "00000000-0000-4000-8000-000000000001",
            signed_at: "2026-04-01T00:00:00.000Z",
        },
        &alice.author,
    )
    .unwrap();
    let derived = derive_container_manifest_from_state(&json!({
        "version": 1, "containerId": container_id, "organizationId": org_id, "epoch": 1,
        "previousManifestHash": Value::Null, "eventHash": signed.event_hash,
        "parentContainerId": Value::Null, "parentManifestHash": Value::Null,
        "metadataDocumentId": format!("meta-{container_id}"), "systemSlot": Value::Null,
        "containerKeyEpochId": key_epoch_id, "containerKeyPublicKey": key_pk_b64,
        "directGrants": [{ "subjectType": "user", "subjectId": "alice", "accessLevel": "admin" }],
        "referencedPrincipalHeads": [], "referencedUserDeviceHeads": [user_head],
    }))
    .unwrap();
    let key_epoch = build_container_key_epoch_json(
        container_id,
        &key_epoch_id,
        1,
        &derived.manifest_hash,
        &signed.event_hash,
        None,
    );
    let (wrap, _, target) = build_container_user_wrap(
        &mut rng,
        &key_epoch_id,
        &derived.manifest_hash,
        &alice.target,
        &root_kek,
    )
    .unwrap();
    let bundle = json!({
        "event": { "body": body, "event": signed.event, "eventHash": signed.event_hash },
        "manifest": derived.manifest, "manifestHash": derived.manifest_hash, "state": derived.state,
    });
    let kek = json!({
        "containerId": container_id, "accessManifestHash": derived.manifest_hash,
        "containerKeyEpoch": 1, "containerKeyEpochId": key_epoch_id,
        "containerManifestHistory": [], "keyEpoch": key_epoch,
        "keyEpochHash": compute_container_key_epoch_hash(&key_epoch).unwrap(),
        "keyring": Value::Null,
        "keyTargetHash": compute_container_kek_recipient_target_hash(&json!([target])).unwrap(),
        "parentContainerKeyEpochId": Value::Null,
        "recipientTargets": [target], "wraps": [wrap],
    });
    let proj = json!({
        "containerId": container_id, "organizationId": org_id,
        "parentContainerId": Value::Null, "metadataDocumentId": format!("meta-{container_id}"),
        "path": [bundle], "containerKeks": [kek], "policyEvidence": { "organizationPayloads": [] },
    });
    (proj, root_kek, derived.state)
}

fn build_share_ack(req: &Value, prev_state: &Value) -> Value {
    let (body, event, key_epoch) = (&req["body"], &req["event"], &req["keyEpoch"]);
    let ev_hash = hex_lower(&keying_domain_hash(
        KeyingHashDomain::AccessEvent,
        &parse_canonical_json(&serde_json::to_string(event).unwrap()).unwrap(),
    ));
    let mut grants = prev_state["directGrants"].as_array().unwrap().clone();
    grants.push(body["grant"].clone());
    let mut ph = prev_state["referencedPrincipalHeads"]
        .as_array()
        .unwrap()
        .clone();
    if !body["referencedPrincipalHead"].is_null() {
        ph.push(body["referencedPrincipalHead"].clone());
    }
    let mut uh = prev_state["referencedUserDeviceHeads"]
        .as_array()
        .unwrap()
        .clone();
    if !body["referencedUserDeviceHead"].is_null() {
        uh.push(body["referencedUserDeviceHead"].clone());
    }
    let derived = derive_container_manifest_from_state(&json!({
        "version": 1, "containerId": event["objectId"], "organizationId": event["organizationId"],
        "epoch": 2, "previousManifestHash": event["previousManifestHash"], "eventHash": ev_hash,
        "parentContainerId": Value::Null, "parentManifestHash": Value::Null,
        "metadataDocumentId": prev_state["metadataDocumentId"], "systemSlot": Value::Null,
        "containerKeyEpochId": prev_state["containerKeyEpochId"],
        "containerKeyPublicKey": prev_state["containerKeyPublicKey"],
        "directGrants": grants, "referencedPrincipalHeads": ph,
        "referencedUserDeviceHeads": uh,
    }))
    .unwrap();
    let full = json!({
        "event": { "body": body, "event": event, "eventHash": ev_hash },
        "manifest": derived.manifest, "manifestHash": derived.manifest_hash, "state": derived.state,
    });
    let targets: Vec<Value> = req["wraps"]
        .as_array()
        .unwrap()
        .iter()
        .map(|w| {
            json!({
                "recipientKind": w["recipientKind"], "recipientId": w["recipientId"],
                "recipientKeyEpochId": w["recipientKeyEpochId"],
                "recipientKeyFingerprint": w["recipientKeyFingerprint"],
            })
        })
        .collect();
    json!({
        "bundleDigest": compute_access_manifest_bundle_digest(&to_served_access_manifest_bundle(&full).unwrap()).unwrap(),
        "containerId": event["objectId"], "organizationId": event["organizationId"],
        "parentId": Value::Null, "systemSlot": Value::Null,
        "manifestHead": { "epoch": 2, "manifestHash": derived.manifest_hash },
        "eventHash": ev_hash, "createdAt": "2026-04-01T00:00:00.000Z", "updatedAt": "2026-04-01T00:00:00.000Z",
        "containerKek": {
            "containerKeyEpoch": key_epoch["keyEpoch"], "containerKeyEpochId": key_epoch["id"],
            "keyEpochHash": compute_container_key_epoch_hash(key_epoch).unwrap(),
            "keyringHash": Value::Null,
            "keyTargetHash": compute_container_kek_recipient_target_hash(&Value::Array(targets)).unwrap(),
            "parentContainerKeyEpochId": Value::Null,
        },
    })
}

fn encode_projection_query_body(proj: &Value) -> Value {
    let bundle = &proj["path"][0];
    let mh = bundle["manifestHash"].as_str().unwrap().to_owned();
    let mut bundles = serde_json::Map::new();
    bundles.insert(
        mh.clone(),
        to_served_access_manifest_bundle(bundle).unwrap(),
    );
    let mut wire = proj.as_object().unwrap().clone();
    wire.remove("policyEvidence");
    wire.insert("path".to_owned(), json!([mh]));
    json!({
        "bundles": Value::Object(bundles),
        "omittedBundles": [],
        "policyEvidenceByOrganization": { "org-1": { "organizationPayloads": [] } },
        "results": [{ "containerId": proj["containerId"], "projection": Value::Object(wire) }],
    })
}

fn build_share_command_params(alice: &ActorFixture, bob: &ActorFixture, proj: &Value) -> Value {
    json!({
        "operation": "share",
        "containerId": "ctr-root",
        "projection": proj,
        "recipient": { "kind": "user", "userId": "bob", "accessLevel": "write" },
        "author": {
            "organizationId": "org-1",
            "signerUserId": "alice",
            "signerDeviceId": "dev-a",
            "signerPublicKeyBase64": encode_canonical_base64(&alice.author.signer_public_key),
            "signerSecretKeyBase64": encode_canonical_base64(&alice.author.signer_secret_key),
        },
        "callerKeys": {
            "userSecretKeysByFingerprint": {
                alice.target.key_fingerprint.clone(): encode_canonical_base64(&alice.kem_sk),
            },
        },
        "userTargets": [
            {
                "userId": "alice",
                "userDeviceStateHash": alice.target.user_device_state_hash,
                "userKeyEpoch": 1,
                "publicKeyBase64": encode_canonical_base64(&alice.target.public_key),
                "keyFingerprint": alice.target.key_fingerprint,
            },
            {
                "userId": "bob",
                "userDeviceStateHash": bob.target.user_device_state_hash,
                "userKeyEpoch": 1,
                "publicKeyBase64": encode_canonical_base64(&bob.target.public_key),
                "keyFingerprint": bob.target.key_fingerprint,
            },
        ],
        "signerPublicKeys": [{
            "userId": "alice",
            "deviceId": "dev-a",
            "keyFingerprint": alice.signer_fp,
            "publicKeyBase64": encode_canonical_base64(&alice.author.signer_public_key),
        }],
    })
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
    let held = state.sync.as_mut().unwrap().engine.held_citations_mut();
    held.bundles.contains_key(hash)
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
