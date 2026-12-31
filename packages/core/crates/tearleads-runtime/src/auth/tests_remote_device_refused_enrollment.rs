//! A removed install whose next enrollment or recovery the server refuses. It must
//! still know that its device was removed, and only then.

use tearleads_engine::auth::device_enrollment::MAX_DEVICE_STATE_CONFLICT_ATTEMPTS;

use super::*;
use crate::auth::tests_remote_auth_ops::deliver_json;
use crate::auth::tests_remote_unanswered_enrollment::{active_chain_device_ids, read_enrollment};
use crate::org::tests_remote_unanswered_rotation::pending;
use crate::sync::tests_sync_credentials_device::install_root_key;

#[path = "tests_remote_device_found_removal.rs"]
mod found_removal;

#[path = "tests_remote_pairing_again.rs"]
mod pairing_again;

/// A refusal of the device state itself.
const FORBIDDEN: (u16, &str) = (403, "user_device_state_unauthorized");
/// Somebody else has changed the devices in the meantime.
const CONFLICT: (u16, &str) = (409, "user_device_state_conflict");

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
    install.effects = refused["effects"].clone();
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

/// An install with live sync, whose keys the recovery phrase has.
fn live_install() -> (MockAuthServer, RootKeys, Install) {
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let keys = phrase_root_keys();
    let (host, mut state) = enroll_root(&mut server, &keys);
    go_live(&host, &mut state);
    (server, keys, Install::from((host, state)))
}

/// The same, but a phone removed its device. It has not heard of that.
fn removed_live_install() -> (MockAuthServer, RootKeys, Install, String) {
    let (mut server, keys, install) = live_install();
    let device_id = enrollment(&install.host).device_id;
    let _ = remove_from_a_phone(&mut server, &keys, &install.host);
    (server, keys, install, device_id)
}

/// The install knows that `device_id` was removed, and holds none of its keys.
fn expect_removed(install: &Install, device_id: &str) {
    let row = enrollment(&install.host);
    assert_eq!(row.status, DeviceEnrollmentStatus::Removed);
    assert_eq!(row.device_id, device_id);
    assert_eq!(row.signing_private_key, "");
    assert_eq!(row.encapsulation_secret_key, "");
    assert_eq!(row.key_epoch_secrets, "[]");
}

/// The same, and live sync has ended with it. The page has to look again.
fn expect_stopped(install: &mut Install, keys: &RootKeys, device_id: &str) {
    expect_removed(install, device_id);
    assert!(!is_live(&install.state), "live sync holds no keys");
    let told = install.effects.to_string();
    assert!(told.contains("\"runtime\""), "{told}");
    expect_no_live_sync(install, keys);
}

fn expect_no_live_sync(install: &mut Install, keys: &RootKeys) {
    let refused = install_root_key(&install.host, &mut install.state, keys).unwrap_err();
    assert!(
        refused.message.starts_with("[device_removed]"),
        "{refused:?}"
    );
    assert!(!is_live(&install.state), "live sync holds no keys");
}

/// Lets the store fail for changes of the stored device that match `condition`.
fn fail_changes(host: &NativeCallbackHost, condition: &str) {
    run_sql(
        host,
        &format!(
            r#"CREATE TRIGGER "full" BEFORE UPDATE ON "user_device_enrollments" WHEN {condition}
               BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END"#
        ),
    );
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
    install.expect_signed(&mut server, &keys, Offer::Root, own_id, &phone_id);
}

