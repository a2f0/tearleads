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

use crate::auth::tests_remote_auth_ops::deliver_json;
use crate::auth::tests_remote_pairing_fixtures::{
    MockAuthServer, RootKeys, TEST_USER_ID, answer_request, drive_workflow, drive_workflow_proto,
    enroll_root, new_install, serve_request, start_enroll_device_proto, start_sync,
};
use crate::host_bridge::HostStoragePort;
use crate::org::tests_remote_unanswered_rotation::{Request, pending};
use crate::session_state::WasmEngineState;
use crate::test_host::{
    FaultySqlHost, NativeCallbackHost, deliver_http_json_proto, enrolled_device_actor,
    find_proto_http, last_remote_workflow_result, proto_status_to_test_json, remote_auth_proto,
};

pub(crate) const ENROLL_ORIGIN: &str = "https://api.tearleads.test";

pub(crate) fn read_enrollment(host: &NativeCallbackHost) -> Option<UserDeviceEnrollment> {
    let mut storage = HostStoragePort::new(host);
    get_user_device_enrollment(&mut storage, ENROLL_ORIGIN, TEST_USER_ID).unwrap()
}

pub(crate) fn deliver_network_drop(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    request_id: u64,
) -> tearleads_proto::engine::v1::SyncStatus {
    crate::test_host::sync_deliver_http_error_proto(host, state, request_id, "connection reset")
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
    proto_status_to_test_json(&start_enroll_device_proto(host, state, keys, "Laptop"))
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

/// An install that adds its device to the list that `server` keeps.
pub(crate) struct AddingInstall {
    pub(crate) server: MockAuthServer,
    pub(crate) host: NativeCallbackHost,
    pub(crate) state: WasmEngineState,
}

impl AddingInstall {
    /// Drives `started` up to the request that adds the device. In a first try, nothing
    /// of the device may be stored before that.
    pub(crate) fn advance_to_put(
        &mut self,
        started: Value,
        is_first_try: bool,
    ) -> (Value, Request) {
        let Self {
            server,
            host,
            state,
        } = self;
        advance_to_device_state_put(host, state, server, started, is_first_try)
    }

    /// The server adds the device, but its answer does not arrive.
    #[track_caller]
    pub(crate) fn serve_unheard(&mut self, at_put: &Value, put: &Request) {
        assert_eq!(serve_request(&mut self.server, at_put, put.id).0, 200);
    }

    pub(crate) fn refuse(&mut self, request: &Request, status: u16, message: &str) -> Value {
        let body = json!({ "error": message });
        deliver_json(&self.host, &mut self.state, request.id, status, &body)
    }

    /// Somebody else has changed the list in the meantime.
    pub(crate) fn refuse_as_conflict(&mut self, request: &Request) -> Value {
        let body = json!({ "code": "user_device_state_conflict", "error": "conflict" });
        deliver_json(&self.host, &mut self.state, request.id, 409, &body)
    }

    pub(crate) fn finish(&mut self, status: Value) -> Value {
        drive_workflow(&self.host, &mut self.state, &mut self.server, status)
    }

    #[track_caller]
    pub(crate) fn finish_refused(&mut self, status: Value) {
        let ended = self.finish(status);
        assert_eq!(ended["lastWorkflowResult"]["ok"], false, "{ended}");
    }

    /// The workflow succeeds, with the device that has been pending since its first try.
    #[track_caller]
    pub(crate) fn finish_enrolled(&mut self, status: Value, device_id: &str) {
        let done = self.finish(status);
        assert_eq!(done["lastWorkflowResult"]["ok"], true, "{done}");
        self.expect_row(DeviceEnrollmentStatus::Enrolled, device_id);
    }

    #[track_caller]
    pub(crate) fn expect_row(&self, status: DeviceEnrollmentStatus, device_id: &str) {
        let row = read_enrollment(&self.host).map(|row| (row.status, row.device_id));
        assert_eq!(row, Some((status, device_id.to_owned())));
    }

    pub(crate) fn device_id(&self) -> String {
        read_enrollment(&self.host).unwrap().device_id
    }

    pub(crate) fn active_device_ids(&self) -> Vec<String> {
        active_chain_device_ids(&self.server)
    }
}

/// An install that enrolls next to a phone, and the root keys of both.
fn enrolling_install() -> (AddingInstall, RootKeys) {
    let keys = RootKeys::new();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let _phone = enroll_root(&mut server, &keys);
    let (host, state) = new_install(&mut server, true);
    let install = AddingInstall {
        server,
        host,
        state,
    };
    (install, keys)
}

impl AddingInstall {
    fn start(&mut self, keys: &RootKeys) -> Value {
        start_enroll(&self.host, &mut self.state, keys)
    }

    /// Starts to enroll, up to the request that adds the device.
    fn start_to_put(&mut self, keys: &RootKeys) -> (Value, Request) {
        let started = self.start(keys);
        self.advance_to_put(started, true)
    }

    /// The app closes and opens again.
    fn reopen(&mut self) {
        self.state = WasmEngineState::new();
        start_sync(&self.host, &mut self.state, TEST_USER_ID, "dev-test", true);
    }
}

#[test]
fn an_enrollment_stores_pending_keys_before_put_and_replays_cleanly() {
    let (mut install, keys) = enrolling_install();
    let (at_put, put) = install.start_to_put(&keys);
    let pending_row = read_enrollment(&install.host).expect("pending row committed before PUT");
    assert_eq!(pending_row.status, DeviceEnrollmentStatus::Pending);
    assert_ne!(pending_row.signing_private_key, "");
    assert_ne!(pending_row.encapsulation_secret_key, "");
    let mut storage = HostStoragePort::new(&install.host);
    let fingerprint = |key: &str| hex_lower(&sha256_bytes(&decode_canonical_base64(key).unwrap()));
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
            &fingerprint(&keys.verify),
            &fingerprint(&keys.encap)
        )
        .unwrap()
        .is_none(),
        "only the pending enrollment row should be pre-committed"
    );

    let AddingInstall {
        server,
        host,
        state,
    } = &mut install;
    let done = answer_request(host, state, server, &at_put, put.id);
    assert!(pending(&done).is_none(), "{done}");
    install.finish_enrolled(done, &pending_row.device_id);
    assert_eq!(install.active_device_ids().len(), 2);
}

