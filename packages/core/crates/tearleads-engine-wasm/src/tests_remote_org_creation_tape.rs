//! Tape-replay pre-commit, restart adoption, G4 key-epoch replacement, and
//! known-organization cleanup tests for `POST /organizations`.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::{Cell, RefCell};

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::org_ops::{
    OrganizationProvisioningAttempt, get_org_provisioning_attempt,
    get_org_provisioning_attempt_by_organization_id, load_or_save_org_provisioning_attempt,
};
use tearleads_core::keying::base64::decode_canonical_base64;

use crate::commands::dispatch_engine_command_with_state;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::session_state::WasmEngineState;
use crate::test_host::{FaultySqlHost, NativeCallbackHost};
use crate::tests_remote_auth_ops::{call_ok, deliver_json, first_http, setup_sync};
use crate::tests_remote_org_removed_device::{enrollment, remove_from_a_phone};
use crate::tests_remote_pairing_fixtures::{
    MockAuthServer, RootKeys, TEST_USER_ID, answer_request, drive_workflow, enroll_root, start_sync,
};
use crate::tests_remote_unanswered_rotation::pending;

fn call_host_ok<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Value {
    let req = serde_json::to_vec(&json!({ "method": method, "params": params })).unwrap();
    let resp = dispatch_engine_command_with_state(host, state, &req);
    let val: Value = serde_json::from_slice(&resp).unwrap();
    assert_eq!(val["ok"], true, "expected {method} ok, got {val}");
    val["result"].clone()
}

