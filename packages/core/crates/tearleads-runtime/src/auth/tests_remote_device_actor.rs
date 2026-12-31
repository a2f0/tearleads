//! Which key signs a change to the user's devices: that of the device enrolled here,
//! and the root key where none ever was, or where the limits of the list leave the
//! change to it. The page offers the root key whenever it holds it.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use super::*;
use crate::auth::tests_remote_pairing_fixtures::{
    enroll_device, new_install, serve_request, signed_in_install,
};
use crate::auth::tests_remote_pairing_recovery::start_inspected_pairing;
use crate::auth::tests_remote_unanswered_enrollment::{
    advance_to_device_state_put, deliver_network_drop, start_enroll,
};
use crate::remote::tests_remote_unanswered_recovery::{phrase_root_keys, start_recovery};
use crate::sync::tests_sync_credentials_device::{removed_install, run_sql};

#[path = "tests_remote_device_limits.rs"]
mod device_limits;

#[path = "tests_remote_device_refused_enrollment.rs"]
mod refused_enrollment;

#[path = "tests_remote_device_unanswered_enrollment.rs"]
mod unanswered_enrollment;

/// The last one takes the device away that the others are about.
const CHANGES: [&str; 4] = [
    "renameDevice",
    "updateDeviceDescriptor",
    "approveDevicePairing",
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
    /// What the last change asked the page to do.
    effects: Value,
}

impl From<(NativeCallbackHost, WasmEngineState)> for Install {
    fn from((host, state): (NativeCallbackHost, WasmEngineState)) -> Self {
        Self {
            host,
            state,
            effects: Value::Null,
        }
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
        let pairing_id = (operation == "approveDevicePairing").then(|| {
            let (new, mut new_state) = new_install(server, false);
            start_inspected_pairing(&new, &mut new_state, &self.host, &mut self.state, server)
        });
        let (v, e) = keys.pub_bytes();
        let op = match operation {
            "renameDevice" => {
                tearleads_proto::engine::v1::RemoteAuthWorkflowOperation::RenameDevice
            }
            "updateDeviceDescriptor" => {
                tearleads_proto::engine::v1::RemoteAuthWorkflowOperation::UpdateDeviceDescriptor
            }
            "approveDevicePairing" => {
                tearleads_proto::engine::v1::RemoteAuthWorkflowOperation::ApproveDevicePairing
            }
            "removeDevice" => {
                tearleads_proto::engine::v1::RemoteAuthWorkflowOperation::RemoveDevice
            }
            other => panic!("unexpected device actor operation: {other}"),
        };
        let mut req = crate::test_host::auth_device_req(op, TEST_USER_ID, (&v, &e));
        req.actor = Some(if offer(keys)["kind"] == "root" {
            let fp = keys.open_identity(&self.host, &mut self.state);
            crate::test_host::root_device_actor(&fp)
        } else {
            crate::test_host::enrolled_device_actor()
        });
        match operation {
            "renameDevice" => {
                req.target_device_id = Some(target.to_owned());
                req.label = Some("Renamed".to_owned());
            }
            "updateDeviceDescriptor" => {
                req.target_device_id = Some(target.to_owned());
                req.descriptor = Some(tearleads_proto::engine::v1::RemoteDeviceDescriptor {
                    platform: tearleads_proto::engine::v1::RemoteDevicePlatform::Web as i32,
                    os: Some("Linux".to_owned()),
                });
            }
            "approveDevicePairing" => req.pairing_id = pairing_id,
            "removeDevice" => req.target_device_id = Some(target.to_owned()),
            _ => unreachable!(),
        }
        let started = crate::test_host::remote_auth_proto(&self.host, &mut self.state, &req);
        let is_sent = started.pending_http_request_id.is_some();
        let done = crate::auth::tests_remote_pairing_fixtures::drive_workflow_proto(
            &self.host,
            &mut self.state,
            server,
            started,
        );
        let done_json = crate::test_host::proto_status_to_test_json(&done);
        self.effects = done_json["effects"].clone();
        (is_sent, done_json["lastWorkflowResult"].clone())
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

    /// Asks for every change with the root key, and expects that nothing is sent.
    /// Lists the changes that the server got, so that all of them are shown.
    fn expect_refused(
        &mut self,
        server: &mut MockAuthServer,
        keys: &RootKeys,
        code: &str,
        target: &str,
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
            assert!(!is_sent, "{operation}");
        }
        assert_eq!(taken, [""; 0], "signed with the root key ({code})");
    }

