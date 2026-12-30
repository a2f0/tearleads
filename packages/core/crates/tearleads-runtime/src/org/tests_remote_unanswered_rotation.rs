//! A device removal whose answer never arrives, and what the install does next.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, get_pending_personal_org_rotation,
    get_user_device_enrollment,
};
use tearleads_engine::auth::device_enrollment::decode_key_epoch_secrets;

use crate::auth::tests_remote_auth_ops::{call_ok, deliver_json};
use crate::auth::tests_remote_pairing_fixtures::{
    MockAuthServer, RootKeys, TEST_USER_ID, answer_request, drive_workflow, enroll_root,
    serve_request, start_sync,
};
use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::test_host::{NativeCallbackHost, call_proto_ok};

const ORIGIN: &str = "https://api.tearleads.test";

/// An app on one device, which can be closed and opened again.
pub(crate) struct Install {
    pub(crate) host: NativeCallbackHost,
    pub(crate) state: WasmEngineState,
}

pub(crate) struct Request {
    pub(crate) id: u64,
    pub(crate) method: String,
    pub(crate) url: String,
}

/// The request that `status` waits for.
pub(crate) fn pending(status: &Value) -> Option<Request> {
    let id = status["pendingHttpRequestId"].as_u64()?;
    let sent = status["effects"]
        .as_array()?
        .iter()
        .find(|effect| effect["type"] == "sendHttp" && effect["requestId"].as_u64() == Some(id))?;
    Some(Request {
        id,
        method: sent["method"].as_str()?.to_owned(),
        url: sent["url"].as_str()?.to_owned(),
    })
}

impl Install {
    pub(crate) fn enroll(server: &mut MockAuthServer, keys: &RootKeys) -> Self {
        let (host, state) = enroll_root(server, keys);
        Self { host, state }
    }

    pub(crate) fn row(&self) -> UserDeviceEnrollment {
        let mut storage = HostStoragePort::new(&self.host);
        get_user_device_enrollment(&mut storage, ORIGIN, TEST_USER_ID)
            .unwrap()
            .unwrap()
    }

    fn marker(&self) -> Option<i64> {
        let mut storage = HostStoragePort::new(&self.host);
        get_pending_personal_org_rotation(&mut storage, ORIGIN, TEST_USER_ID).unwrap()
    }

    pub(crate) fn held_key_epochs(&self) -> usize {
        decode_key_epoch_secrets(&self.row().key_epoch_secrets)
            .unwrap()
            .len()
    }

    pub(crate) fn start_read_model_sync(&mut self, organization_id: &str) -> u64 {
        let started = call_ok(
            &self.host,
            &mut self.state,
            "remoteOrgWorkflow",
            &json!({
                "operation": "syncReadModel",
                "organizationId": organization_id,
                "requesterUserId": TEST_USER_ID,
            }),
        );
        started["effects"]
            .as_array()
            .and_then(|fx| fx.iter().find(|effect| effect["type"] == "sendHttp"))
            .and_then(|effect| effect["requestId"].as_u64())
            .expect("foreground read-model GET")
    }

