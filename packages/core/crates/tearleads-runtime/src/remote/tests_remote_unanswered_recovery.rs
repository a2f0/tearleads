//! Seed-phrase recovery whose `PUT /auth/device-state` or post-commit login is
//! interrupted, or whose `PUT /auth/device-state` is clearly refused.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::Value;
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, get_pending_personal_org_rotation,
};
use tearleads_core::identity::{derive_identity_key_pairs, read_seed_phrase};
use tearleads_core::keying::base64::encode_canonical_base64;

use crate::auth::tests_remote_auth_edge::VALID_TEST_PHRASE;
use crate::auth::tests_remote_pairing_fixtures::{
    MockAuthServer, RootKeys, TEST_USER_ID, answer_request, drive_workflow_proto, enroll_root,
    setup_host, start_sync,
};
use crate::auth::tests_remote_pairing_recovery::CLAIM_TOKEN;
use crate::auth::tests_remote_unanswered_enrollment::{
    AddingInstall, ENROLL_ORIGIN, deliver_network_drop, read_enrollment,
};
use crate::host_bridge::HostStoragePort;
use crate::org::tests_remote_unanswered_rotation::{Request, pending};
use crate::session_state::WasmEngineState;
use crate::test_host::{NativeCallbackHost, last_remote_workflow_result};

/// The root keys that [`VALID_TEST_PHRASE`] recovers.
pub(crate) fn phrase_root_keys() -> RootKeys {
    let parsed = read_seed_phrase(VALID_TEST_PHRASE).unwrap();
    let derived = derive_identity_key_pairs(&parsed.entropy).unwrap();
    RootKeys {
        verify: encode_canonical_base64(&derived.signing_public_key),
        sign: encode_canonical_base64(&derived.signing_secret_key),
        encap: encode_canonical_base64(&derived.encapsulation_public_key),
        decap: encode_canonical_base64(&derived.encapsulation_secret_key),
    }
}

/// An install that recovers the account of a phone.
fn recovering_install(seed: u64) -> AddingInstall {
    let keys = phrase_root_keys();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let _phone = enroll_root(&mut server, &keys);
    let (host, state) = setup_host(TEST_USER_ID, false);
    host.start_rng_at(seed);
    AddingInstall {
        server,
        host,
        state,
    }
}

/// An install enrolled with the root keys on `server`, and its stored device.
fn enrolled_install(mut server: MockAuthServer) -> (AddingInstall, UserDeviceEnrollment) {
    let (host, state) = enroll_root(&mut server, &phrase_root_keys());
    let enrolled = read_enrollment(&host).unwrap();
    assert_eq!(enrolled.status, DeviceEnrollmentStatus::Enrolled);
    let install = AddingInstall {
        server,
        host,
        state,
    };
    (install, enrolled)
}

impl AddingInstall {
    fn recover(&mut self, remove_other_devices: bool) -> Value {
        start_recovery(&self.host, &mut self.state, remove_other_devices)
    }

    /// Starts a recovery, up to the request that adds the device.
    fn recover_to_put(
        &mut self,
        remove_other_devices: bool,
        is_first_try: bool,
    ) -> (Value, Request) {
        let started = self.recover(remove_other_devices);
        self.advance_to_put(started, is_first_try)
    }

    /// The app closes and opens again, signed out.
    fn reopen_signed_out(&mut self) {
        self.state = WasmEngineState::new();
        start_sync(&self.host, &mut self.state, TEST_USER_ID, "dev-test", false);
    }

    /// Goes on until the new device signs in.
    fn advance_to_verify(&mut self, mut status: Value) -> Request {
        let Self {
            server,
            host,
            state,
        } = self;
        loop {
            let request = pending(&status).expect("a request of the sign-in");
            if request.method == "POST" && request.url.ends_with("/auth/verify") {
                return request;
            }
            status = answer_request(host, state, server, &status, request.id);
        }
    }