#[test]
fn an_enrollment_that_hits_409_conflict_retries_with_the_same_device_keys() {
    let (mut install, keys) = enrolling_install();
    let (_, put) = install.start_to_put(&keys);
    let pending_id = install.device_id();

    let conflict = install.refuse_as_conflict(&put);
    install.finish_enrolled(conflict, &pending_id);
    assert_eq!(install.active_device_ids().len(), 2);
}

#[test]
fn an_enrollment_whose_answer_is_lost_after_server_commit_adopts_without_a_second_device() {
    for close_before_error in [true, false] {
        let (mut install, keys) = enrolling_install();
        let (at_put, put) = install.start_to_put(&keys);
        let pending_id = install.device_id();
        install.serve_unheard(&at_put, &put);
        let links_after_commit = install.server.links.len();
        assert_eq!(install.active_device_ids().len(), 2);

        if close_before_error {
            install.reopen();
        } else {
            let failed = deliver_network_drop(&install.host, &mut install.state, put.id);
            assert!(!last_remote_workflow_result(&failed).ok, "{failed:?}");
        }
        install.expect_row(DeviceEnrollmentStatus::Pending, &pending_id);

        let retry = install.start(&keys);
        install.finish_enrolled(retry, &pending_id);
        assert_eq!(install.server.links.len(), links_after_commit);
        assert_eq!(install.active_device_ids().len(), 2);
    }
}

#[test]
fn an_enrollment_whose_put_never_arrived_reuses_stored_keys_on_restart() {
    let (mut install, keys) = enrolling_install();
    let _ = install.start_to_put(&keys);
    let pending_id = install.device_id();
    assert_eq!(install.active_device_ids().len(), 1);

    install.reopen();
    // Advance host RNG so a bug generating new keys would produce a different device_id.
    install.host.start_rng_at(99_000_000);
    let retry = install.start(&keys);
    install.finish_enrolled(retry, &pending_id);
    assert_eq!(install.active_device_ids().len(), 2);
}