    /// As `expect_refused`, for an install that has not heard of its removal. It finds
    /// out as it reads the devices it is about to change, and remembers it. Each
    /// change starts from what was stored before that.
    fn expect_finds_removal(
        &mut self,
        server: &mut MockAuthServer,
        keys: &RootKeys,
        operations: &[&str],
        target: &str,
    ) {
        let copy = "AS SELECT * FROM \"user_device_enrollments\"";
        run_sql(&self.host, &format!("CREATE TABLE \"unheard\" {copy}"));
        let mut taken = Vec::new();
        for operation in operations {
            let back = "INSERT OR REPLACE INTO \"user_device_enrollments\"";
            run_sql(&self.host, &format!("{back} SELECT * FROM \"unheard\""));
            let before = server.links.len();
            let (is_sent, result) = self.ask(server, keys, root_key, operation, target);
            if server.links.len() != before {
                taken.push(*operation);
                continue;
            }
            assert_eq!(result["errorCode"], "device_removed", "{result}");
            assert!(is_sent, "{operation}");
            let told = self.effects.to_string();
            assert!(told.contains("\"runtime\""), "the page looks again: {told}");
            let row = enrollment(&self.host);
            assert_eq!(row.status, DeviceEnrollmentStatus::Removed, "{operation}");
            assert_eq!(row.signing_private_key, "", "{operation}");
        }
        assert_eq!(taken, [""; 0], "signed with the root key");
    }