    /// The app goes offline, which ends the workflow with nothing more to send.
    #[track_caller]
    fn cancel_by_going_offline(&mut self) {
        let offline = crate::test_host::sync_set_online_proto(&self.host, &mut self.state, false);
        assert!(
            crate::test_host::find_send_http_effect(&offline).is_none(),
            "{offline:?}"
        );
    }

    /// The request is refused, which leaves `expected` stored.
    #[track_caller]
    fn refuse_and_expect(
        &mut self,
        request: &Request,
        (status, message): (u16, &str),
        expected: &UserDeviceEnrollment,
    ) {
        let refused = self.refuse(request, status, message);
        self.finish_refused(refused);
        assert_eq!(read_enrollment(&self.host).as_ref(), Some(expected));
    }
}

pub(crate) fn read_rotation_marker(host: &NativeCallbackHost) -> Option<i64> {
    let mut storage = HostStoragePort::new(host);
    get_pending_personal_org_rotation(&mut storage, ENROLL_ORIGIN, TEST_USER_ID).unwrap()
}

pub(crate) fn start_recovery(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    remove_other_devices: bool,
) -> Value {
    let mut req = crate::test_host::auth_op_req(
        tearleads_proto::engine::v1::RemoteAuthWorkflowOperation::RecoverWithSeedPhrase,
    );
    req.seed_phrase = Some(VALID_TEST_PHRASE.to_owned());
    req.label = Some("Recovered Laptop".to_owned());
    req.remove_other_devices = remove_other_devices;
    req.claim_token = Some(CLAIM_TOKEN.to_owned());
    let status = crate::test_host::remote_auth_proto(host, state, &req);
    crate::test_host::proto_status_to_test_json(&status)
}

#[test]
fn a_recovery_whose_answer_is_lost_after_server_commit_adopts_without_a_second_device() {
    let mut install = recovering_install(5_000_000);
    let (at_put, put) = install.recover_to_put(false, true);
    let pending_id = install.device_id();
    install.expect_row(DeviceEnrollmentStatus::Pending, &pending_id);
    assert_eq!(read_rotation_marker(&install.host), None);

    install.serve_unheard(&at_put, &put);
    let links_after_commit = install.server.links.len();
    assert_eq!(install.active_device_ids().len(), 2);

    // Close app before any answer arrives, reopen with fresh RNG, and retry recovery.
    install.reopen_signed_out();
    install.host.start_rng_at(55_000_000);
    let retry = install.recover(false);
    install.finish_enrolled(retry, &pending_id);
    assert_eq!(install.server.links.len(), links_after_commit);
    assert_eq!(install.active_device_ids().len(), 2);
}

#[test]
fn a_recovery_that_fails_during_device_login_keeps_pending_keys_and_adopts_on_retry() {
    for fail_with_401 in [true, false] {
        let mut install = recovering_install(7_000_000);
        let (at_put, put) = install.recover_to_put(false, true);
        let pending_id = install.device_id();
        let AddingInstall {
            server,
            host,
            state,
        } = &mut install;
        let added = answer_request(host, state, server, &at_put, put.id);
        let links_after_commit = server.links.len();

        // Advance to POST /auth/verify for the new device login, then fail it.
        let verify = install.advance_to_verify(added);
        if fail_with_401 {
            let failed = install.refuse(&verify, 401, "unauthorized");
            install.finish_refused(failed);
        } else {
            let AddingInstall {
                server,
                host,
                state,
            } = &mut install;
            let failed = deliver_network_drop(host, state, verify.id);
            let ended = drive_workflow_proto(host, state, server, failed);
            assert!(!last_remote_workflow_result(&ended).ok, "{ended:?}");
        }

        // PUT /auth/device-state already succeeded (200 OK), so pending keys MUST remain!
        install.expect_row(DeviceEnrollmentStatus::Pending, &pending_id);

        let retry = install.recover(false);
        install.finish_enrolled(retry, &pending_id);
        assert_eq!(install.server.links.len(), links_after_commit);
        assert_eq!(install.active_device_ids().len(), 2);
    }
}

