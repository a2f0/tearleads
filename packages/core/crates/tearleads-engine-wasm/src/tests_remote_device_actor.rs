//! Which key signs a change to the user's devices: that of the device enrolled here,
//! and the root key only where none ever was. The page offers the root key whenever
//! it holds it.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use super::*;
use crate::tests_remote_pairing_fixtures::{
    enroll_device, new_install, serve_request, signed_in_install,
};
use crate::tests_remote_pairing_recovery::start_inspected_pairing;
use crate::tests_remote_unanswered_enrollment::{
    advance_to_device_state_put, deliver_network_drop, start_enroll,
};
use crate::tests_remote_unanswered_recovery::{phrase_root_keys, start_recovery};
use crate::tests_sync_credentials_device::{removed_install, run_sql};

/// The last one takes the device away that the others are about.
const CHANGES: [&str; 5] = [
    "renameDevice",
    "updateDeviceDescriptor",
    "approveDevicePairing",
    "rotateDeviceKeyEpoch",
    "removeDevice",
];

/// What the page offers to sign with if it holds no root key.
fn no_root_key(_: &RootKeys) -> Value {
    json!({ "kind": "enrolledDevice" })
}

fn root_key(keys: &RootKeys) -> Value {
    json!({
        "kind": "root",
        "signingPublicKeyBase64": keys.verify,
        "signingSecretKeyBase64": keys.sign,
        "recoveryPublicKeyBase64": keys.encap,
        "recoverySecretKeyBase64": keys.decap,
    })
}

type Offer = fn(&RootKeys) -> Value;

struct Install {
    host: NativeCallbackHost,
    state: WasmEngineState,
}

impl From<(NativeCallbackHost, WasmEngineState)> for Install {
    fn from((host, state): (NativeCallbackHost, WasmEngineState)) -> Self {
        Self { host, state }
    }
}

impl Install {
    /// Asks for a change of the device `target`. Returns whether a request went out,
    /// and the result.
    fn ask(
        &mut self,
        server: &mut MockAuthServer,
        keys: &RootKeys,
        offer: Offer,
        operation: &str,
        target: &str,
    ) -> (bool, Value) {
        let mut params = json!({
            "operation": operation,
            "userId": TEST_USER_ID,
            "rootSigningPublicKeyBase64": keys.verify,
            "rootRecoveryPublicKeyBase64": keys.encap,
            "actor": offer(keys),
            "targetDeviceId": target,
            "newLabel": "Renamed",
            "descriptor": { "platform": "web", "os": "Linux" },
        });
        if operation == "approveDevicePairing" {
            let (new, mut new_state) = new_install(server, false);
            let pairing_id =
                start_inspected_pairing(&new, &mut new_state, &self.host, &mut self.state, server);
            params["pairingId"] = json!(pairing_id);
        }
        let started = call_ok(&self.host, &mut self.state, "remoteAuthWorkflow", &params);
        let is_sent = !started["pendingHttpRequestId"].is_null();
        let done = drive_workflow(&self.host, &mut self.state, server, started);
        (is_sent, done["lastWorkflowResult"].clone())
    }

    /// Asks for every change, and expects each to be signed by `signer`, which is a
    /// device or else the root key.
    fn expect_signed(
        &mut self,
        server: &mut MockAuthServer,
        keys: &RootKeys,
        offer: Offer,
        signer: Option<&str>,
        target: &str,
    ) {
        for operation in CHANGES {
            let before = server.links.len();
            let (_, result) = self.ask(server, keys, offer, operation, target);
            assert_eq!(result["ok"], true, "{operation}: {result}");
            assert_eq!(server.links.len(), before + 1, "{operation}");
            assert_eq!(last_signer(server), json!(signer), "{operation}");
        }
    }

    /// Asks for every change with the root key, and expects that the server gets
    /// none of them. Lists those that it got, so that all of them are shown.
    fn expect_refused(
        &mut self,
        server: &mut MockAuthServer,
        keys: &RootKeys,
        code: &str,
        target: &str,
        may_ask: bool,
    ) {
        let mut taken = Vec::new();
        for operation in CHANGES {
            let before = server.links.len();
            let (is_sent, result) = self.ask(server, keys, root_key, operation, target);
            if server.links.len() != before {
                taken.push(operation);
                continue;
            }
            assert_eq!(result["errorCode"], code, "{operation}: {result}");
            assert_eq!(is_sent, may_ask, "{operation}");
        }
        assert_eq!(taken, [""; 0], "signed with the root key ({code})");
    }
}