#[test]
fn an_enrollment_clearly_refused_by_server_erases_pending_keys() {
    for status_code in [400_u16, 403] {
        let (mut install, keys) = enrolling_install();
        let (_, put) = install.start_to_put(&keys);
        assert!(read_enrollment(&install.host).is_some());

        let refused = install.refuse(&put, status_code, "refused");
        assert_eq!(refused["lastWorkflowResult"]["ok"], false, "{refused}");
        assert_eq!(
            read_enrollment(&install.host),
            None,
            "HTTP {status_code} refusal must erase pending keys"
        );
    }

    // Three consecutive 409 conflicts also prove the server never committed.
    let (mut install, keys) = enrolling_install();
    let mut cur = install.start(&keys);
    for attempt in 0..3 {
        let (_, put) = install.advance_to_put(cur, attempt == 0);
        cur = install.refuse_as_conflict(&put);
    }
    assert_eq!(cur["lastWorkflowResult"]["ok"], false, "{cur}");
    assert_eq!(read_enrollment(&install.host), None);
}

#[test]
fn an_enrollment_with_503_keeps_pending_keys_and_previously_interrupted_refusal_erases_them() {
    let (mut install, keys) = enrolling_install();
    let (_, put) = install.start_to_put(&keys);
    let pending_id = install.device_id();

    let ambiguous = install.refuse(&put, 503, "unavailable");
    assert_eq!(ambiguous["lastWorkflowResult"]["ok"], false, "{ambiguous}");
    install.expect_row(DeviceEnrollmentStatus::Pending, &pending_id);

    // Retry reaches the server, confirms the device is not on the chain, and
    // receives a clear 403 refusal -> the previously stored pending keys are erased.
    let retry = install.start(&keys);
    let (_, put) = install.advance_to_put(retry, false);
    let refused = install.refuse(&put, 403, "forbidden");
    assert_eq!(refused["lastWorkflowResult"]["ok"], false, "{refused}");
    assert_eq!(read_enrollment(&install.host), None);
}

#[test]
fn a_refused_re_enrollment_restores_the_prior_removed_row_without_keys() {
    let keys = RootKeys::new();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let (phone_host, mut phone_state) = enroll_root(&mut server, &keys);
    let (laptop_host, mut laptop_state) = enroll_root(&mut server, &keys);
    let laptop_id = read_enrollment(&laptop_host).unwrap().device_id;

    // Phone removes laptop, then laptop syncs its own removal so its local row is Removed.
    let rem_req = keys.remove_device_req(&laptop_id, None, enrolled_device_actor());
    let remove = remote_auth_proto(&phone_host, &mut phone_state, &rem_req);
    let removed = drive_workflow_proto(&phone_host, &mut phone_state, &mut server, remove);
    assert!(last_remote_workflow_result(&removed).ok, "{removed:?}");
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
    let (install, keys) = enrolling_install();
    let (mut server, mut state) = (install.server, install.state);
    let host = FaultySqlHost {
        inner: install.host,
        fail_matching: Cell::new(Some("SAVEPOINT precommit_device_enrollment")),
        statements: RefCell::new(Vec::new()),
        locks_per_statement: Cell::new(false),
    };
    let mut status = start_enroll_device_proto(&host, &mut state, &keys, "Laptop");
    for _ in 0..8 {
        let Some((req_id, method, url, req_body)) = find_proto_http(&status) else {
            break;
        };
        assert_ne!(
            method, "PUT",
            "PUT /auth/device-state must not leave after precommit storage failure"
        );
        let (code, body) = server.handle(&method, &url, &req_body);
        status = deliver_http_json_proto(&host, &mut state, req_id, u32::from(code), &body);
    }
    assert!(find_proto_http(&status).is_none(), "{status:?}");
    assert!(!last_remote_workflow_result(&status).ok, "{status:?}");
    assert_eq!(read_enrollment(&host.inner), None);
    assert_eq!(active_chain_device_ids(&server).len(), 1);
}