#[test]
fn a_recovery_clearly_refused_on_put_erases_pending_keys_and_rotation_marker() {
    for remove_other_devices in [false, true] {
        let mut install = recovering_install(9_000_000);
        let (_, put) = install.recover_to_put(remove_other_devices, true);
        install.expect_row(DeviceEnrollmentStatus::Pending, &install.device_id());
        assert_eq!(
            read_rotation_marker(&install.host).is_some(),
            remove_other_devices,
            "rotation marker matches removeOtherDevices={remove_other_devices}"
        );

        let refused = install.refuse(&put, 403, "refused");
        install.finish_refused(refused);
        assert_eq!(read_enrollment(&install.host), None);
        assert_eq!(read_rotation_marker(&install.host), None);
    }
}

#[test]
fn a_recovery_removing_other_devices_commits_pending_keys_and_rotation_marker_before_put() {
    let mut install = recovering_install(11_000_000);
    let (at_put, put) = install.recover_to_put(true, true);
    let pending_id = install.device_id();
    assert_eq!(read_rotation_marker(&install.host), Some(2));

    install.serve_unheard(&at_put, &put);
    let links_after_commit = install.server.links.len();
    assert_eq!(install.active_device_ids(), [pending_id.as_str()]);

    install.reopen_signed_out();
    install.host.start_rng_at(77_000_000);
    let retry = install.recover(true);
    install.finish_enrolled(retry, &pending_id);
    assert_eq!(install.server.links.len(), links_after_commit);
    assert_eq!(install.active_device_ids(), [pending_id]);
    assert_eq!(read_rotation_marker(&install.host), Some(2));
}

#[test]
fn a_recovery_refused_on_put_restores_prior_enrolled_device() {
    let server = MockAuthServer::new(TEST_USER_ID);
    let (mut install, prior_enrolled) = enrolled_install(server);

    // Reopen without an active session to run recovery replacing the local device.
    install.reopen_signed_out();
    let (_, put) = install.recover_to_put(true, false);
    let pending_id = install.device_id();
    install.expect_row(DeviceEnrollmentStatus::Pending, &pending_id);
    assert_ne!(pending_id, prior_enrolled.device_id);
    assert_eq!(read_rotation_marker(&install.host), Some(2));

    install.refuse_and_expect(&put, (403, "refused"), &prior_enrolled);
    assert_eq!(read_rotation_marker(&install.host), None);
}

#[test]
fn a_recovery_retries_cleanly_after_pre_arrival_drop_503_and_409_conflict() {
    let mut install = recovering_install(13_000_000);

    // 1) Pre-arrival drop (app closed before PUT reaches server): restart reuses stored keys.
    let _ = install.recover_to_put(false, true);
    let pending_id = install.device_id();
    assert_eq!(install.active_device_ids().len(), 1);

    install.reopen_signed_out();
    install.host.start_rng_at(88_000_000);

    // 2) Next try hits 503 on PUT -> keeps Pending row with the same device_id.
    let (_, put) = install.recover_to_put(false, false);
    let failed_503 = install.refuse(&put, 503, "unavailable");
    install.finish_refused(failed_503);
    install.expect_row(DeviceEnrollmentStatus::Pending, &pending_id);

    // 3) Next try hits 409 conflict on attempt 1, retries within the same run, and enrolls.
    let (_, put) = install.recover_to_put(false, false);
    let conflict = install.refuse_as_conflict(&put);
    install.finish_enrolled(conflict, &pending_id);
    assert_eq!(install.active_device_ids().len(), 2);
}