    pub(crate) fn deliver_empty_root_crawl(&mut self, crawl_id: u64) -> Value {
        deliver_json(
            &self.host,
            &mut self.state,
            crawl_id,
            200,
            &json!({ "results": [{ "laneId": "root", "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": Value::Null } }] }),
        )
    }

    pub(crate) fn deliver_transient_error(&mut self, request_id: u64) -> Value {
        deliver_json(
            &self.host,
            &mut self.state,
            request_id,
            500,
            &json!({ "error": "transient" }),
        )
    }

    pub(crate) fn start_removal(&mut self, keys: &RootKeys, device_id: &str) -> Value {
        call_ok(
            &self.host,
            &mut self.state,
            "remoteAuthWorkflow",
            &json!({
                "operation": "removeDevice",
                "userId": TEST_USER_ID,
                "rootSigningPublicKeyBase64": keys.verify,
                "rootRecoveryPublicKeyBase64": keys.encap,
                "targetDeviceId": device_id,
                "actor": { "kind": "enrolledDevice" },
            }),
        )
    }

    /// Answers requests until one of them is the removal itself, which stays open.
    fn send_removal(
        &mut self,
        server: &mut MockAuthServer,
        keys: &RootKeys,
        device_id: &str,
    ) -> (Value, Request) {
        let mut status = self.start_removal(keys, device_id);
        for _ in 0..16 {
            let request = pending(&status).expect("a request");
            if request.method == "PUT" {
                return (status, request);
            }
            assert_eq!(self.marker(), None, "marked before {}", request.url);
            status = answer_request(&self.host, &mut self.state, server, &status, request.id);
        }
        panic!("the removal was never sent");
    }

    /// Closes the app, whatever it waits for, and opens it again.
    fn reopen(&mut self) {
        self.state = WasmEngineState::new();
        let device_id = self.row().device_id;
        start_sync(&self.host, &mut self.state, TEST_USER_ID, &device_id, true);
    }

    fn start_rotation(&mut self, keys: &RootKeys) -> Value {
        call_ok(
            &self.host,
            &mut self.state,
            "remoteOrgWorkflow",
            &json!({
                "operation": "flushPersonalOrgRotation",
                "userId": TEST_USER_ID,
                "organizationId": "org-personal",
                "rootSigningPublicKeyBase64": keys.verify,
                "rootRecoveryPublicKeyBase64": keys.encap,
                "actor": { "kind": "enrolledDevice" },
            }),
        )
    }

    /// Runs the check for old keys to its end, with nothing to rotate.
    fn check(&mut self, server: &mut MockAuthServer, keys: &RootKeys) -> Value {
        let started = self.start_rotation(keys);
        let done = drive_workflow(&self.host, &mut self.state, server, started);
        done["lastWorkflowResult"].clone()
    }
}

/// Two devices of one user. The laptop's removal of the phone is on its way. It
/// came second, so it has stored the newest state of the list.
fn removal_under_way() -> (MockAuthServer, RootKeys, Install, Install, Value, Request) {
    let keys = RootKeys::new();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let phone = Install::enroll(&mut server, &keys);
    let mut laptop = Install::enroll(&mut server, &keys);
    let phone_id = phone.row().device_id;
    let (status, request) = laptop.send_removal(&mut server, &keys, &phone_id);
    (server, keys, laptop, phone, status, request)
}

#[test]
fn a_removal_is_marked_before_it_is_sent_and_nothing_else_is_stored() {
    let (mut server, _keys, mut laptop, _phone, status, request) = removal_under_way();
    assert_eq!(laptop.marker(), Some(2));
    assert_eq!(laptop.held_key_epochs(), 1);
    // The page may ask without a user, for whoever is enrolled here.
    for user_id in [TEST_USER_ID, ""] {
        let found: tearleads_proto::engine::v1::GetDeviceEnrollmentResponse = call_proto_ok(
            &laptop.host,
            &mut laptop.state,
            "tearleads.engine.v1.EngineOrgService/GetDeviceEnrollment",
            &tearleads_proto::engine::v1::GetDeviceEnrollmentRequest {
                identity_trust_domain: ORIGIN.to_owned(),
                user_id: user_id.to_owned(),
            },
        );
        assert!(
            found
                .enrollment
                .as_ref()
                .is_some_and(|e| e.key_rotation_marked),
            "{found:?}"
        );
    }

    // The replay after the answer finds the marker, and still sends the same bytes.
    let done = answer_request(
        &laptop.host,
        &mut laptop.state,
        &mut server,
        &status,
        request.id,
    );
    let done = drive_workflow(&laptop.host, &mut laptop.state, &mut server, done);
    assert_eq!(done["lastWorkflowResult"]["ok"], true, "{done}");
    assert_eq!(laptop.held_key_epochs(), 2);
    assert_eq!(laptop.marker(), Some(2));
}

#[test]
fn a_removal_that_the_server_took_unheard_is_followed_up_after_a_restart() {
    let (mut server, keys, mut laptop, _phone, status, request) = removal_under_way();
    let (code, _) = serve_request(&mut server, &status, request.id);
    assert_eq!(code, 200);
    laptop.reopen();

    let mut status = laptop.start_rotation(&keys);
    for _ in 0..8 {
        let request = pending(&status).expect("a request");
        if !request.url.contains("/auth/") {
            // It has its new key, and goes on to the groups of the organization.
            assert!(request.url.contains("org-personal"), "{}", request.url);
            assert_eq!(laptop.marker(), Some(2));
            return;
        }
        status = answer_request(
            &laptop.host,
            &mut laptop.state,
            &mut server,
            &status,
            request.id,
        );
    }
    panic!("the groups were never read");
}

