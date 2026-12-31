//! An install whose enrollment got no answer, while the server took it. Another device
//! or the install itself removes the device that it does not know of yet.

use super::*;
use crate::auth::tests_remote_auth_ops::deliver_json;
use crate::auth::tests_remote_unanswered_enrollment::active_chain_device_ids;
use crate::sync::tests_sync_credentials_device::install_root_key;

impl Install {
    /// The devices that the list shows as the one in use.
    fn listed_as_this_one(&mut self, server: &mut MockAuthServer, keys: &RootKeys) -> Vec<Value> {
        let fp = keys.open_identity(&self.host, &mut self.state);
        let req = keys.list_devices_req(Some(&fp));
        let started = crate::test_host::remote_auth_proto(&self.host, &mut self.state, &req);
        let done = crate::auth::tests_remote_pairing_fixtures::drive_workflow_proto(
            &self.host,
            &mut self.state,
            server,
            started,
        );
        let data = crate::test_host::parse_workflow_data_json(
            crate::test_host::last_remote_workflow_result(&done),
        );
        let shown = data["devices"]
            .as_array()
            .expect("a list of devices")
            .iter();
        shown
            .filter(|device| device["isCurrentDevice"] == true)
            .map(|device| device["deviceId"].clone())
            .collect()
    }
}

/// The page warns before the device in use is removed, and signs out after it. It
/// learns from the list and from the result which one that is.
#[test]
fn an_install_that_removes_its_own_unconfirmed_device_stops_as_any_other() {
    let (mut server, keys) = setup();
    let (phone, _) = enroll_root(&mut server, &keys);
    let phone_id = enrollment(&phone).device_id;
    let mut install = Install::from(signed_in_install(&mut server, &keys));
    let own_id = leave_unanswered(&mut install, &mut server, &keys, true);
    let live = install_root_key(&install.host, &mut install.state, &keys);
    assert!(live.is_ok(), "{live:?}");
    let listed = install.listed_as_this_one(&mut server, &keys);

    let (_, gone) = install.ask(&mut server, &keys, Offer::Root, "removeDevice", &own_id);
    assert_eq!(gone["data"]["removedDeviceId"], own_id, "{gone}");
    let row = enrollment(&install.host);
    let left = (
        gone["data"]["removedCurrentDevice"] == true,
        row.status,
        row.signing_private_key.is_empty() && row.encapsulation_secret_key.is_empty(),
        is_live(&install.state),
    );
    let stopped = (true, DeviceEnrollmentStatus::Removed, true, false);
    assert_eq!(left, stopped, "result, record, wiped keys, live sync");
    assert_eq!(listed, [json!(own_id)]);

    let refused = install_root_key(&install.host, &mut install.state, &keys).unwrap_err();
    assert!(
        refused.message.starts_with("[device_removed]"),
        "{refused:?}"
    );
    install.expect_refused(&mut server, &keys, "device_removed", &phone_id);
    let (is_sent, result) = install.rotate_groups(&mut server, &keys);
    assert_eq!(result["errorCode"], "device_removed", "{result}");
    assert!(!is_sent);
}

/// The server takes an enrollment late, after it refused the next try with the same
/// keys. They are gone here by then, so nobody is signed out with that device.
#[test]
fn a_device_that_the_install_gave_up_is_not_listed_as_the_one_in_use() {
    let (mut server, keys) = setup();
    let mut install = Install::from(removed_install(&mut server, &keys));
    let Install { host, state, .. } = &mut install;
    let started = start_enroll(host, state, &keys);
    let (at_put, late) = advance_to_device_state_put(host, state, &mut server, started, false);
    let _ = deliver_network_drop(host, state, late.id);
    let device_id = enrollment(host).device_id;
    let again = start_enroll(host, state, &keys);
    let (_, put) = advance_to_device_state_put(host, state, &mut server, again, false);
    let _ = deliver_json(host, state, put.id, 403, &json!({ "error": "refused" }));
    assert_eq!(enrollment(host).status, DeviceEnrollmentStatus::Removed);

    assert_eq!(serve_request(&mut server, &at_put, late.id).0, 200);
    assert!(active_chain_device_ids(&server).contains(&device_id));
    let listed = install.listed_as_this_one(&mut server, &keys);
    assert_eq!(listed, Vec::<Value>::new());
}

/// The removal of another device leaves the pending keys alone.
#[test]
fn an_unconfirmed_device_is_still_enrolled_after_another_was_removed() {
    let (mut server, keys) = setup();
    let (phone, _) = enroll_root(&mut server, &keys);
    let phone_id = enrollment(&phone).device_id;
    let mut install = Install::from(signed_in_install(&mut server, &keys));
    let own_id = leave_unanswered(&mut install, &mut server, &keys, true);
    let (_, gone) = install.ask(&mut server, &keys, Offer::Root, "removeDevice", &phone_id);
    assert_eq!(gone["data"]["removedCurrentDevice"], false, "{gone}");
    assert_eq!(
        enrollment(&install.host).status,
        DeviceEnrollmentStatus::Pending
    );

    let Install { host, state, .. } = &mut install;
    enroll_device(host, state, &mut server, &keys);
    let row = enrollment(host);
    assert_eq!(row.status, DeviceEnrollmentStatus::Enrolled);
    assert_eq!(row.device_id, own_id);
}

/// A removed install that was enrolled again. The page signs it in with the root key,
/// so that the enrollment can be finished, with the device that it began with.
#[test]
fn an_unanswered_enrollment_after_a_removal_adds_no_other_device() {
    let cases = [
        (false, false, "enrolled", 1),
        (true, false, "enrolled", 0),
        (true, true, "removed", 0),
    ];
    for (is_carried_out, is_removed_again, outcome, added) in cases {
        let (mut server, keys) = setup();
        let mut install = Install::from(removed_install(&mut server, &keys));
        let mut phone = Install::from(enroll_root(&mut server, &keys));
        let device_id = leave_unanswered(&mut install, &mut server, &keys, is_carried_out);
        assert!(enrollment(&install.host).chain_version > 0);
        if is_removed_again {
            let (_, removed) = phone.ask(
                &mut server,
                &keys,
                Offer::Enrolled,
                "removeDevice",
                &device_id,
            );
            assert_eq!(removed["ok"], true, "{removed}");
        }

        let before = server.links.len();
        let Install { host, state, .. } = &mut install;
        let again = start_enroll(host, state, &keys);
        let done = drive_workflow(host, state, &mut server, again);
        let result = &done["lastWorkflowResult"]["data"];
        assert_eq!(result["outcome"], outcome, "{done}");
        assert_eq!(result["deviceId"], device_id, "{done}");
        assert_eq!(server.links.len(), before + added, "{outcome}");
        let row = enrollment(host);
        assert_eq!(row.status.as_str(), outcome);
        assert_eq!(row.device_id, device_id);
    }
}
