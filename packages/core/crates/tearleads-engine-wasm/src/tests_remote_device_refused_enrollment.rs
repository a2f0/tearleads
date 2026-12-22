//! A removed install whose next enrollment the server refuses, after an earlier try
//! that got no answer. It must still know that its device was removed.

use tearleads_engine::auth::device_enrollment::MAX_DEVICE_STATE_CONFLICT_ATTEMPTS;

use super::*;
use crate::tests_remote_auth_ops::deliver_json;
use crate::tests_remote_unanswered_enrollment::read_enrollment;
use crate::tests_sync_credentials_device::install_root_key;

/// A refusal of the device state itself.
const FORBIDDEN: (u16, &str) = (403, "user_device_state_unauthorized");

/// Drives an enrollment or a recovery up to its device state, which the server refuses.
fn refuse(
    install: &mut Install,
    server: &mut MockAuthServer,
    started: Value,
    (http_status, code): (u16, &str),
) {
    let Install { host, state, .. } = install;
    // After a conflict it reads the list again and goes on, up to a limit.
    let tries = if http_status == 409 {
        MAX_DEVICE_STATE_CONFLICT_ATTEMPTS
    } else {
        1
    };
    let body = json!({ "code": code, "error": "refused" });
    let refused = (0..tries).fold(started, |status, _| {
        let (_, put) = advance_to_device_state_put(host, state, server, status, false);
        deliver_json(host, state, put.id, http_status, &body)
    });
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
    refuse(&mut install, server, again, FORBIDDEN);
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
    for refusal in [FORBIDDEN, (409, "user_device_state_conflict")] {
        let mut server = MockAuthServer::new(TEST_USER_ID);
        let keys = phrase_root_keys();
        let (mut install, _) = removed_before_it_knew(&mut server, &keys);
        let first = enrollment(&install.host);
        assert_eq!(first.chain_version, 0);
        let started = start_recovery(&install.host, &mut install.state, false);
        refuse(&mut install, &mut server, started, refusal);

        let row = enrollment(&install.host);
        assert_eq!(row.status, DeviceEnrollmentStatus::Removed, "{refusal:?}");
        assert_eq!(row.device_id, first.device_id);
        assert_eq!(row.signing_private_key, "");
        expect_no_live_sync(&mut install, &keys);
    }
}

/// The device is not refused, so the same one can still be enrolled. Until then nobody
/// signs.
#[test]
fn a_refusal_that_is_not_about_the_device_keeps_it_for_the_next_try() {
    let (mut server, keys) = setup();
    let mut install = Install::from(removed_install(&mut server, &keys));
    let (phone, _) = enroll_root(&mut server, &keys);
    let device_id = leave_unanswered(&mut install, &mut server, &keys, false);
    let refusals = [
        (401, "session_refresh_required"),
        (402, "sync_disabled"),
        (403, "organization_two_factor_required"),
        (408, "timeout"),
        (429, "too_many_requests"),
    ];
    for refusal in refusals {
        let again = start_enroll(&install.host, &mut install.state, &keys);
        refuse(&mut install, &mut server, again, refusal);
        let row = enrollment(&install.host);
        assert_eq!(row.status, DeviceEnrollmentStatus::Pending, "{refusal:?}");
        assert_eq!(row.device_id, device_id, "{refusal:?}");
    }
    let phone_id = enrollment(&phone).device_id;
    install.expect_refused(&mut server, &keys, "enrollment_required", &phone_id);

    let Install { host, state, .. } = &mut install;
    enroll_device(host, state, &mut server, &keys);
    let row = enrollment(host);
    assert_eq!(row.status, DeviceEnrollmentStatus::Enrolled);
    assert_eq!(row.device_id, device_id);
}

/// A first enrollment takes nobody's place, so nothing has to be remembered.
#[test]
fn a_first_enrollment_leaves_nothing_after_any_refusal() {
    let (mut server, keys) = setup();
    let _phone = enroll_root(&mut server, &keys);
    let mut install = Install::from(signed_in_install(&mut server, &keys));
    for refusal in [FORBIDDEN, (429, "too_many_requests")] {
        let _ = leave_unanswered(&mut install, &mut server, &keys, false);
        let again = start_enroll(&install.host, &mut install.state, &keys);
        refuse(&mut install, &mut server, again, refusal);
        assert_eq!(read_enrollment(&install.host), None, "{refusal:?}");
    }
}

/// An install that never had a device is not locked out by a refusal either: the phrase
/// recovers it at the next try, as a new device.
#[test]
fn a_new_install_recovers_at_the_next_try_after_a_refused_one() {
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let keys = phrase_root_keys();
    let _phone = enroll_root(&mut server, &keys);
    let mut install = Install::from(new_install(&mut server, false));
    let Install { host, state, .. } = &mut install;
    let started = start_recovery(host, state, false);
    let (_, put) = advance_to_device_state_put(host, state, &mut server, started, true);
    let dropped = deliver_network_drop(host, state, put.id);
    let _ = drive_workflow(host, state, &mut server, dropped);
    let first_id = enrollment(host).device_id;

    let again = start_recovery(&install.host, &mut install.state, false);
    refuse(&mut install, &mut server, again, FORBIDDEN);
    let row = enrollment(&install.host);
    assert_eq!(row.status, DeviceEnrollmentStatus::Removed);
    assert_eq!(row.device_id, first_id);

    let Install { host, state, .. } = &mut install;
    let started = start_recovery(host, state, false);
    let done = drive_workflow(host, state, &mut server, started);
    assert_eq!(done["lastWorkflowResult"]["ok"], true, "{done}");
    let row = enrollment(host);
    assert_eq!(row.status, DeviceEnrollmentStatus::Enrolled);
    assert_ne!(row.device_id, first_id);
}