/// The device that signed the newest state, or null for the root key.
fn last_signer(server: &MockAuthServer) -> Value {
    let state = &server.links.last().unwrap()["state"];
    assert_eq!(
        state["signerKind"] == "root",
        state["signerDeviceId"].is_null()
    );
    state["signerDeviceId"].clone()
}

fn setup() -> (MockAuthServer, RootKeys) {
    (MockAuthServer::new(TEST_USER_ID), RootKeys::new())
}

/// Leaves an enrollment without an answer, which the server may have carried out.
/// Returns the device that is on its way.
fn leave_unanswered(
    install: &mut Install,
    server: &mut MockAuthServer,
    keys: &RootKeys,
    is_carried_out: bool,
) -> String {
    let Install { host, state } = install;
    let started = start_enroll(host, state, keys);
    let (at_put, put) = advance_to_device_state_put(host, state, server, started, false);
    if is_carried_out {
        let _ = serve_request(server, &at_put, put.id);
    }
    let _ = deliver_network_drop(host, state, put.id);
    let row = enrollment(host);
    assert_eq!(row.status, DeviceEnrollmentStatus::Pending);
    row.device_id
}

#[test]
fn a_removed_device_that_knows_it_does_not_go_on_with_the_root_key() {
    let (mut server, keys) = setup();
    let mut install = Install::from(removed_install(&mut server, &keys));
    let (phone, _) = enroll_root(&mut server, &keys);
    let phone_id = enrollment(&phone).device_id;
    install.expect_refused(&mut server, &keys, "device_removed", &phone_id, false);
}

/// It finds out as it reads the list of devices that it is about to change.
#[test]
fn a_removed_device_that_has_not_heard_of_it_changes_no_devices() {
    let (mut server, keys) = setup();
    let mut install = Install::from(enroll_root(&mut server, &keys));
    let phone_id = remove_from_a_phone(&mut server, &keys, &install.host).device_id;
    install.expect_refused(&mut server, &keys, "device_removed", &phone_id, true);
}

/// The server took the enrollment, but the install did not hear of it. So it does
/// not know its own device when that is removed.
#[test]
fn a_device_that_was_removed_before_it_knew_of_itself_changes_no_devices() {
    let (mut server, keys) = setup();
    let mut phone = Install::from(enroll_root(&mut server, &keys));
    let phone_id = enrollment(&phone.host).device_id;
    let mut install = Install::from(signed_in_install(&mut server, &keys));
    let device_id = leave_unanswered(&mut install, &mut server, &keys, true);
    let (_, removed) = phone.ask(&mut server, &keys, no_root_key, "removeDevice", &device_id);
    assert_eq!(removed["ok"], true, "{removed}");
    install.expect_refused(&mut server, &keys, "device_removed", &phone_id, true);
}

/// The new enrollment takes the place of the removed device. Until it is finished,
/// nothing else tells that there was one.
#[test]
fn an_unfinished_enrollment_after_a_removal_does_not_bring_the_root_key_back() {
    let (mut server, keys) = setup();
    let mut install = Install::from(removed_install(&mut server, &keys));
    let (phone, _) = enroll_root(&mut server, &keys);
    let phone_id = enrollment(&phone).device_id;
    let device_id = leave_unanswered(&mut install, &mut server, &keys, false);
    install.expect_refused(&mut server, &keys, "enrollment_required", &phone_id, false);

    let Install { host, state } = &mut install;
    enroll_device(host, state, &mut server, &keys);
    install.expect_signed(&mut server, &keys, root_key, Some(&device_id), &phone_id);
}

#[test]
fn nothing_is_signed_while_the_stored_device_cannot_be_read() {
    let (mut server, keys) = setup();
    let mut install = Install::from(enroll_root(&mut server, &keys));
    let (phone, _) = enroll_root(&mut server, &keys);
    let phone_id = enrollment(&phone).device_id;
    let table = "\"user_device_enrollments\"";
    let cases = [
        (
            format!("UPDATE {table} SET status = 'unknown'"),
            format!("UPDATE {table} SET status = 'enrolled'"),
        ),
        (
            format!("UPDATE {table} SET signing_private_key = '!' || signing_private_key"),
            format!("UPDATE {table} SET signing_private_key = substr(signing_private_key, 2)"),
        ),
        (
            format!("ALTER TABLE {table} RENAME TO \"away\""),
            format!("ALTER TABLE \"away\" RENAME TO {table}"),
        ),
    ];
    for (broken, repaired) in cases {
        run_sql(&install.host, &broken);
        install.expect_refused(&mut server, &keys, "device_unreadable", &phone_id, false);
        run_sql(&install.host, &repaired);
    }
    let own_id = enrollment(&install.host).device_id;
    install.expect_signed(&mut server, &keys, root_key, Some(&own_id), &phone_id);
}

