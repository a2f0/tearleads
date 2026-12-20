//! Device enrollment whose `PUT /auth/device-state` answer is lost, conflicts,
//! or is clearly refused by the server.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::{Cell, RefCell};

use serde_json::{Value, json};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, get_user_device_enrollment,
};
use tearleads_client::repos::identity_pins::{
    get_trusted_user_identity_pin, get_user_device_chain_checkpoint,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_engine::sync::hex_lower;

use crate::commands::dispatch_engine_command_with_state;
use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::test_host::{FaultySqlHost, NativeCallbackHost};
use crate::tests_remote_auth_ops::{call_ok, deliver_json};
use crate::tests_remote_pairing_fixtures::{
    MockAuthServer, RootKeys, TEST_USER_ID, answer_request, drive_workflow, enroll_root,
    serve_request, setup_host, start_sync,
};
use crate::tests_remote_unanswered_rotation::{Request, pending};

pub(crate) const ENROLL_ORIGIN: &str = "https://api.tearleads.test";

pub(crate) fn read_enrollment(host: &NativeCallbackHost) -> Option<UserDeviceEnrollment> {
    let mut storage = HostStoragePort::new(host);
    get_user_device_enrollment(&mut storage, ENROLL_ORIGIN, TEST_USER_ID).unwrap()
}

pub(crate) fn deliver_network_drop(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    request_id: u64,
) -> Value {
    call_ok(
        host,
        state,
        "syncDeliverHttpError",
        &json!({ "requestId": request_id, "message": "connection reset" }),
    )
}

pub(crate) fn active_chain_device_ids(server: &MockAuthServer) -> Vec<String> {
    server
        .links
        .last()
        .and_then(|link| link["state"]["devices"].as_array())
        .map(|devices| {
            devices
                .iter()
                .filter_map(|d| d["deviceId"].as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default()
}

pub(crate) fn start_enroll(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    keys: &RootKeys,
) -> Value {
    call_ok(
        host,
        state,
        "remoteAuthWorkflow",
        &json!({
            "operation": "enrollDevice",
            "userId": TEST_USER_ID,
            "signingPublicKeyBase64": keys.verify,
            "signingSecretKeyBase64": keys.sign,
            "recoveryPublicKeyBase64": keys.encap,
            "recoverySecretKeyBase64": keys.decap,
            "label": "Laptop",
        }),
    )
}

pub(crate) fn advance_to_device_state_put(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    server: &mut MockAuthServer,
    mut status: Value,
    expect_none_before_put: bool,
) -> (Value, Request) {
    for _ in 0..16 {
        let req = pending(&status).expect("expected pending HTTP request");
        if req.method == "PUT" && req.url.ends_with("/auth/device-state") {
            return (status, req);
        }
        if expect_none_before_put {
            assert_eq!(
                read_enrollment(host),
                None,
                "pending row stored before {}",
                req.url
            );
        }
        status = answer_request(host, state, server, &status, req.id);
    }
    panic!("PUT /auth/device-state was never sent");
}

fn fresh_second_install(server: &mut MockAuthServer) -> (NativeCallbackHost, WasmEngineState) {
    let (host, state) = setup_host(TEST_USER_ID, true);
    host.start_rng_at(1 + server.installs * 1_000_000);
    server.installs += 1;
    (host, state)
}

fn reopen_unrolled(host: &NativeCallbackHost) -> WasmEngineState {
    let mut state = WasmEngineState::new();
    start_sync(host, &mut state, TEST_USER_ID, "dev-test", true);
    state
}

#[test]
fn an_enrollment_stores_pending_keys_before_put_and_replays_cleanly() {
    let keys = RootKeys::new();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let _phone = enroll_root(&mut server, &keys);
    let (host, mut state) = fresh_second_install(&mut server);

    let started = start_enroll(&host, &mut state, &keys);
    let (at_put, put_req) =
        advance_to_device_state_put(&host, &mut state, &mut server, started, true);
    let pending_row = read_enrollment(&host).expect("pending row committed before PUT");
    assert_eq!(pending_row.status, DeviceEnrollmentStatus::Pending);
    assert_ne!(pending_row.signing_private_key, "");
    assert_ne!(pending_row.encapsulation_secret_key, "");
    let mut storage = HostStoragePort::new(&host);
    let sign_fp = hex_lower(&sha256_bytes(
        &decode_canonical_base64(&keys.verify).unwrap(),
    ));
    let rec_fp = hex_lower(&sha256_bytes(
        &decode_canonical_base64(&keys.encap).unwrap(),
    ));
    assert!(
        get_trusted_user_identity_pin(&mut storage, ENROLL_ORIGIN, TEST_USER_ID)
            .unwrap()
            .is_none(),
        "only the pending enrollment row should be pre-committed"
    );
    assert!(
        get_user_device_chain_checkpoint(
            &mut storage,
            ENROLL_ORIGIN,
            TEST_USER_ID,
            &sign_fp,
            &rec_fp
        )
        .unwrap()
        .is_none(),
        "only the pending enrollment row should be pre-committed"
    );

    let done = answer_request(&host, &mut state, &mut server, &at_put, put_req.id);
    assert!(pending(&done).is_none(), "{done}");
    assert_eq!(done["lastWorkflowResult"]["ok"], true, "{done}");
    let enrolled = read_enrollment(&host).unwrap();
    assert_eq!(enrolled.status, DeviceEnrollmentStatus::Enrolled);
    assert_eq!(enrolled.device_id, pending_row.device_id);
    assert_eq!(active_chain_device_ids(&server).len(), 2);
}

#[test]
fn an_enrollment_that_hits_409_conflict_retries_with_the_same_device_keys() {
    let keys = RootKeys::new();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let _phone = enroll_root(&mut server, &keys);
    let (host, mut state) = fresh_second_install(&mut server);

    let started = start_enroll(&host, &mut state, &keys);
    let (_at_put, put_req) =
        advance_to_device_state_put(&host, &mut state, &mut server, started, true);
    let pending_id = read_enrollment(&host).unwrap().device_id;

    let conflict = deliver_json(
        &host,
        &mut state,
        put_req.id,
        409,
        &json!({ "code": "user_device_state_conflict", "error": "conflict" }),
    );
    let done = drive_workflow(&host, &mut state, &mut server, conflict);
    assert_eq!(done["lastWorkflowResult"]["ok"], true, "{done}");
    let enrolled = read_enrollment(&host).unwrap();
    assert_eq!(enrolled.status, DeviceEnrollmentStatus::Enrolled);
    assert_eq!(enrolled.device_id, pending_id);
    assert_eq!(active_chain_device_ids(&server).len(), 2);
}

#[test]
fn an_enrollment_whose_answer_is_lost_after_server_commit_adopts_without_a_second_device() {
    for close_before_error in [true, false] {
        let keys = RootKeys::new();
        let mut server = MockAuthServer::new(TEST_USER_ID);
        let _phone = enroll_root(&mut server, &keys);
        let (host, mut state) = fresh_second_install(&mut server);

        let started = start_enroll(&host, &mut state, &keys);
        let (at_put, put_req) =
            advance_to_device_state_put(&host, &mut state, &mut server, started, true);
        let pending_id = read_enrollment(&host).unwrap().device_id;
        let (code, _) = serve_request(&mut server, &at_put, put_req.id);
        assert_eq!(code, 200);
        let links_after_commit = server.links.len();
        assert_eq!(active_chain_device_ids(&server).len(), 2);

        if close_before_error {
            state = reopen_unrolled(&host);
        } else {
            let failed = deliver_network_drop(&host, &mut state, put_req.id);
            assert_eq!(failed["lastWorkflowResult"]["ok"], false, "{failed}");
        }
        assert_eq!(
            read_enrollment(&host).map(|r| (r.status, r.device_id)),
            Some((DeviceEnrollmentStatus::Pending, pending_id.clone()))
        );

        let retry = start_enroll(&host, &mut state, &keys);
        let done = drive_workflow(&host, &mut state, &mut server, retry);
        assert_eq!(done["lastWorkflowResult"]["ok"], true, "{done}");
        assert_eq!(server.links.len(), links_after_commit);
        assert_eq!(active_chain_device_ids(&server).len(), 2);
        let enrolled = read_enrollment(&host).unwrap();
        assert_eq!(enrolled.status, DeviceEnrollmentStatus::Enrolled);
        assert_eq!(enrolled.device_id, pending_id);
    }
}

#[test]
fn an_enrollment_whose_put_never_arrived_reuses_stored_keys_on_restart() {
    let keys = RootKeys::new();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let _phone = enroll_root(&mut server, &keys);
    let (host, mut state) = fresh_second_install(&mut server);

    let started = start_enroll(&host, &mut state, &keys);
    let _ = advance_to_device_state_put(&host, &mut state, &mut server, started, true);
    let pending_id = read_enrollment(&host).unwrap().device_id;
    assert_eq!(active_chain_device_ids(&server).len(), 1);

    state = reopen_unrolled(&host);
    // Advance host RNG so a bug generating new keys would produce a different device_id.
    host.start_rng_at(99_000_000);
    let retry = start_enroll(&host, &mut state, &keys);
    let done = drive_workflow(&host, &mut state, &mut server, retry);
    assert_eq!(done["lastWorkflowResult"]["ok"], true, "{done}");
    assert_eq!(active_chain_device_ids(&server).len(), 2);
    let enrolled = read_enrollment(&host).unwrap();
    assert_eq!(enrolled.status, DeviceEnrollmentStatus::Enrolled);
    assert_eq!(enrolled.device_id, pending_id);
}

#[test]
fn an_enrollment_clearly_refused_by_server_erases_pending_keys() {
    for status_code in [400_u16, 403] {
        let keys = RootKeys::new();
        let mut server = MockAuthServer::new(TEST_USER_ID);
        let _phone = enroll_root(&mut server, &keys);
        let (host, mut state) = fresh_second_install(&mut server);

        let started = start_enroll(&host, &mut state, &keys);
        let (_at_put, put_req) =
            advance_to_device_state_put(&host, &mut state, &mut server, started, true);
        assert!(read_enrollment(&host).is_some());

        let refused = deliver_json(
            &host,
            &mut state,
            put_req.id,
            status_code,
            &json!({ "error": "refused" }),
        );
        assert_eq!(refused["lastWorkflowResult"]["ok"], false, "{refused}");
        assert_eq!(
            read_enrollment(&host),
            None,
            "HTTP {status_code} refusal must erase pending keys"
        );
    }

    // Three consecutive 409 conflicts also prove the server never committed.
    let keys = RootKeys::new();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let _phone = enroll_root(&mut server, &keys);
    let (host, mut state) = fresh_second_install(&mut server);
    let mut cur = start_enroll(&host, &mut state, &keys);
    for attempt in 0..3 {
        let (_at_put, put_req) =
            advance_to_device_state_put(&host, &mut state, &mut server, cur, attempt == 0);
        cur = deliver_json(
            &host,
            &mut state,
            put_req.id,
            409,
            &json!({ "code": "user_device_state_conflict", "error": "conflict" }),
        );
    }
    assert_eq!(cur["lastWorkflowResult"]["ok"], false, "{cur}");
    assert_eq!(read_enrollment(&host), None);
}

#[test]
fn an_enrollment_with_503_keeps_pending_keys_and_previously_interrupted_refusal_erases_them() {
    let keys = RootKeys::new();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let _phone = enroll_root(&mut server, &keys);
    let (host, mut state) = fresh_second_install(&mut server);

    let started = start_enroll(&host, &mut state, &keys);
    let (_at_put, put_req) =
        advance_to_device_state_put(&host, &mut state, &mut server, started, true);
    let pending_id = read_enrollment(&host).unwrap().device_id;

    let ambiguous = deliver_json(
        &host,
        &mut state,
        put_req.id,
        503,
        &json!({ "error": "unavailable" }),
    );
    assert_eq!(ambiguous["lastWorkflowResult"]["ok"], false, "{ambiguous}");
    assert_eq!(
        read_enrollment(&host).map(|r| (r.status, r.device_id)),
        Some((DeviceEnrollmentStatus::Pending, pending_id))
    );

    // Retry reaches the server, confirms the device is not on the chain, and
    // receives a clear 403 refusal -> the previously stored pending keys are erased.
    let retry = start_enroll(&host, &mut state, &keys);
    let (_at_put2, put_req2) =
        advance_to_device_state_put(&host, &mut state, &mut server, retry, false);
    let refused = deliver_json(
        &host,
        &mut state,
        put_req2.id,
        403,
        &json!({ "error": "forbidden" }),
    );
    assert_eq!(refused["lastWorkflowResult"]["ok"], false, "{refused}");
    assert_eq!(read_enrollment(&host), None);
}

#[test]
fn a_refused_re_enrollment_restores_the_prior_removed_row_without_keys() {
    let keys = RootKeys::new();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let (phone_host, mut phone_state) = enroll_root(&mut server, &keys);
    let (laptop_host, mut laptop_state) = enroll_root(&mut server, &keys);
    let laptop_id = read_enrollment(&laptop_host).unwrap().device_id;

    // Phone removes laptop, then laptop syncs its own removal so its local row is Removed.
    let remove = call_ok(
        &phone_host,
        &mut phone_state,
        "remoteAuthWorkflow",
        &json!({
            "operation": "removeDevice",
            "userId": TEST_USER_ID,
            "rootSigningPublicKeyBase64": keys.verify,
            "rootRecoveryPublicKeyBase64": keys.encap,
            "targetDeviceId": laptop_id,
            "actor": { "kind": "enrolledDevice" },
        }),
    );
    let removed = drive_workflow(&phone_host, &mut phone_state, &mut server, remove);
    assert_eq!(removed["lastWorkflowResult"]["ok"], true, "{removed}");
    let sync_removed = start_enroll(&laptop_host, &mut laptop_state, &keys);
    let sync_done = drive_workflow(&laptop_host, &mut laptop_state, &mut server, sync_removed);
    assert_eq!(
        sync_done["lastWorkflowResult"]["data"]["outcome"],
        "removed"
    );
    let prior_removed = read_enrollment(&laptop_host).unwrap();
    assert_eq!(prior_removed.status, DeviceEnrollmentStatus::Removed);

    // Re-enrolling fails with 403 -> candidate keys erased, prior Removed row restored.
    let retry = start_enroll(&laptop_host, &mut laptop_state, &keys);
    let (_at_put, put_req) =
        advance_to_device_state_put(&laptop_host, &mut laptop_state, &mut server, retry, false);
    assert_eq!(
        read_enrollment(&laptop_host).unwrap().status,
        DeviceEnrollmentStatus::Pending
    );
    let refused = deliver_json(
        &laptop_host,
        &mut laptop_state,
        put_req.id,
        403,
        &json!({ "error": "refused" }),
    );
    assert_eq!(refused["lastWorkflowResult"]["ok"], false, "{refused}");
    let restored = read_enrollment(&laptop_host).unwrap();
    assert_eq!(restored, prior_removed);
    assert_eq!(restored.signing_private_key, "");
    assert_eq!(restored.encapsulation_secret_key, "");
}

#[test]
fn storage_failure_during_precommit_refuses_to_send_device_state_put() {
    let keys = RootKeys::new();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let _phone = enroll_root(&mut server, &keys);
    let (inner, mut state) = fresh_second_install(&mut server);
    let host = FaultySqlHost {
        inner,
        fail_matching: Cell::new(Some("SAVEPOINT precommit_device_enrollment")),
        statements: RefCell::new(Vec::new()),
        locks_per_statement: Cell::new(false),
    };
    let call = |state: &mut WasmEngineState, method: &str, params: &Value| -> Value {
        let req = serde_json::to_vec(&json!({ "method": method, "params": params })).unwrap();
        let resp = dispatch_engine_command_with_state(&host, state, &req);
        let val: Value = serde_json::from_slice(&resp).unwrap();
        assert_eq!(val["ok"], true, "expected {method} ok, got {val}");
        val["result"].clone()
    };

    let mut status = call(
        &mut state,
        "remoteAuthWorkflow",
        &json!({
            "operation": "enrollDevice",
            "userId": TEST_USER_ID,
            "signingPublicKeyBase64": keys.verify,
            "signingSecretKeyBase64": keys.sign,
            "recoveryPublicKeyBase64": keys.encap,
            "recoverySecretKeyBase64": keys.decap,
            "label": "Laptop",
        }),
    );
    for _ in 0..8 {
        let Some(req) = pending(&status) else {
            break;
        };
        assert_ne!(
            req.method, "PUT",
            "PUT /auth/device-state must not leave after precommit storage failure"
        );
        let (code, body) = serve_request(&mut server, &status, req.id);
        let encoded = serde_json::to_string(&body).unwrap();
        status = call(
            &mut state,
            "syncDeliverHttpResponse",
            &json!({ "requestId": req.id, "status": code, "headers": [], "body": encoded }),
        );
    }
    assert!(pending(&status).is_none(), "{status}");
    assert_eq!(status["lastWorkflowResult"]["ok"], false, "{status}");
    assert_eq!(read_enrollment(&host.inner), None);
    assert_eq!(active_chain_device_ids(&server).len(), 1);
}