    /// Asks for the user's groups to get a new key, with the root key.
    fn rotate_groups(&mut self, server: &mut MockAuthServer, keys: &RootKeys) -> (bool, Value) {
        let started = call_ok(
            &self.host,
            &mut self.state,
            "remoteOrgWorkflow",
            &json!({
                "operation": "flushPersonalOrgRotation",
                "organizationId": "org-personal",
                "userId": TEST_USER_ID,
                "rootSigningPublicKeyBase64": keys.verify,
                "rootRecoveryPublicKeyBase64": keys.encap,
                "actor": root_key(keys),
                "currentKeyEpoch": 2,
            }),
        );
        let is_sent = !started["pendingHttpRequestId"].is_null();
        let done = drive_workflow(&self.host, &mut self.state, server, started);
        self.effects = done["effects"].clone();
        (is_sent, done["lastWorkflowResult"].clone())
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
    let Install { host, state, .. } = install;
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
    install.expect_refused(&mut server, &keys, "device_removed", &phone_id);
}

#[test]
fn a_removed_device_that_has_not_heard_of_it_changes_no_devices() {
    let (mut server, keys) = setup();
    let mut install = Install::from(enroll_root(&mut server, &keys));
    go_live(&install.host, &mut install.state);
    let phone_id = remove_from_a_phone(&mut server, &keys, &install.host).device_id;
    install.expect_finds_removal(&mut server, &keys, &CHANGES, &phone_id);
    assert!(!is_live(&install.state), "live sync holds no keys");
}

/// A list without this device is not one that has it as removed. It still has to be
/// active to sign.
#[test]
fn a_device_that_the_list_does_not_name_changes_no_devices() {
    let (mut server, keys) = setup();
    let mut install = Install::from(enroll_root(&mut server, &keys));
    let listed_id = enrollment(&install.host).device_id;
    let unlisted = "UPDATE \"user_device_enrollments\" SET device_id = 'unlisted'";
    run_sql(&install.host, unlisted);
    install.expect_finds_removal(&mut server, &keys, &CHANGES, &listed_id);
}

/// An install whose first enrollment the server took and then removed again, of which
/// the install has heard neither. Returns the phone that removed it as well.
fn removed_before_it_knew(
    server: &mut MockAuthServer,
    keys: &RootKeys,
) -> (Install, NativeCallbackHost) {
    let mut phone = Install::from(enroll_root(server, keys));
    let mut install = Install::from(signed_in_install(server, keys));
    let device_id = leave_unanswered(&mut install, server, keys, true);
    let (_, removed) = phone.ask(server, keys, no_root_key, "removeDevice", &device_id);
    assert_eq!(removed["ok"], true, "{removed}");
    (install, phone.host)
}

#[test]
fn a_device_that_was_removed_before_it_knew_of_itself_changes_no_devices() {
    let (mut server, keys) = setup();
    let (mut install, phone) = removed_before_it_knew(&mut server, &keys);
    let phone_id = enrollment(&phone).device_id;
    install.expect_finds_removal(&mut server, &keys, &CHANGES, &phone_id);
}

/// The first enrollment was stored without a state of the chain, and so was its removal
/// when the install heard of both. The next one is still not a first enrollment.
#[test]
fn an_enrollment_after_one_that_was_never_confirmed_does_not_bring_the_root_key_back() {
    let (mut server, keys) = setup();
    let (mut install, phone) = removed_before_it_knew(&mut server, &keys);
    let phone_id = enrollment(&phone).device_id;
    let Install { host, state, .. } = &mut install;
    let started = start_enroll(host, state, &keys);
    let heard = drive_workflow(host, state, &mut server, started);
    assert_eq!(heard["lastWorkflowResult"]["data"]["outcome"], "removed");
    assert_eq!(enrollment(host).status, DeviceEnrollmentStatus::Removed);

    let _ = leave_unanswered(&mut install, &mut server, &keys, false);
    install.expect_refused(&mut server, &keys, "enrollment_required", &phone_id);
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
    install.expect_refused(&mut server, &keys, "enrollment_required", &phone_id);

    let Install { host, state, .. } = &mut install;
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
        install.expect_refused(&mut server, &keys, "device_unreadable", &phone_id);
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

        let Install { host, state, .. } = &mut install;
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

    let Install { host, state, .. } = &mut install;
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
    let mut install = Install::from(removed_install(&mut server, &keys));
    let (is_sent, result) = install.rotate_groups(&mut server, &keys);
    assert!(!is_sent, "{result}");
    assert_eq!(result["errorCode"], "device_removed", "{result}");
}

/// That is no incident, so who shows those is not told of one.
#[test]
fn a_group_rotation_that_nobody_can_sign_is_no_incident() {
    let cases = [
        ("pending", "enrollment_required"),
        ("unknown", "device_unreadable"),
    ];
    for (stored, code) in cases {
        let (mut server, keys) = setup();
        let mut install = Install::from(enroll_root(&mut server, &keys));
        let store = format!("UPDATE \"user_device_enrollments\" SET status = '{stored}'");
        run_sql(&install.host, &store);
        let (_, result) = install.rotate_groups(&mut server, &keys);
        assert_eq!(result["errorCode"], code, "{result}");
        let told = install.effects.to_string();
        assert!(!told.contains("system-monitor"), "{told}");
    }
}

/// It reads the user's devices first, and goes no further.
#[test]
fn a_removed_device_that_has_not_heard_of_it_rotates_no_group() {
    for knew_of_itself in [true, false] {
        let (mut server, keys) = setup();
        let mut install = if knew_of_itself {
            let install = Install::from(enroll_root(&mut server, &keys));
            let _ = remove_from_a_phone(&mut server, &keys, &install.host);
            install
        } else {
            removed_before_it_knew(&mut server, &keys).0
        };
        let (_, result) = install.rotate_groups(&mut server, &keys);
        assert_eq!(result["errorCode"], "device_removed", "{result}");
        let row = enrollment(&install.host);
        assert_eq!(row.status, DeviceEnrollmentStatus::Removed);
    }
}