#[test]
fn an_enrolled_device_signs_whatever_the_page_offers() {
    for offer in [root_key as Offer, no_root_key] {
        let (mut server, keys) = setup();
        let mut install = Install::from(enroll_root(&mut server, &keys));
        let (phone, _) = enroll_root(&mut server, &keys);
        let phone_id = enrollment(&phone).device_id;
        let own_id = enrollment(&install.host).device_id;
        install.expect_signed(&mut server, &keys, offer, Some(&own_id), &phone_id);

        // It can remove itself as well, and signs nothing after that.
        let (_, gone) = install.ask(&mut server, &keys, offer, "removeDevice", &own_id);
        assert_eq!(gone["data"]["removedCurrentDevice"], true, "{gone}");
        assert_eq!(last_signer(&server), json!(own_id));
        let (is_sent, after) = install.ask(&mut server, &keys, offer, "renameDevice", &own_id);
        assert_eq!(after["errorCode"], "device_removed", "{after}");
        assert!(!is_sent);
    }
}

/// Someone who has just signed in with the root key can look after the devices
/// before this one is enrolled.
#[test]
fn the_root_key_signs_where_no_device_was_ever_enrolled() {
    for is_enrolling in [false, true] {
        let (mut server, keys) = setup();
        let (phone, _) = enroll_root(&mut server, &keys);
        let phone_id = enrollment(&phone).device_id;
        let mut install = Install::from(signed_in_install(&mut server, &keys));
        if is_enrolling {
            let _ = leave_unanswered(&mut install, &mut server, &keys, false);
        }
        // An install without the root key has nothing to sign with.
        for operation in CHANGES {
            let (is_sent, refused) =
                install.ask(&mut server, &keys, no_root_key, operation, &phone_id);
            assert_eq!(refused["errorCode"], "enrollment_required", "{refused}");
            assert!(!is_sent, "{operation}");
        }
        install.expect_signed(&mut server, &keys, root_key, None, &phone_id);

        let Install { host, state } = &mut install;
        enroll_device(host, state, &mut server, &keys);
        assert_eq!(enrollment(host).status, DeviceEnrollmentStatus::Enrolled);
    }
}

/// The recovery phrase brings a removed install back as a new device. The page drops
/// the root key right after it.
#[test]
fn an_install_recovered_with_the_seed_phrase_signs_as_its_new_device() {
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let keys = phrase_root_keys();
    let mut install = Install::from(removed_install(&mut server, &keys));
    let (phone, _) = enroll_root(&mut server, &keys);
    let phone_id = enrollment(&phone).device_id;

    let Install { host, state } = &mut install;
    let started = start_recovery(host, state, false);
    let done = drive_workflow(host, state, &mut server, started);
    assert_eq!(done["lastWorkflowResult"]["ok"], true, "{done}");
    assert_eq!(last_signer(&server), Value::Null);
    let new_id = enrollment(host).device_id;
    install.expect_signed(&mut server, &keys, no_root_key, Some(&new_id), &phone_id);
}

/// The groups of the user get their new key from this install as well.
#[test]
fn a_removed_device_rotates_no_group_with_the_root_key() {
    let (mut server, keys) = setup();
    let (host, mut state) = removed_install(&mut server, &keys);
    let asked = call_ok(
        &host,
        &mut state,
        "remoteOrgWorkflow",
        &json!({
            "operation": "flushPersonalOrgRotation",
            "organizationId": "org-personal",
            "userId": TEST_USER_ID,
            "rootSigningPublicKeyBase64": keys.verify,
            "rootRecoveryPublicKeyBase64": keys.encap,
            "actor": root_key(&keys),
            "currentKeyEpoch": 2,
        }),
    );
    assert!(asked["pendingHttpRequestId"].is_null(), "{asked}");
    let result = &asked["lastWorkflowResult"];
    assert_eq!(result["errorCode"], "device_removed", "{asked}");
}