fn decode_send_http_body(status: &Value, req_id: u64) -> Value {
    let eff = status["effects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["type"] == "sendHttp" && e["requestId"].as_u64() == Some(req_id))
        .unwrap_or_else(|| panic!("missing sendHttp for {req_id} in {status}"));
    let raw = decode_canonical_base64(eff["bodyBase64"].as_str().unwrap()).unwrap();
    serde_json::from_slice(&raw).unwrap()
}

fn committed_org_response(asked: &Value) -> Value {
    json!({
        "organizationId": asked["organizationId"],
        "organizationMetadataContainerId": asked["organizationMetadataContainer"]["containerId"]
            .as_str()
            .unwrap_or("ctr-metadata"),
        "rootBundleDigest": "a".repeat(64),
        "rootContainerId": asked["rootContainerId"],
        "rootMetadataAccessEpoch": 1,
        "rootMetadataAccessStateHash": "b".repeat(64),
        "rootMetadataDocumentId": asked["rootContainer"]["metadataDocumentId"]
            .as_str()
            .unwrap_or("doc-root"),
        "userId": asked["userId"],
    })
}

fn count_rows(host: &NativeCallbackHost, sql: &str) -> i64 {
    let mut storage = HostStoragePort::new(host);
    let res = storage
        .exec(&SqlQuery {
            sql: sql.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    match res.rows[0].columns.values().next() {
        Some(SqlValue::Integer(n)) => *n,
        other => panic!("expected integer count, got {other:?}"),
    }
}

fn attempt_count(host: &NativeCallbackHost) -> i64 {
    count_rows(
        host,
        r#"SELECT COUNT(*) AS cnt FROM "organization_provisioning_attempts""#,
    )
}

fn has_attempt(host: &NativeCallbackHost, user_id: &str, org_id: &str) -> bool {
    let mut storage = HostStoragePort::new(host);
    get_org_provisioning_attempt_by_organization_id(&mut storage, user_id, org_id)
        .unwrap()
        .is_some()
}

fn has_attempt_key(host: &NativeCallbackHost, key: &str) -> bool {
    let mut storage = HostStoragePort::new(host);
    get_org_provisioning_attempt(&mut storage, key)
        .unwrap()
        .is_some()
}

fn read_device_state(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    server: &mut MockAuthServer,
    keys: &RootKeys,
) {
    let started = call_ok(
        host,
        state,
        "remoteAuthWorkflow",
        &json!({
            "operation": "deviceStateRead",
            "userId": TEST_USER_ID,
            "rootSigningPublicKeyBase64": keys.verify,
            "rootRecoveryPublicKeyBase64": keys.encap,
        }),
    );
    let _ = drive_workflow(host, state, server, started);
}

fn start_provision(host: &NativeCallbackHost, state: &mut WasmEngineState, name: &str) -> Value {
    call_ok(
        host,
        state,
        "remoteOrgWorkflow",
        &json!({
            "operation": "provisionOrganization",
            "userId": TEST_USER_ID,
            "organizationProfileName": name,
        }),
    )
}

/// Drives a `provisionOrganization` workflow until `POST /organizations` is in flight.
fn drive_until_org_post(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    server: &mut MockAuthServer,
    mut status: Value,
) -> (Value, u64, Value) {
    for _ in 0..16 {
        let req = pending(&status).unwrap_or_else(|| panic!("expected pending HTTP in {status}"));
        if req.method == "POST" && req.url.ends_with("/organizations") {
            let body = decode_send_http_body(&status, req.id);
            return (status, req.id, body);
        }
        status = answer_request(host, state, server, &status, req.id);
    }
    panic!("POST /organizations never yielded");
}

fn deliver_created_org(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    req_id: u64,
    body: &Value,
    expected_org_id: &str,
) {
    let done = deliver_json(host, state, req_id, 200, &committed_org_response(body));
    assert_eq!(done["lastWorkflowResult"]["ok"], true, "{done}");
    assert_eq!(done["lastWorkflowResult"]["data"]["outcome"], "created");
    assert_eq!(
        done["lastWorkflowResult"]["data"]["organizationId"],
        expected_org_id
    );
}

fn reopen(host: &NativeCallbackHost) -> WasmEngineState {
    let mut state = WasmEngineState::new();
    let device_id = enrollment(host).device_id;
    start_sync(host, &mut state, TEST_USER_ID, &device_id, true);
    state
}

fn setup_interrupted_provision() -> (MockAuthServer, RootKeys, NativeCallbackHost, Value, String) {
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let keys = RootKeys::new();
    let (host, mut state) = enroll_root(&mut server, &keys);
    let started = start_provision(&host, &mut state, "Book club");
    let (_, _, first_body) = drive_until_org_post(&host, &mut state, &mut server, started);
    let first_org_id = first_body["organizationId"].as_str().unwrap().to_owned();
    assert_eq!(attempt_count(&host), 1);
    (server, keys, host, first_body, first_org_id)
}

#[test]
fn precommits_only_attempt_row_before_org_post_and_replays_cleanly_after_chain_read() {
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let keys = RootKeys::new();
    let (host, mut state) = enroll_root(&mut server, &keys);
    let (tablet, _) = enroll_root(&mut server, &keys);
    let _ = remove_from_a_phone(&mut server, &keys, &tablet);

    // Advance the local device-chain checkpoint without updating the enrollment
    // row so `provisionOrganization` must read the chain and epoch-2 keys first.
    read_device_state(&host, &mut state, &mut server, &keys);
    assert_eq!(enrollment(&host).chain_version, 1);

    let mut status = start_provision(&host, &mut state, "Book club");
    let mut preceding_gets = 0;
    let (post_id, post_body) = loop {
        let req = pending(&status).expect("pending request");
        if req.method == "POST" && req.url.ends_with("/organizations") {
            break (req.id, decode_send_http_body(&status, req.id));
        }
        assert_eq!(attempt_count(&host), 0, "attempt committed on {}", req.url);
        preceding_gets += 1;
        status = answer_request(&host, &mut state, &mut server, &status, req.id);
    };
    assert!(preceding_gets >= 2, "expected chain + keys reads first");

    let org_id = post_body["organizationId"].as_str().unwrap().to_owned();
    assert!(has_attempt(&host, TEST_USER_ID, &org_id));
    // Condition 1: ONLY the attempt row is committed; enrollment updates stay rolled back.
    assert_eq!(enrollment(&host).chain_version, 1);

    // Condition 2: Real tape replay across chain read + keys read + POST succeeds.
    deliver_created_org(&host, &mut state, post_id, &post_body, &org_id);
    assert_eq!(attempt_count(&host), 0);
    assert_eq!(enrollment(&host).chain_version, 4);
}

#[test]
fn storage_failure_during_precommit_refuses_to_send_org_post() {
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let keys = RootKeys::new();
    let (inner, mut state) = enroll_root(&mut server, &keys);
    let host = FaultySqlHost {
        inner,
        fail_matching: Cell::new(Some("SAVEPOINT upsert_org_prov_attempt")),
        statements: RefCell::new(Vec::new()),
        locks_per_statement: Cell::new(false),
    };

    let status = call_host_ok(
        &host,
        &mut state,
        "remoteOrgWorkflow",
        &json!({
            "operation": "provisionOrganization",
            "userId": TEST_USER_ID,
            "organizationProfileName": "Book club",
        }),
    );
    assert!(pending(&status).is_none(), "POST must not leave: {status}");
    assert_eq!(status["lastWorkflowResult"]["ok"], false, "{status}");
    assert_eq!(attempt_count(&host.inner), 0);
}

#[test]
fn restart_with_fresh_rng_reuses_precommitted_attempt_and_skips_candidate_bootstrap() {
    let (mut server, _, host, first_body, first_org_id) = setup_interrupted_provision();
    let first_root_id = first_body["rootContainerId"].as_str().unwrap().to_owned();

    // Simulate closing before response arrives and reopening with fresh RNG.
    host.start_rng_at(9_999_999);
    let mut restarted = reopen(&host);
    let retry_started = start_provision(&host, &mut restarted, "Book club");
    let (_, retry_req_id, retry_body) =
        drive_until_org_post(&host, &mut restarted, &mut server, retry_started);
    assert_eq!(retry_body, first_body);

    let done = deliver_json(
        &host,
        &mut restarted,
        retry_req_id,
        200,
        &committed_org_response(&retry_body),
    );
    assert_eq!(done["lastWorkflowResult"]["ok"], true, "{done}");
    assert_eq!(
        done["lastWorkflowResult"]["data"]["organizationId"],
        first_org_id
    );
    assert_eq!(
        done["lastWorkflowResult"]["data"]["rootContainerId"],
        first_root_id
    );
    assert_eq!(attempt_count(&host), 0);
    // Early return in `provision_organization` must leave zero candidate rows behind.
    assert_eq!(
        count_rows(&host, r#"SELECT COUNT(*) AS cnt FROM "containers""#),
        0
    );
    assert_eq!(
        count_rows(
            &host,
            r#"SELECT COUNT(*) AS cnt FROM "principal_policy_checkpoints""#
        ),
        0
    );
}

#[test]
fn g4_replaces_precommitted_stale_epoch_attempt_and_replays_409_cleanly() {
    let (mut server, keys, host, _, epoch1_org_id) = setup_interrupted_provision();
    let (tablet, _) = enroll_root(&mut server, &keys);
    let _ = remove_from_a_phone(&mut server, &keys, &tablet);

    host.start_rng_at(5_555_555);
    let mut restarted = reopen(&host);
    let retry_started = start_provision(&host, &mut restarted, "Book club");
    let (s1, req1_id, body1) =
        drive_until_org_post(&host, &mut restarted, &mut server, retry_started);
    assert_eq!(body1["organizationId"], epoch1_org_id);
    // MockAuthServer answers 409 user_key_epoch_stale for epoch 1.
    let after_409 = answer_request(&host, &mut restarted, &mut server, &s1, req1_id);
    let (_, req2_id, body2) = drive_until_org_post(&host, &mut restarted, &mut server, after_409);
    let epoch2_org_id = body2["organizationId"].as_str().unwrap().to_owned();
    assert_ne!(epoch2_org_id, epoch1_org_id);
    assert_eq!(
        body2["initialAdminGroup"]["initialGroupPolicy"]["memberEnvelopes"][0]["userKeyEpoch"],
        2
    );
    assert_eq!(attempt_count(&host), 1);
    assert!(has_attempt(&host, TEST_USER_ID, &epoch2_org_id));

    deliver_created_org(&host, &mut restarted, req2_id, &body2, &epoch2_org_id);
    assert_eq!(attempt_count(&host), 0);
}

#[test]
fn g4_never_resends_precommitted_stale_attempt_when_chain_already_advanced() {
    let (mut server, keys, host, _, epoch1_org_id) = setup_interrupted_provision();
    let (tablet, _) = enroll_root(&mut server, &keys);
    let _ = remove_from_a_phone(&mut server, &keys, &tablet);
    host.start_rng_at(6_666_666);
    let mut restarted = reopen(&host);
    read_device_state(&host, &mut restarted, &mut server, &keys);

    let retry_started = start_provision(&host, &mut restarted, "Book club");
    let (_, post_id, post_body) =
        drive_until_org_post(&host, &mut restarted, &mut server, retry_started);
    let epoch2_org_id = post_body["organizationId"].as_str().unwrap().to_owned();
    assert_ne!(epoch2_org_id, epoch1_org_id);
    assert_eq!(
        post_body["initialAdminGroup"]["initialGroupPolicy"]["memberEnvelopes"][0]["userKeyEpoch"],
        2
    );
    assert_eq!(server.created_organizations.len(), 0);
    assert!(!has_attempt(&host, TEST_USER_ID, &epoch1_org_id));
    assert!(has_attempt(&host, TEST_USER_ID, &epoch2_org_id));

    deliver_created_org(&host, &mut restarted, post_id, &post_body, &epoch2_org_id);
    assert_eq!(attempt_count(&host), 0);
}

#[test]
fn list_user_organizations_clears_ordinary_attempt_and_preserves_replacement_attempt() {
    let (mut server, _, host, _, first_org_id) = setup_interrupted_provision();

    let _ = load_or_save_org_provisioning_attempt(
        &mut HostStoragePort::new(&host),
        &OrganizationProvisioningAttempt {
            replaced_organization_id: "org-purged-old".to_owned(),
            user_id: TEST_USER_ID.to_owned(),
            organization_id: "org-rep-new".to_owned(),
            root_container_id: "root-rep-new".to_owned(),
            identity_bundle_format: 1,
            serialized_artifacts: r#"{"ok":true}"#.to_owned(),
            creation_intent: None,
            created_at: "2026-04-01T00:00:00.000Z".to_owned(),
        },
    )
    .unwrap();

    host.start_rng_at(7_777_777);
    let mut restarted = reopen(&host);
    let list_started = call_ok(
        &host,
        &mut restarted,
        "remoteOrgWorkflow",
        &json!({ "operation": "listUserOrganizations" }),
    );
    let (list_req_id, _, _, _) = first_http(&list_started);
    let listed = deliver_json(
        &host,
        &mut restarted,
        list_req_id,
        200,
        &json!({
            "memberships": [
                { "organizationId": first_org_id, "isPersonalOrganizationOwner": false, "syncPaused": false, "leaveRequestedAt": null },
                { "organizationId": "org-rep-new", "isPersonalOrganizationOwner": true, "syncPaused": false, "leaveRequestedAt": null }
            ],
            "revision": "rev-after-create"
        }),
    );
    assert_eq!(listed["lastWorkflowResult"]["ok"], true, "{listed}");
    assert!(!has_attempt(&host, TEST_USER_ID, &first_org_id));
    assert!(has_attempt_key(&host, "org-purged-old"));

    let deliberate = start_provision(&host, &mut restarted, "Book club");
    let (_, _, second_body) = drive_until_org_post(&host, &mut restarted, &mut server, deliberate);
    assert_ne!(second_body["organizationId"], first_org_id);
}

fn start_direct_create(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    org_id: &str,
    root_id: &str,
    extra: &Value,
) -> (Value, u64, Value) {
    let body = json!({ "userId": "u-1", "organizationId": org_id, "rootContainerId": root_id });
    let mut params = json!({
        "operation": "createOrganization", "userId": "u-1",
        "organizationId": org_id, "rootContainerId": root_id, "requestBody": body,
    });
    for (k, v) in extra.as_object().unwrap() {
        params[k] = v.clone();
    }
    let started = call_ok(host, state, "remoteOrgWorkflow", &params);
    let (req_id, method, url, _) = first_http(&started);
    assert_eq!(method, "POST");
    assert!(url.ends_with("/organizations"));
    (started, req_id, body)
}

#[test]
fn create_organization_workflow_precommits_replacement_and_native_restore_keys() {
    let (host, mut state) = setup_sync(true);

    // 1) Ordinary createOrganization pre-commits under organizationId and clears on 200.
    let ord_org = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    let (_, req_id, ord_body) = start_direct_create(
        &host,
        &mut state,
        ord_org,
        "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        &json!({ "creationIntent": "intent-direct" }),
    );
    assert!(has_attempt_key(&host, ord_org));
    deliver_created_org(&host, &mut state, req_id, &ord_body, ord_org);
    assert_eq!(attempt_count(&host), 0);

    // 2) Purged-org replacement pre-commits under replacesOrganizationId before response and replays.
    let rep_key = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    let rep_org = "11111111-1111-4111-8111-111111111111";
    let (_, rep_req_id, _) = start_direct_create(
        &host,
        &mut state,
        rep_org,
        "22222222-2222-4222-8222-222222222222",
        &json!({ "replacesOrganizationId": rep_key }),
    );
    assert!(has_attempt_key(&host, rep_key));
    assert!(has_attempt(&host, "u-1", rep_org));
    let rep_503 = deliver_json(
        &host,
        &mut state,
        rep_req_id,
        503,
        &json!({ "error": "unavailable" }),
    );
    assert_eq!(rep_503["lastWorkflowResult"]["ok"], false);
    assert!(has_attempt_key(&host, rep_key));
    let (rep_retry, retry_req_id, _) = start_direct_create(
        &host,
        &mut state,
        "33333333-3333-4333-8333-333333333333",
        "44444444-4444-4444-8444-444444444444",
        &json!({ "replacesOrganizationId": rep_key }),
    );
    assert_eq!(
        decode_send_http_body(&rep_retry, retry_req_id)["organizationId"],
        rep_org
    );
    let _ = deliver_json(
        &host,
        &mut state,
        retry_req_id,
        503,
        &json!({ "error": "unavailable" }),
    );

    // 3) Native subscription restore pre-commits under its restore key and stays until finalized.
    #[cfg(feature = "billing")]
    {
        let r_org = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
        let (_, r_req_id, r_body) = start_direct_create(
            &host,
            &mut state,
            r_org,
            "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
            &json!({ "nativeSubscriptionRestore": true }),
        );
        assert!(has_attempt_key(&host, "native-subscription-restore:u-1"));
        deliver_created_org(&host, &mut state, r_req_id, &r_body, r_org);
        assert!(has_attempt_key(&host, "native-subscription-restore:u-1"));
    }
}