#[test]
fn a_removal_that_never_arrived_is_forgotten_once_it_cannot_arrive_any_more() {
    let (mut server, keys, mut laptop, _phone, _, _) = removal_under_way();
    laptop.reopen();

    // The list has not moved, so this reads the list alone and not the keys.
    let started = laptop.start_rotation(&keys);
    let request = pending(&started).expect("a request");
    assert!(
        request.url.contains("/auth/device-states/"),
        "{}",
        request.url
    );
    let early = answer_request(
        &laptop.host,
        &mut laptop.state,
        &mut server,
        &started,
        request.id,
    );
    assert!(pending(&early).is_none(), "{early}");
    let early = &early["lastWorkflowResult"];
    assert_eq!(early["data"]["status"], "unanswered", "{early}");
    assert_eq!(laptop.marker(), Some(2));

    laptop.host.advance_ms(120_000);
    let late = laptop.check(&mut server, &keys);
    assert_eq!(late["data"]["status"], "none", "{late}");
    assert_eq!(laptop.marker(), None);
    assert_eq!(laptop.held_key_epochs(), 1);

    // Without a marker the check asks for nothing.
    let started = laptop.start_rotation(&keys);
    assert!(pending(&started).is_none(), "{started}");
}

#[test]
fn a_marker_from_the_future_is_settled_at_once() {
    let (mut server, keys, mut laptop, _phone, _, _) = removal_under_way();
    laptop.reopen();
    let mut storage = HostStoragePort::new(&laptop.host);
    tearleads_client::repos::device_enrollments::mark_pending_personal_org_rotation(
        &mut storage,
        ORIGIN,
        TEST_USER_ID,
        2,
        "2099-01-01T00:00:00.000Z",
    )
    .unwrap();
    let settled = laptop.check(&mut server, &keys);
    assert_eq!(settled["data"]["status"], "none", "{settled}");
    assert_eq!(laptop.marker(), None);
}

#[test]
fn a_device_list_that_cannot_be_read_keeps_the_marker() {
    let (mut server, keys, mut laptop, _phone, _, _) = removal_under_way();
    laptop.reopen();
    laptop.host.advance_ms(120_000);

    let started = laptop.start_rotation(&keys);
    let request = pending(&started).expect("a request");
    assert!(
        request.url.contains("/auth/device-states/"),
        "{}",
        request.url
    );
    let down = json!({ "error": "down" });
    let failed = deliver_json(&laptop.host, &mut laptop.state, request.id, 503, &down);
    assert_eq!(failed["lastWorkflowResult"]["ok"], false, "{failed}");
    assert_eq!(laptop.marker(), Some(2));
    // The ticket for the live connection has run out meanwhile; sync asks for one.
    let _ = drive_workflow(&laptop.host, &mut laptop.state, &mut server, failed);

    let settled = laptop.check(&mut server, &keys);
    assert_eq!(settled["data"]["status"], "none", "{settled}");
    assert_eq!(laptop.marker(), None);
}

#[test]
fn an_install_that_was_removed_meanwhile_drops_its_marker_and_its_keys() {
    let (mut server, keys, mut laptop, mut phone, _, _) = removal_under_way();
    let started = phone.start_removal(&keys, &laptop.row().device_id);
    let removed = drive_workflow(&phone.host, &mut phone.state, &mut server, started);
    assert_eq!(removed["lastWorkflowResult"]["ok"], true, "{removed}");
    laptop.reopen();

    let started = laptop.start_rotation(&keys);
    let request = pending(&started).expect("a request");
    let done = answer_request(
        &laptop.host,
        &mut laptop.state,
        &mut server,
        &started,
        request.id,
    );
    let checked = &done["lastWorkflowResult"];
    assert_eq!(checked["data"]["status"], "none", "{checked}");
    let told = done["effects"].as_array().unwrap().iter().any(|effect| {
        effect["type"] == "invalidateSlices"
            && ["runtime", "system-monitor"].iter().all(|slice| {
                effect["sliceKeys"]
                    .as_array()
                    .unwrap()
                    .contains(&json!(slice))
            })
    });
    assert!(told, "{done}");
    assert_eq!(laptop.row().status, DeviceEnrollmentStatus::Removed);
    assert_eq!(laptop.marker(), None);
}