#[test]
fn a_refused_remove_others_on_an_already_active_pending_device_reverts_rejected_epoch_secret() {
    let mut install = recovering_install(15_000_000);

    // First recovery commits the new device to the chain, then loses the answer.
    let (at_put, put) = install.recover_to_put(false, true);
    install.serve_unheard(&at_put, &put);
    let prior_pending = read_enrollment(&install.host).unwrap();
    assert_eq!(prior_pending.status, DeviceEnrollmentStatus::Pending);

    // Restart and retry with removeOtherDevices=true; PUT only removes the old
    // device (adds_pending_device=false) and opens epoch 2, then gets 403.
    install.reopen_signed_out();
    let (_, put) = install.recover_to_put(true, false);
    assert_ne!(
        read_enrollment(&install.host).unwrap().key_epoch_secrets,
        prior_pending.key_epoch_secrets
    );
    assert_eq!(read_rotation_marker(&install.host), Some(2));

    install.refuse_and_expect(&put, (403, "forbidden"), &prior_pending);
    assert_eq!(read_rotation_marker(&install.host), None);
}

#[test]
fn a_reused_pending_row_survives_409_followed_by_non_put_failure() {
    let mut install = recovering_install(17_000_000);

    // Run 1 pre-commits Pending(D1); hold its PUT before it reaches the server.
    let (at_put1, put1) = install.recover_to_put(false, true);
    let prior_pending = read_enrollment(&install.host).unwrap();

    // Run 2 reuses Pending(D1), sends PUT, then Run 1's delayed PUT commits D1
    // on the server and Run 2 receives 409 conflict.
    install.reopen_signed_out();
    let (_, put2) = install.recover_to_put(false, false);
    install.serve_unheard(&at_put1, &put1);
    let conflict = install.refuse_as_conflict(&put2);

    // Run 2 re-reads the chain, adopts now-active D1, and fails POST /auth/verify.
    let verify = install.advance_to_verify(conflict);
    install.refuse_and_expect(&verify, (401, "unauthorized"), &prior_pending);
}

#[test]
fn a_reused_pending_row_survives_409_then_refused_remove_others_put() {
    let mut install = recovering_install(19_000_000);

    // Run 1 (removeOtherDevices=false) pre-commits Pending(D1); hold its PUT.
    let (at_put1, put1) = install.recover_to_put(false, true);
    let prior_pending = read_enrollment(&install.host).unwrap();

    // Run 2 (removeOtherDevices=true) reuses Pending(D1). Attempt 1 tries to add D1
    // (adds_pending_device=true) and gets 409 because Run 1's PUT just committed D1.
    install.reopen_signed_out();
    let (_, put2) = install.recover_to_put(true, false);
    install.serve_unheard(&at_put1, &put1);
    let conflict = install.refuse_as_conflict(&put2);

    // Attempt 2 sees D1 already active and sends PUT to remove _phone (adds_pending_device=false).
    let (_, put3) = install.advance_to_put(conflict, false);
    install.refuse_and_expect(&put3, (403, "forbidden"), &prior_pending);
    assert_eq!(read_rotation_marker(&install.host), None);
}

#[test]
fn cancelling_a_refused_recovery_during_logout_restores_prior_enrolled_device() {
    let (mut install, _) = enrolled_install(MockAuthServer::new(TEST_USER_ID));

    // Cancel while PUT /auth/device-state is still in flight -> keep Pending keys.
    let _ = install.recover_to_put(true, false);
    let in_flight_pending = read_enrollment(&install.host).unwrap();
    assert_eq!(in_flight_pending.status, DeviceEnrollmentStatus::Pending);
    install.cancel_by_going_offline();
    assert_eq!(read_enrollment(&install.host), Some(in_flight_pending));

    // Re-enroll clean baseline, then refuse PUT with 403 and cancel during POST /auth/logout.
    let (mut install, prior) = enrolled_install(install.server);
    let (_, put) = install.recover_to_put(true, false);
    let refused = install.refuse(&put, 403, "forbidden");
    let logout_req = pending(&refused).expect("expected best-effort POST /auth/logout in flight");
    assert_eq!(logout_req.method, "POST");
    assert!(logout_req.url.ends_with("/auth/logout"));

    install.cancel_by_going_offline();
    assert_eq!(read_enrollment(&install.host), Some(prior));
    assert_eq!(read_rotation_marker(&install.host), None);
}
