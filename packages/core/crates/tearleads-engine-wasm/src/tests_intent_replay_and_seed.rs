//! End-to-end tests for step-driven local-intent replay lanes
//! (`container.create` foreign-signer refusal, `container.move` structural-refusal
//! reversion + notice), remote tape-driven `deleteContainer`, `syncRefreshRootLane`,
//! and browser-safe local Continuity seeding + verification + tamper rejection.
//! Companion destructive/replay tests (`slot_taken`, `path_too_deep`,
//! `document.placement`, remote `purgeContainer`/`emptyTrash`, and root-refresh
//! logout/error resets) live in `tests_intent_replay_extra.rs`.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::containers::{get_container, get_container_tombstone};
use tearleads_client::repos::intents::{
    LocalIntentLane, LocalIntentSyncStatus, list_all_local_intents, list_local_sync_notices,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::sync::hex_lower;

use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests_live_sync::{ORG_ID, RUNTIME_SEED, USER_ID, setup_authed_engine};
use crate::tests_live_sync_fixtures::{
    LiveActor, build_doc_projection_fixture, call_cmd, call_ok, deliver_http_json, find_http_effect,
};
use crate::tests_mutations::{ROOT_ID, upsert_root};

fn sha256_hex(bytes: &[u8]) -> String {
    hex_lower(&sha256_bytes(bytes))
}

pub(crate) fn minimal_continuity_assets() -> Value {
    let seed_json = json!({
        "schemaVersion": 8,
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "contacts": [
            {
                "id": "rosa",
                "fields": { "firstName": "Rosa", "lastName": "Diaz" },
                "rows": [
                    { "recordType": "email", "label": "Work", "value": "rosa@example.test" }
                ]
            }
        ],
        "notes": [
            { "text": "Emergency Plan\n\nKeep flashlight charged." }
        ],
        "files": [
            {
                "kind": "vehicle",
                "fields": { "make": "Honda", "model": "CR-V", "year": "2024" },
                "attachments": [
                    { "file": "sample.pdf", "mimeType": "application/pdf", "slot": "title" }
                ]
            }
        ],
        "groups": [],
        "folders": [
            {
                "name": "Household",
                "notes": [{ "text": "Groceries\n- Oats" }],
                "files": []
            }
        ]
    })
    .to_string();
    let expectations_json = r#"{"schemaVersion":1}"#.to_owned();
    let sample_pdf = b"%PDF-1.7-SAMPLE-TITLE".to_vec();
    let manifest_json = json!({
        "files": [
            { "path": "tearleads/seed.json", "bytes": seed_json.len(), "sha256": sha256_hex(seed_json.as_bytes()) },
            { "path": "tearleads/expectations.json", "bytes": expectations_json.len(), "sha256": sha256_hex(expectations_json.as_bytes()) },
            { "path": "tearleads/sample.pdf", "bytes": sample_pdf.len(), "sha256": sha256_hex(&sample_pdf) }
        ]
    })
    .to_string();
    json!({
        "manifest.json": encode_canonical_base64(manifest_json.as_bytes()),
        "tearleads/seed.json": encode_canonical_base64(seed_json.as_bytes()),
        "tearleads/expectations.json": encode_canonical_base64(expectations_json.as_bytes()),
        "tearleads/sample.pdf": encode_canonical_base64(&sample_pdf),
    })
}

pub(crate) fn install_blob_key(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    allow_seed: bool,
) {
    let key = [0x3C_u8; 32];
    let _ = call_ok(
        host,
        state,
        "installBlobKey",
        &json!({
            "blobKeyBase64": encode_canonical_base64(&key),
            "blobNamespace": "seed-test-ns",
            "allowLocalSeeding": allow_seed,
        }),
    );
}

#[test]
fn sync_refresh_root_lane_confirms_root_listing_generation() {
    let (host, mut state, _actor) = setup_authed_engine(false);
    let initial = call_ok(&host, &mut state, "syncStatus", &json!({}));
    assert_eq!(initial["rootListingConfirmed"], false);
    assert_eq!(initial["rootListingConfirmedGeneration"], 0);
    assert!(initial["rootListingConfirmedAt"].is_null());

    let started = call_ok(
        &host,
        &mut state,
        "syncRefreshRootLane",
        &json!({ "confirmRootChildListing": true }),
    );
    assert_eq!(started["rootRefreshInProgress"], true);
    let (req_id, method, url, req_body) = find_http_effect(&started).expect("root crawl HTTP");
    assert_eq!(method, "POST");
    assert!(
        url.contains("/containers/parent-lanes/query"),
        "unexpected url {url}"
    );
    let lane_id = req_body["lanes"][0]["laneId"].as_str().unwrap().to_owned();

    let settled = deliver_http_json(
        &host,
        &mut state,
        req_id,
        200,
        &json!({
            "results": [{
                "laneId": lane_id,
                "page": {
                    "items": [],
                    "tombstones": [],
                    "hasMore": false,
                    "nextWatermark": null
                }
            }]
        }),
    );
    assert_eq!(settled["rootListingConfirmed"], true);
    assert_eq!(settled["rootListingConfirmedGeneration"], 1);
    assert_eq!(settled["rootRefreshInProgress"], false);
    assert!(settled["rootListingConfirmedAt"].as_str().is_some());
}

#[test]
fn remote_delete_container_records_tombstone_and_404_maximal_fence() {
    let (host, mut state, _actor) = setup_authed_engine(false);
    upsert_root(&host, &mut state);
    let synced_child = "20000000-0000-4000-8000-000000000010";
    let _ = call_ok(
        &host,
        &mut state,
        "upsertContainer",
        &json!({
            "id": synced_child,
            "organizationId": ORG_ID,
            "parentId": ROOT_ID,
            "displayName": "RemoteFolder",
            "effectiveAccessLevel": "admin",
            "serverCreatedAt": "2026-04-07T00:00:01.000Z"
        }),
    );

    let res = call_ok(
        &host,
        &mut state,
        "deleteContainer",
        &json!({ "containerId": synced_child, "requiredAncestorId": ROOT_ID }),
    );
    assert_eq!(res["mode"], "remote");
    let (req_id, method, url, _) = find_http_effect(&res["syncStatus"]).expect("DELETE HTTP");
    assert_eq!(method, "DELETE");
    assert!(url.contains(synced_child));
    assert!(url.contains(ROOT_ID));

    // 404 container_not_found still deletes locally and records tombstone fence.
    let done = deliver_http_json(
        &host,
        &mut state,
        req_id,
        404,
        &json!({ "code": "container_not_found", "error": "not found" }),
    );
    assert_eq!(done["lastWorkflowResult"]["kind"], "containerDeletePurge");
    assert_eq!(done["lastWorkflowResult"]["ok"], true);
    let mut storage = HostStoragePort::new(&host);
    assert!(get_container(&mut storage, synced_child).unwrap().is_none());
    let tomb = get_container_tombstone(&mut storage, synced_child).unwrap();
    assert!(tomb.is_some());
}

pub(crate) fn wrap_container_projection_batch(fixture: &Value, cid: &str) -> Value {
    let ctr_wire = &fixture["results"][0]["projection"]["authorizingContainerPaths"][0];
    let ctr_mh = ctr_wire["path"][0].as_str().unwrap().to_owned();
    let mut bundles = serde_json::Map::new();
    bundles.insert(ctr_mh.clone(), fixture["bundles"][&ctr_mh].clone());
    json!({
        "bundles": Value::Object(bundles),
        "omittedBundles": [],
        "policyEvidenceByOrganization": fixture["policyEvidenceByOrganization"],
        "results": [{
            "containerId": cid,
            "projection": ctr_wire,
            "metadataDocument": null
        }]
    })
}

#[test]
fn container_create_adoption_refuses_foreign_signer() {
    let (host, mut state, actor) = setup_authed_engine(false);
    let foreign = LiveActor::new(99, ORG_ID, "foreign-user-1", "foreign-dev-1");
    let mut creds = actor.credentials_json(RUNTIME_SEED);
    creds["signerPublicKeys"] = json!([{
        "userId": foreign.author.signer_user_id,
        "deviceId": foreign.author.signer_device_id,
        "keyFingerprint": foreign.signer_fp,
        "publicKeyBase64": encode_canonical_base64(&foreign.author.signer_public_key),
    }]);
    let _ = call_ok(&host, &mut state, "syncInstallCredentials", &creds);
    upsert_root(&host, &mut state);
    let root_proj_fixture = build_doc_projection_fixture(
        &host,
        ORG_ID,
        ROOT_ID,
        "30000000-0000-4000-8000-000000000001",
        &actor,
    );

    let created = call_ok(
        &host,
        &mut state,
        "createChildContainer",
        &json!({
            "parentId": ROOT_ID,
            "organizationId": ORG_ID,
            "name": "Collisions",
            "runtimePeerSeed": RUNTIME_SEED,
        }),
    );
    let child_id = created["container"]["id"].as_str().unwrap().to_owned();

    let step1 = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (req1, method1, url1, _) = find_http_effect(&step1).expect("parent projection fetch");
    assert_eq!(method1, "POST");
    assert!(
        url1.contains("/containers/writer-projections/query"),
        "got {url1}"
    );

    let step2 = deliver_http_json(
        &host,
        &mut state,
        req1,
        200,
        &wrap_container_projection_batch(&root_proj_fixture.projection, ROOT_ID),
    );
    let (req2, method2, url2, _) =
        find_http_effect(&step2).expect("POST /containers/with-metadata-document");
    assert_eq!(method2, "POST");
    assert!(
        url2.contains("/containers/with-metadata-document"),
        "got {url2}"
    );

    let step3 = deliver_http_json(
        &host,
        &mut state,
        req2,
        409,
        &json!({ "code": "container_already_exists", "error": "already exists" }),
    );
    let (req3, method3, url3, _) = find_http_effect(&step3).expect("adoption projection fetch");
    assert_eq!(method3, "POST");
    assert!(
        url3.contains("/containers/writer-projections/query"),
        "got {url3}"
    );

    let foreign_fixture = build_doc_projection_fixture(
        &host,
        ORG_ID,
        &child_id,
        "30000000-0000-4000-8000-000000000002",
        &foreign,
    );
    let step4 = deliver_http_json(
        &host,
        &mut state,
        req3,
        200,
        &wrap_container_projection_batch(&foreign_fixture.projection, &child_id),
    );
    assert!(step4["pendingHttpRequestId"].is_null());
    let mut storage = HostStoragePort::new(&host);
    let intents: Vec<_> = list_all_local_intents(&mut storage, 100)
        .unwrap()
        .into_iter()
        .filter(|i| i.lane == LocalIntentLane::ContainerCreate)
        .collect();
    assert_eq!(intents.len(), 1);
    assert_eq!(intents[0].sync_status, LocalIntentSyncStatus::Blocked);
    assert_eq!(
        intents[0].failure_code.as_deref(),
        Some("foreign_container_create")
    );
}

#[test]
fn container_move_structural_refusal_reverts_and_records_sync_notice() {
    let (host, mut state, actor) = setup_authed_engine(true);
    let src_id = ROOT_ID;
    let dst_id = "20000000-0000-4000-8000-000000000020";
    let child_id = "20000000-0000-4000-8000-000000000021";
    for (id, parent, name) in [
        (src_id, Value::Null, "Root"),
        (dst_id, json!(src_id), "Dest"),
        (child_id, json!(src_id), "Movable"),
    ] {
        let _ = call_ok(
            &host,
            &mut state,
            "upsertContainer",
            &json!({
                "id": id,
                "organizationId": ORG_ID,
                "parentId": parent,
                "displayName": name,
                "effectiveAccessLevel": "admin",
                "serverCreatedAt": "2026-04-07T00:00:00.000Z"
            }),
        );
    }
    let _ = call_ok(
        &host,
        &mut state,
        "moveContainer",
        &json!({ "containerId": child_id, "targetParentId": dst_id }),
    );
    let step1 = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (req1, method1, url1, _) = find_http_effect(&step1).expect("move projection fetch");
    assert_eq!(method1, "POST");
    assert!(
        url1.contains("/containers/writer-projections/query"),
        "got {url1}"
    );

    // Serve 409 container_cycle directly (simulating server structural refusal during move).
    let _ = actor;
    let step2 = deliver_http_json(
        &host,
        &mut state,
        req1,
        409,
        &json!({ "code": "container_cycle", "error": "cycle detected" }),
    );
    assert!(step2["pendingHttpRequestId"].is_null());

    // Parent must be reverted to src_id and a local_sync_notice recorded!
    let mut storage = HostStoragePort::new(&host);
    let ctr = get_container(&mut storage, child_id).unwrap().unwrap();
    assert_eq!(ctr.parent_id.as_deref(), Some(src_id));
    let intents: Vec<_> = list_all_local_intents(&mut storage, 100)
        .unwrap()
        .into_iter()
        .filter(|i| i.lane == LocalIntentLane::ContainerMove)
        .collect();
    assert_eq!(intents.len(), 0);
    let notices = list_local_sync_notices(&mut storage).unwrap();
    assert_eq!(notices.len(), 1);
    assert_eq!(notices[0].object_id, child_id);
    assert_eq!(notices[0].refusal_code, "container_cycle");
}

fn assert_default_seed_blocked_and_non_escalatable(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    seed_params: &Value,
) {
    let denied = call_cmd(host, state, "seedLocalContinuity", seed_params);
    assert_eq!(denied["ok"], false);
    assert_eq!(denied["code"], "local_seeding_disabled");
    let esc_params = json!({ "blobKeyBase64": encode_canonical_base64(&[0x3C_u8; 32]), "blobNamespace": "seed-test-ns", "allowLocalSeeding": true });
    let esc1 = call_cmd(host, state, "installBlobKey", &esc_params);
    assert_eq!(esc1["ok"], false);
    assert_eq!(esc1["code"], "local_seeding_disabled");
    // SECURITY: even after `clearSession`, the latched false policy cannot escalate!
    let _ = call_ok(host, state, "clearSession", &json!({}));
    let esc2 = call_cmd(host, state, "installBlobKey", &esc_params);
    assert_eq!(esc2["ok"], false);
    assert_eq!(esc2["code"], "local_seeding_disabled");
}

#[test]
fn local_continuity_seed_refusals_and_tamper_sensitive_verify() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut default_state = WasmEngineState::new();
    let _ = call_ok(&host, &mut default_state, "migrateSchema", &json!({}));
    install_blob_key(&host, &mut default_state, false);
    upsert_root(&host, &mut default_state);

    let actor = LiveActor::new(17, ORG_ID, USER_ID, "dev-seed-1");
    let signing_sk_b64 = encode_canonical_base64(&actor.author.signer_secret_key);
    let assets = minimal_continuity_assets();
    let seed_params = json!({ "organizationId": ORG_ID, "rootId": ROOT_ID, "writerUserId": USER_ID, "signingPrivateKeyBase64": signing_sk_b64, "assets": assets });
    assert_default_seed_blocked_and_non_escalatable(&host, &mut default_state, &seed_params);

    // A fresh engine instance explicitly constructed with allowLocalSeeding: true succeeds.
    let mut state = WasmEngineState::new();
    install_blob_key(&host, &mut state, true);
    state.primary_doc_cache.insert(
        ROOT_ID.to_owned(),
        "fp".to_owned(),
        Some("stale".to_owned()),
    );

    let seeded = call_ok(&host, &mut state, "seedLocalContinuity", &seed_params);
    assert!(seeded["documentsCreated"].as_u64().unwrap() >= 3);
    assert!(seeded["foldersCreated"].as_u64().unwrap() >= 1);
    assert_eq!(seeded["attachmentsWritten"], 1);
    assert!(matches!(
        state.primary_doc_cache.get(ROOT_ID, "fp"),
        crate::session_state::PrimaryDocCacheLookup::Miss
    ));

    // Verification passes against untampered seeded DB + encrypted blobs!
    let verified = call_ok(
        &host,
        &mut state,
        "seedVerifyLocal",
        &json!({
            "rootId": ROOT_ID,
            "writerUserId": USER_ID,
            "signingPrivateKeyBase64": signing_sk_b64,
            "assets": assets,
        }),
    );
    assert_eq!(verified["verified"], true);
    assert!(verified["documentsVerified"].as_u64().unwrap() >= 3);
    assert_eq!(verified["attachmentsVerified"], 1);

    // SECURITY: tampering a seeded document causes seedVerifyLocal to fail!
    let docs = call_ok(
        &host,
        &mut state,
        "listDocuments",
        &json!({ "containerId": ROOT_ID }),
    );
    let first_local_id = docs["documents"][0]["localId"].as_str().unwrap().to_owned();
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({
            "localId": first_local_id,
            "text": "TAMPERED CONTENT",
            "runtimePeerSeed": RUNTIME_SEED,
        }),
    );
    let tampered_verify = call_cmd(
        &host,
        &mut state,
        "seedVerifyLocal",
        &json!({
            "rootId": ROOT_ID,
            "writerUserId": USER_ID,
            "signingPrivateKeyBase64": signing_sk_b64,
            "assets": assets,
        }),
    );
    assert_eq!(tampered_verify["ok"], false);
    assert_eq!(tampered_verify["code"], "seed_verification_failed");

    // Local sync refusals seeds all 17 fixtures (16 scenarios + notice) cleanly!
    let refusals = call_ok(
        &host,
        &mut state,
        "seedLocalSyncRefusals",
        &json!({
            "organizationId": ORG_ID,
            "rootId": ROOT_ID,
            "signingPrivateKeyBase64": signing_sk_b64,
            "includeLocalSyncNotice": true,
        }),
    );
    assert_eq!(refusals["fixtureCount"], 17);
    assert!(refusals["noticeId"].as_str().is_some());
    assert!(
        refusals["blockedContainerCreateIds"]["foreignParent"]
            .as_str()
            .is_some()
    );
}
