//! Creating an organization on a device that another one has removed.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, get_user_device_enrollment,
};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::hash::sha256_bytes;
use tearleads_engine::auth::device_enrollment::decode_key_epoch_secrets;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::hex_lower;

use crate::auth::tests_remote_auth_ops::call_ok;
use crate::auth::tests_remote_pairing_fixtures::{
    MockAuthServer, RootKeys, TEST_USER_ID, drive_workflow, enroll_root, start_sync,
};
use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;

#[path = "tests_remote_device_actor.rs"]
mod device_actor;

pub(crate) fn enrollment(host: &NativeCallbackHost) -> UserDeviceEnrollment {
    let mut storage = HostStoragePort::new(host);
    get_user_device_enrollment(&mut storage, "https://api.tearleads.test", TEST_USER_ID)
        .unwrap()
        .unwrap()
}

/// Enrolls a phone, which removes the device that `removed` belongs to. Returns
/// the phone's enrollment, with the user's new key.
pub(crate) fn remove_from_a_phone(
    server: &mut MockAuthServer,
    keys: &RootKeys,
    removed: &NativeCallbackHost,
) -> UserDeviceEnrollment {
    let (phone, mut phone_state) = enroll_root(server, keys);
    let started = call_ok(
        &phone,
        &mut phone_state,
        "remoteAuthWorkflow",
        &json!({
            "operation": "removeDevice",
            "userId": TEST_USER_ID,
            "rootSigningPublicKeyBase64": keys.verify,
            "rootRecoveryPublicKeyBase64": keys.encap,
            "targetDeviceId": enrollment(removed).device_id,
            "actor": { "kind": "enrolledDevice" },
        }),
    );
    let result = drive_workflow(&phone, &mut phone_state, server, started);
    assert_eq!(result["lastWorkflowResult"]["ok"], true, "{result}");
    enrollment(&phone)
}

/// Enrolls a device, and a phone that removes it. Returns the enrollments of both. The phone's
/// has the key from before the removal and the one since.
pub(crate) fn enroll_and_remove(
    server: &mut MockAuthServer,
    keys: &RootKeys,
) -> [UserDeviceEnrollment; 2] {
    let (laptop, _) = enroll_root(server, keys);
    let phone = remove_from_a_phone(server, keys, &laptop);
    [enrollment(&laptop), phone]
}

/// Starts sync on `host` with the keys of its stored enrollment.
pub(crate) fn go_live(host: &NativeCallbackHost, state: &mut WasmEngineState) {
    start_sync(host, state, TEST_USER_ID, &enrollment(host).device_id, true);
    let _ = call_ok(
        host,
        state,
        "syncInstallCredentials",
        &json!({
            "author": {
                "useEnrolledDeviceSigner": true,
                "organizationId": "org-1",
                "signerUserId": TEST_USER_ID,
            },
            "runtimePeerSeed": "seed",
        }),
    );
}

pub(crate) fn is_live(state: &WasmEngineState) -> bool {
    state.sync.as_ref().unwrap().executor.is_some()
}

pub(crate) fn live_executor(state: &mut WasmEngineState) -> &mut DefaultSyncLaneExecutor {
    state.sync.as_mut().unwrap().executor.as_mut().unwrap()
}

pub(crate) fn live_key_epoch(state: &mut WasmEngineState) -> u32 {
    let targets = live_executor(state).user_targets();
    targets.get(TEST_USER_ID).unwrap().user_key_epoch
}

pub(crate) fn create_organization(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    server: &mut MockAuthServer,
) -> Value {
    let started = call_ok(
        host,
        state,
        "remoteOrgWorkflow",
        &json!({ "operation": "provisionOrganization", "userId": TEST_USER_ID }),
    );
    drive_workflow(host, state, server, started)["lastWorkflowResult"].clone()
}

fn incident_codes(host: &NativeCallbackHost) -> Vec<String> {
    let incidents = list_security_incidents(&mut HostStoragePort::new(host), 20).unwrap();
    incidents.into_iter().map(|found| found.code).collect()
}

/// The epoch of the user key in each request to create an organization.
fn sent_key_epochs(server: &MockAuthServer) -> Vec<u64> {
    let sent = server.created_organizations.iter();
    sent.map(|body| {
        let policy = &body["initialAdminGroup"]["initialGroupPolicy"];
        policy["memberEnvelopes"][0]["userKeyEpoch"]
            .as_u64()
            .unwrap()
    })
    .collect()
}

