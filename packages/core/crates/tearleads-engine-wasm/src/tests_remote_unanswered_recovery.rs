//! Seed-phrase recovery whose `PUT /auth/device-state` or post-commit login is
//! interrupted, or whose `PUT /auth/device-state` is clearly refused.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_pending_personal_org_rotation,
};
use tearleads_core::identity::{derive_identity_key_pairs, read_seed_phrase};
use tearleads_core::keying::base64::encode_canonical_base64;

use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests_remote_auth_edge::VALID_TEST_PHRASE;
use crate::tests_remote_auth_ops::{call_ok, deliver_json};
use crate::tests_remote_pairing_fixtures::{
    MockAuthServer, RootKeys, TEST_USER_ID, answer_request, drive_workflow, enroll_root,
    serve_request, setup_host, start_sync,
};
use crate::tests_remote_pairing_recovery::CLAIM_TOKEN;
use crate::tests_remote_unanswered_enrollment::{
    ENROLL_ORIGIN, active_chain_device_ids, advance_to_device_state_put, deliver_network_drop,
    read_enrollment,
};
use crate::tests_remote_unanswered_rotation::pending;

fn phrase_root_keys() -> RootKeys {
    let parsed = read_seed_phrase(VALID_TEST_PHRASE).unwrap();
    let derived = derive_identity_key_pairs(&parsed.entropy).unwrap();
    RootKeys {
        verify: encode_canonical_base64(&derived.signing_public_key),
        sign: encode_canonical_base64(&derived.signing_secret_key),
        encap: encode_canonical_base64(&derived.encapsulation_public_key),
        decap: encode_canonical_base64(&derived.encapsulation_secret_key),
    }
}

fn read_rotation_marker(host: &NativeCallbackHost) -> Option<i64> {
    let mut storage = HostStoragePort::new(host);
    get_pending_personal_org_rotation(&mut storage, ENROLL_ORIGIN, TEST_USER_ID).unwrap()
}

fn start_recovery(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    remove_other_devices: bool,
) -> Value {
    call_ok(
        host,
        state,
        "remoteAuthWorkflow",
        &json!({
            "operation": "recoverWithSeedPhrase",
            "seedPhrase": VALID_TEST_PHRASE,
            "label": "Recovered Laptop",
            "removeOtherDevices": remove_other_devices,
            "claimToken": CLAIM_TOKEN,
        }),
    )
}

fn reopen_fresh(host: &NativeCallbackHost) -> WasmEngineState {
    let mut state = WasmEngineState::new();
    start_sync(host, &mut state, TEST_USER_ID, "dev-test", false);
    state
}

#[test]
fn a_recovery_whose_answer_is_lost_after_server_commit_adopts_without_a_second_device() {
    let keys = phrase_root_keys();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let _phone = enroll_root(&mut server, &keys);
    let (host, mut state) = setup_host(TEST_USER_ID, false);
    host.start_rng_at(5_000_000);

    let started = start_recovery(&host, &mut state, false);
    let (at_put, put_req) =
        advance_to_device_state_put(&host, &mut state, &mut server, started, true);
    let pending_row = read_enrollment(&host).expect("pending keys stored before PUT");
    assert_eq!(pending_row.status, DeviceEnrollmentStatus::Pending);
    assert_eq!(read_rotation_marker(&host), None);

    let (code, _) = serve_request(&mut server, &at_put, put_req.id);
    assert_eq!(code, 200);
    let links_after_commit = server.links.len();
    assert_eq!(active_chain_device_ids(&server).len(), 2);

    // Close app before any answer arrives, reopen with fresh RNG, and retry recovery.
    state = reopen_fresh(&host);
    host.start_rng_at(55_000_000);
    let retry = start_recovery(&host, &mut state, false);
    let done = drive_workflow(&host, &mut state, &mut server, retry);
    assert_eq!(done["lastWorkflowResult"]["ok"], true, "{done}");
    assert_eq!(server.links.len(), links_after_commit);
    assert_eq!(active_chain_device_ids(&server).len(), 2);
    let enrolled = read_enrollment(&host).unwrap();
    assert_eq!(enrolled.status, DeviceEnrollmentStatus::Enrolled);
    assert_eq!(enrolled.device_id, pending_row.device_id);
}

