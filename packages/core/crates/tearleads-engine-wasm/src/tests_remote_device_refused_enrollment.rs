//! A removed install whose next enrollment the server refuses, after an earlier try
//! that got no answer. It must still know that its device was removed.

use super::*;
use crate::tests_remote_auth_ops::deliver_json;
use crate::tests_sync_credentials_device::install_root_key;

/// Drives an enrollment or a recovery up to its device state, which the server refuses.
fn refuse(install: &mut Install, server: &mut MockAuthServer, started: Value) {
    let Install { host, state, .. } = install;
    let (_, put) = advance_to_device_state_put(host, state, server, started, false);
    let forbidden = json!({ "error": "forbidden" });
    let refused = deliver_json(host, state, put.id, 403, &forbidden);
    // A recovery signs out again.
    let refused = drive_workflow(host, state, server, refused);
    assert_eq!(refused["lastWorkflowResult"]["ok"], false, "{refused}");
}

/// Returns the removed install, and a phone that is still enrolled.
fn refused_after_no_answer(
    server: &mut MockAuthServer,
    keys: &RootKeys,
) -> (Install, NativeCallbackHost) {
    let mut install = Install::from(removed_install(server, keys));
    let (phone, _) = enroll_root(server, keys);
    let _ = leave_unanswered(&mut install, server, keys, false);
    let again = start_enroll(&install.host, &mut install.state, keys);
    refuse(&mut install, server, again);
    (install, phone)
}

fn expect_no_live_sync(install: &mut Install, keys: &RootKeys) {
    let refused = install_root_key(&install.host, &mut install.state, keys);
    assert_eq!(refused["code"], "device_removed", "{refused}");
    assert!(!is_live(&install.state), "live sync holds no keys");
}

#[test]
fn a_refused_enrollment_leaves_a_removed_device_no_device_changes() {
    let (mut server, keys) = setup();
    let (mut install, phone) = refused_after_no_answer(&mut server, &keys);
    let phone_id = enrollment(&phone).device_id;
    install.expect_refused(&mut server, &keys, "device_removed", &phone_id);
}

#[test]
fn a_refused_enrollment_leaves_a_removed_device_no_group_rotation() {
    let (mut server, keys) = setup();
    let (mut install, _) = refused_after_no_answer(&mut server, &keys);
    let (is_sent, result) = install.rotate_groups(&mut server, &keys);
    assert_eq!(result["errorCode"], "device_removed", "{result}");
    assert!(!is_sent, "{result}");
}

#[test]
fn a_refused_enrollment_leaves_a_removed_device_no_live_sync() {
    let (mut server, keys) = setup();
    let (mut install, _) = refused_after_no_answer(&mut server, &keys);
    expect_no_live_sync(&mut install, &keys);
}

/// The refused keys are gone, and the install can still become a new device.
#[test]
fn an_install_can_enroll_again_after_a_refused_enrollment() {
    let (mut server, keys) = setup();
    let (mut install, phone) = refused_after_no_answer(&mut server, &keys);
    let Install { host, state, .. } = &mut install;
    let row = enrollment(host);
    assert_eq!(row.status, DeviceEnrollmentStatus::Removed);
    assert_eq!(row.signing_private_key, "");
    assert_eq!(row.encapsulation_secret_key, "");

    enroll_device(host, state, &mut server, &keys);
    let again = enrollment(host);
    assert_eq!(again.status, DeviceEnrollmentStatus::Enrolled);
    assert_ne!(again.device_id, row.device_id);
    let phone_id = enrollment(&phone).device_id;
    let own_id = Some(again.device_id.as_str());
    install.expect_signed(&mut server, &keys, root_key, own_id, &phone_id);
}

/// The recovery reads that the first enrollment went through and was removed again.
/// Its refusal puts back what was stored before, but not without the removal.
#[test]
fn a_refused_recovery_keeps_the_removal_that_it_found() {
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let keys = phrase_root_keys();
    let (mut install, _) = removed_before_it_knew(&mut server, &keys);
    let first = enrollment(&install.host);
    assert_eq!(first.chain_version, 0);
    let started = start_recovery(&install.host, &mut install.state, false);
    refuse(&mut install, &mut server, started);

    let row = enrollment(&install.host);
    assert_eq!(row.status, DeviceEnrollmentStatus::Removed);
    assert_eq!(row.device_id, first.device_id);
    assert_eq!(row.signing_private_key, "");
    expect_no_live_sync(&mut install, &keys);
}