#[test]
fn a_removed_device_remembers_its_removal_after_failing_to_create_an_organization() {
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let keys = RootKeys::new();
    let (host, mut state) = enroll_root(&mut server, &keys);
    go_live(&host, &mut state);
    let _ = remove_from_a_phone(&mut server, &keys, &host);

    // This server asks for the new key, which is how the device hears of it. The API
    // answers a removed device with 401 or 403.
    let result = create_organization(&host, &mut state, &mut server);
    assert_eq!(result["data"]["outcome"], "failed", "{result}");
    assert_eq!(result["data"]["code"], "device_removed", "{result}");
    assert_eq!(server.created_organizations.len(), 1);
    let row = enrollment(&host);
    assert_eq!(row.status, DeviceEnrollmentStatus::Removed);
    assert_eq!(row.key_epoch_secrets, "[]");
    let executor = &state.sync.as_ref().unwrap().executor;
    assert!(executor.is_none(), "live sync holds no keys");

    let again = create_organization(&host, &mut state, &mut server);
    assert_eq!(again["data"]["code"], "device_removed", "{again}");
    assert_eq!(server.created_organizations.len(), 1, "nothing is sent");
}

#[test]
fn another_device_creates_an_organization_with_the_key_from_after_the_removal() {
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let keys = RootKeys::new();
    let (host, mut state) = enroll_root(&mut server, &keys);
    go_live(&host, &mut state);
    let (tablet, _) = enroll_root(&mut server, &keys);
    let _ = remove_from_a_phone(&mut server, &keys, &tablet);

    let result = create_organization(&host, &mut state, &mut server);
    assert_eq!(result["data"]["outcome"], "failed", "{result}");
    assert_eq!(sent_key_epochs(&server), [1, 2]);
    assert_eq!(enrollment(&host).chain_version, 4);
    assert_eq!(live_key_epoch(&mut state), 2);
}

/// The device hears of the removal, but the server keeps the new key back. The old
/// key is not used again after that, and neither is the request stored with it.
#[test]
fn a_device_remembers_that_its_key_is_old_if_the_server_withholds_the_new_one() {
    for tampered in [false, true] {
        let mut server = MockAuthServer::new(TEST_USER_ID);
        let keys = RootKeys::new();
        let (host, mut state) = enroll_root(&mut server, &keys);
        let stored = create_organization(&host, &mut state, &mut server);
        assert_eq!(stored["data"]["status"], 503, "{stored}");
        let (tablet, _) = enroll_root(&mut server, &keys);
        let older = (server.links.clone(), server.head.clone());
        let _ = remove_from_a_phone(&mut server, &keys, &tablet);

        server.key_answer = Some(if tampered {
            (
                200,
                json!({ "head": server.head, "keyEnvelopes": "garbled" }),
            )
        } else {
            (403, json!({ "error": "no keys" }))
        });
        let refused = create_organization(&host, &mut state, &mut server);
        assert_eq!(refused["data"]["code"], "user_key_behind", "{refused}");
        assert_eq!(sent_key_epochs(&server), [1, 1]);
        assert_eq!(incident_codes(&host).len(), usize::from(tampered));
        let again = create_organization(&host, &mut state, &mut server);
        assert_eq!(again["data"]["code"] == "user_key_behind", !tampered);
        assert_eq!(sent_key_epochs(&server), [1, 1], "{again}");

        // A server that takes the removal back is reported, not just refused.
        let newest = (server.links.clone(), server.head.clone());
        (server.links, server.head) = older;
        let rollback = create_organization(&host, &mut state, &mut server);
        assert_eq!(rollback["ok"], false, "{rollback}");
        let error = rollback["error"].as_str().unwrap();
        assert!(error.contains("rollback detected"), "{error}");
        assert!(incident_codes(&host).contains(&"rollback".to_owned()));
        assert_eq!(sent_key_epochs(&server), [1, 1]);

        (server.links, server.head) = newest;
        server.key_answer = None;
        let _ = create_organization(&host, &mut state, &mut server);
        assert_eq!(sent_key_epochs(&server), [1, 1, 2]);
    }
}