#[test]
fn a_recovery_that_fails_during_device_login_keeps_pending_keys_and_adopts_on_retry() {
    for fail_with_401 in [true, false] {
        let keys = phrase_root_keys();
        let mut server = MockAuthServer::new(TEST_USER_ID);
        let _phone = enroll_root(&mut server, &keys);
        let (host, mut state) = setup_host(TEST_USER_ID, false);
        host.start_rng_at(7_000_000);

        let started = start_recovery(&host, &mut state, false);
        let (at_put, put_req) =
            advance_to_device_state_put(&host, &mut state, &mut server, started, true);
        let pending_id = read_enrollment(&host).unwrap().device_id;
        let mut cur = answer_request(&host, &mut state, &mut server, &at_put, put_req.id);
        let links_after_commit = server.links.len();

        // Advance to POST /auth/verify for the new device login, then fail it.
        let verify_req = loop {
            let req = pending(&cur).expect("expected post-PUT login request");
            if req.method == "POST" && req.url.ends_with("/auth/verify") {
                break req;
            }
            cur = answer_request(&host, &mut state, &mut server, &cur, req.id);
        };
        let failed = if fail_with_401 {
            deliver_json(
                &host,
                &mut state,
                verify_req.id,
                401,
                &json!({ "error": "unauthorized" }),
            )
        } else {
            deliver_network_drop(&host, &mut state, verify_req.id)
        };
        // Drive the best-effort root logout after device-login failure.
        let ended = drive_workflow(&host, &mut state, &mut server, failed);
        assert_eq!(ended["lastWorkflowResult"]["ok"], false, "{ended}");

        // PUT /auth/device-state already succeeded (200 OK), so pending keys MUST remain!
        assert_eq!(
            read_enrollment(&host).map(|r| (r.status, r.device_id)),
            Some((DeviceEnrollmentStatus::Pending, pending_id.clone()))
        );

        let retry = start_recovery(&host, &mut state, false);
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
fn a_recovery_clearly_refused_on_put_erases_pending_keys_and_rotation_marker() {
    for remove_other_devices in [false, true] {
        let keys = phrase_root_keys();
        let mut server = MockAuthServer::new(TEST_USER_ID);
        let _phone = enroll_root(&mut server, &keys);
        let (host, mut state) = setup_host(TEST_USER_ID, false);
        host.start_rng_at(9_000_000);

        let started = start_recovery(&host, &mut state, remove_other_devices);
        let (_at_put, put_req) =
            advance_to_device_state_put(&host, &mut state, &mut server, started, true);
        assert_eq!(
            read_enrollment(&host).map(|r| r.status),
            Some(DeviceEnrollmentStatus::Pending)
        );
        assert_eq!(
            read_rotation_marker(&host).is_some(),
            remove_other_devices,
            "rotation marker matches removeOtherDevices={remove_other_devices}"
        );

        let refused = deliver_json(
            &host,
            &mut state,
            put_req.id,
            403,
            &json!({ "error": "refused" }),
        );
        let ended = drive_workflow(&host, &mut state, &mut server, refused);
        assert_eq!(ended["lastWorkflowResult"]["ok"], false, "{ended}");
        assert_eq!(read_enrollment(&host), None);
        assert_eq!(read_rotation_marker(&host), None);
    }
}

#[test]
fn a_recovery_removing_other_devices_commits_pending_keys_and_rotation_marker_before_put() {
    let keys = phrase_root_keys();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let _phone = enroll_root(&mut server, &keys);
    let (host, mut state) = setup_host(TEST_USER_ID, false);
    host.start_rng_at(11_000_000);

    let started = start_recovery(&host, &mut state, true);
    let (at_put, put_req) =
        advance_to_device_state_put(&host, &mut state, &mut server, started, true);
    let pending_id = read_enrollment(&host).unwrap().device_id;
    assert_eq!(read_rotation_marker(&host), Some(2));

    let (code, _) = serve_request(&mut server, &at_put, put_req.id);
    assert_eq!(code, 200);
    let links_after_commit = server.links.len();
    assert_eq!(active_chain_device_ids(&server), vec![pending_id.clone()]);

    state = reopen_fresh(&host);
    host.start_rng_at(77_000_000);
    let retry = start_recovery(&host, &mut state, true);
    let done = drive_workflow(&host, &mut state, &mut server, retry);
    assert_eq!(done["lastWorkflowResult"]["ok"], true, "{done}");
    assert_eq!(server.links.len(), links_after_commit);
    assert_eq!(active_chain_device_ids(&server), vec![pending_id.clone()]);
    let enrolled = read_enrollment(&host).unwrap();
    assert_eq!(enrolled.status, DeviceEnrollmentStatus::Enrolled);
    assert_eq!(enrolled.device_id, pending_id);
    assert_eq!(read_rotation_marker(&host), Some(2));
}

#[test]
fn a_recovery_refused_on_put_restores_prior_enrolled_device() {
    let keys = phrase_root_keys();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let (host, _enrolled_state) = enroll_root(&mut server, &keys);
    let prior_enrolled = read_enrollment(&host).unwrap();
    assert_eq!(prior_enrolled.status, DeviceEnrollmentStatus::Enrolled);

    // Reopen without an active session to run recovery replacing the local device.
    let mut state = reopen_fresh(&host);
    let started = start_recovery(&host, &mut state, true);
    let (_at_put, put_req) =
        advance_to_device_state_put(&host, &mut state, &mut server, started, false);
    let pending_row = read_enrollment(&host).unwrap();
    assert_eq!(pending_row.status, DeviceEnrollmentStatus::Pending);
    assert_ne!(pending_row.device_id, prior_enrolled.device_id);
    assert_eq!(read_rotation_marker(&host), Some(2));

    let refused = deliver_json(
        &host,
        &mut state,
        put_req.id,
        403,
        &json!({ "error": "refused" }),
    );
    let ended = drive_workflow(&host, &mut state, &mut server, refused);
    assert_eq!(ended["lastWorkflowResult"]["ok"], false, "{ended}");
    assert_eq!(read_enrollment(&host), Some(prior_enrolled));
    assert_eq!(read_rotation_marker(&host), None);
}

#[test]
fn a_recovery_retries_cleanly_after_pre_arrival_drop_503_and_409_conflict() {
    let keys = phrase_root_keys();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let _phone = enroll_root(&mut server, &keys);
    let (host, mut state) = setup_host(TEST_USER_ID, false);
    host.start_rng_at(13_000_000);

    // 1) Pre-arrival drop (app closed before PUT reaches server): restart reuses stored keys.
    let started = start_recovery(&host, &mut state, false);
    let _ = advance_to_device_state_put(&host, &mut state, &mut server, started, true);
    let pending_id = read_enrollment(&host).unwrap().device_id;
    assert_eq!(active_chain_device_ids(&server).len(), 1);

    state = reopen_fresh(&host);
    host.start_rng_at(88_000_000);

    // 2) Next try hits 503 on PUT -> keeps Pending row with the same device_id.
    let retry_503 = start_recovery(&host, &mut state, false);
    let (_at_put, put_req) =
        advance_to_device_state_put(&host, &mut state, &mut server, retry_503, false);
    let failed_503 = deliver_json(
        &host,
        &mut state,
        put_req.id,
        503,
        &json!({ "error": "unavailable" }),
    );
    let ended_503 = drive_workflow(&host, &mut state, &mut server, failed_503);
    assert_eq!(ended_503["lastWorkflowResult"]["ok"], false, "{ended_503}");
    assert_eq!(
        read_enrollment(&host).map(|r| (r.status, r.device_id)),
        Some((DeviceEnrollmentStatus::Pending, pending_id.clone()))
    );

    // 3) Next try hits 409 conflict on attempt 1, retries within the same run, and enrolls.
    let retry_409 = start_recovery(&host, &mut state, false);
    let (_at_put2, put_req2) =
        advance_to_device_state_put(&host, &mut state, &mut server, retry_409, false);
    let conflict = deliver_json(
        &host,
        &mut state,
        put_req2.id,
        409,
        &json!({ "code": "user_device_state_conflict", "error": "conflict" }),
    );
    let done = drive_workflow(&host, &mut state, &mut server, conflict);
    assert_eq!(done["lastWorkflowResult"]["ok"], true, "{done}");
    assert_eq!(active_chain_device_ids(&server).len(), 2);
    let enrolled = read_enrollment(&host).unwrap();
    assert_eq!(enrolled.status, DeviceEnrollmentStatus::Enrolled);
    assert_eq!(enrolled.device_id, pending_id);
}

#[test]
fn a_refused_remove_others_on_an_already_active_pending_device_reverts_rejected_epoch_secret() {
    let keys = phrase_root_keys();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let _phone = enroll_root(&mut server, &keys);
    let (host, mut state) = setup_host(TEST_USER_ID, false);
    host.start_rng_at(15_000_000);

    // First recovery commits the new device to the chain, then loses the answer.
    let started = start_recovery(&host, &mut state, false);
    let (at_put, put_req) =
        advance_to_device_state_put(&host, &mut state, &mut server, started, true);
    let (code, _) = serve_request(&mut server, &at_put, put_req.id);
    assert_eq!(code, 200);
    let prior_pending = read_enrollment(&host).unwrap();
    assert_eq!(prior_pending.status, DeviceEnrollmentStatus::Pending);

    // Restart and retry with removeOtherDevices=true; PUT only removes the old
    // device (adds_pending_device=false) and opens epoch 2, then gets 403.
    state = reopen_fresh(&host);
    let retry = start_recovery(&host, &mut state, true);
    let (_at_put2, put_req2) =
        advance_to_device_state_put(&host, &mut state, &mut server, retry, false);
    assert_ne!(
        read_enrollment(&host).unwrap().key_epoch_secrets,
        prior_pending.key_epoch_secrets
    );
    assert_eq!(read_rotation_marker(&host), Some(2));

    let refused = deliver_json(
        &host,
        &mut state,
        put_req2.id,
        403,
        &json!({ "error": "forbidden" }),
    );
    let ended = drive_workflow(&host, &mut state, &mut server, refused);
    assert_eq!(ended["lastWorkflowResult"]["ok"], false, "{ended}");
    assert_eq!(read_enrollment(&host), Some(prior_pending));
    assert_eq!(read_rotation_marker(&host), None);
}