/// The recovery reads that the first enrollment went through and was removed again.
/// Its refusal puts back what was stored before, but not without the removal.
#[test]
fn a_refused_recovery_keeps_the_removal_that_it_found() {
    for refusal in [FORBIDDEN, CONFLICT] {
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

/// The same goes for an enrolled device, also if the recovery removes the others.
#[test]
fn a_refused_recovery_keeps_the_removal_of_an_enrolled_device() {
    for refusal in [FORBIDDEN, CONFLICT] {
        for remove_others in [false, true] {
            let (mut server, keys, mut install, device_id) = removed_live_install();
            let started = start_recovery(&install.host, &mut install.state, remove_others);
            refuse(&mut install, &mut server, started, refusal);
            expect_stopped(&mut install, &keys, &device_id);
        }
    }
}

/// The recovery reads the devices first, and fails at the keys. It asks for no change
/// of the devices then.
#[test]
fn a_recovery_keeps_the_removal_that_it_found_before_it_failed() {
    let (mut server, keys, mut install, device_id) = removed_live_install();
    let Install { host, state, .. } = &mut install;
    server.key_answer = Some((503, json!({ "error": "unavailable" })));
    let started = start_recovery(host, state, false);
    let failed = drive_workflow(host, state, &mut server, started);
    assert_eq!(failed["lastWorkflowResult"]["ok"], false, "{failed}");
    assert_eq!(failed["lastWorkflowResult"]["status"], 503, "{failed}");
    install.effects = failed["effects"].clone();
    expect_stopped(&mut install, &keys, &device_id);
}

/// The write fails, for example on a full disk, so the record still has the device as
/// enrolled. Live sync does not go by that.
#[test]
fn live_sync_stops_after_a_removal_that_cannot_be_stored() {
    let (mut server, keys, mut install, _) = removed_live_install();
    fail_changes(&install.host, "TRUE");
    let phone_id = &active_chain_device_ids(&server)[0];
    let (_, refused) = install.ask(
        &mut server,
        &keys,
        Offer::Enrolled,
        "renameDevice",
        phone_id,
    );
    assert_eq!(refused["errorCode"], "device_removed", "{refused}");
    assert_eq!(
        enrollment(&install.host).status,
        DeviceEnrollmentStatus::Enrolled
    );
    assert!(!is_live(&install.state), "live sync holds no keys");
}

/// It is cancelled while it signs out again, after the refusal.
#[test]
fn a_recovery_that_is_cancelled_keeps_the_removal_that_it_found() {
    let (mut server, _, mut install, device_id) = removed_live_install();
    let Install { host, state, .. } = &mut install;
    let started = start_recovery(host, state, false);
    let (_, put) = advance_to_device_state_put(host, state, &mut server, started, false);
    let body = json!({ "code": FORBIDDEN.1, "error": "refused" });
    let refused = deliver_json(host, state, put.id, FORBIDDEN.0, &body);
    assert!(pending(&refused).is_some(), "it signs out: {refused}");
    let offline = crate::test_host::sync_set_online_proto(host, state, false);
    assert!(
        offline.effects.iter().any(|eff| matches!(
            &eff.effect,
            Some(tearleads_proto::engine::v1::host_effect::Effect::InvalidateSlices(s))
                if s.slice_keys.iter().any(|k| k == "runtime")
        )),
        "the page looks again: {offline:?}"
    );
    let row = enrollment(host);
    assert_eq!(row.status, DeviceEnrollmentStatus::Removed);
    assert_eq!(row.device_id, device_id);
}

/// The server may have added the new device, so its keys stay. The next try goes on
/// with them.
#[test]
fn a_recovery_without_an_answer_keeps_its_keys_after_it_found_a_removal() {
    let (mut server, _, mut install, removed_id) = removed_live_install();
    let Install { host, state, .. } = &mut install;
    let started = start_recovery(host, state, false);
    let (at_put, put) = advance_to_device_state_put(host, state, &mut server, started, false);
    let _ = serve_request(&mut server, &at_put, put.id);
    let dropped = deliver_network_drop(host, state, put.id);
    let _ = crate::auth::tests_remote_pairing_fixtures::drive_workflow_proto(
        host,
        state,
        &mut server,
        dropped,
    );
    let row = enrollment(host);
    assert_eq!(row.status, DeviceEnrollmentStatus::Pending);
    assert_ne!(row.device_id, removed_id);
    assert!(!is_live(state), "live sync holds no keys");

    let before = server.links.len();
    let again = start_recovery(host, state, false);
    let done = drive_workflow(host, state, &mut server, again);
    assert_eq!(done["lastWorkflowResult"]["ok"], true, "{done}");
    assert_eq!(server.links.len(), before);
    assert_eq!(enrollment(host).status, DeviceEnrollmentStatus::Enrolled);
    assert_eq!(enrollment(host).device_id, row.device_id);
}

/// Nobody removed this device, so the user can go on with it.
#[test]
fn a_refused_recovery_gives_back_the_device_that_it_would_have_replaced() {
    for refusal in [FORBIDDEN, CONFLICT] {
        let (mut server, _, mut install) = live_install();
        let before = enrollment(&install.host);
        let started = start_recovery(&install.host, &mut install.state, true);
        refuse(&mut install, &mut server, started, refusal);
        assert_eq!(enrollment(&install.host), before, "{refusal:?}");
        assert!(is_live(&install.state), "{refusal:?}");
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
    let _ = crate::auth::tests_remote_pairing_fixtures::drive_workflow_proto(
        host,
        state,
        &mut server,
        dropped,
    );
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
