//! A recovery that finds that this install's device was removed. Nothing brings the
//! keys of that device back, whatever goes wrong afterwards.

use std::cell::{Cell, RefCell};

use super::*;
use crate::auth::tests_remote_pairing_fixtures::{answer_request, start_sync};
use crate::commands::dispatch_engine_command_with_state;
use crate::org::tests_remote_unanswered_rotation::Request;
use crate::remote::tests_remote_unanswered_recovery::read_rotation_marker;
use crate::test_host::FaultySqlHost;

impl Install {
    /// Starts a recovery, which reads that the device was removed.
    fn find_removal(&mut self, server: &mut MockAuthServer) -> (Value, Request) {
        let started = start_recovery(&self.host, &mut self.state, false);
        self.read_list(server, started)
    }

    /// Goes on with a recovery until it has read the devices and asks for the user's keys.
    fn read_list(&mut self, server: &mut MockAuthServer, started: Value) -> (Value, Request) {
        let Self { host, state, .. } = self;
        let mut status = started;
        for _ in 0..8 {
            let request = pending(&status).expect("a request");
            if request.url.ends_with("/auth/device-state/keys") {
                let told = status["effects"].to_string();
                assert!(!told.contains("\"runtime\""), "it goes on: {told}");
                return (status, request);
            }
            status = answer_request(host, state, server, &status, request.id);
        }
        panic!("the recovery never asked for the keys");
    }

    /// Tells a recovery that the list has changed since it was read.
    fn deliver_conflict(&mut self, put: &Request) -> Value {
        let body = json!({ "code": CONFLICT.1, "error": "conflict" });
        deliver_json(&self.host, &mut self.state, put.id, CONFLICT.0, &body)
    }
}

/// The first try of a recovery adds a device whose enrollment had no answer. The server
/// takes that one after all, and a phone removes it. Returns what starts the second try.
fn removed_after_the_first_try(
    remove_others: bool,
) -> (MockAuthServer, RootKeys, Install, Value, String) {
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let keys = phrase_root_keys();
    let mut phone = Install::from(enroll_root(&mut server, &keys));
    let mut install = Install::from(signed_in_install(&mut server, &keys));
    let Install { host, state, .. } = &mut install;
    let started = start_enroll(host, state, &keys);
    let (at_put, late) = advance_to_device_state_put(host, state, &mut server, started, false);
    let _ = deliver_network_drop(host, state, late.id);
    let device_id = enrollment(host).device_id;

    let started = start_recovery(host, state, remove_others);
    let (_, put) = advance_to_device_state_put(host, state, &mut server, started, false);
    assert_eq!(serve_request(&mut server, &at_put, late.id).0, 200);
    let (_, removed) = phone.ask(
        &mut server,
        &keys,
        Offer::Enrolled,
        "removeDevice",
        &device_id,
    );
    assert_eq!(removed["ok"], true, "{removed}");
    let conflict = install.deliver_conflict(&put);
    (server, keys, install, conflict, device_id)
}

/// By the second try, the keys of the next device have taken the place of the old ones.
#[test]
fn a_recovery_keeps_a_removal_from_between_two_tries() {
    let (mut server, keys, mut install) = live_install();
    let device_id = enrollment(&install.host).device_id;
    let mut phone = Install::from(enroll_root(&mut server, &keys));
    let Install { host, state, .. } = &mut install;
    let started = start_recovery(host, state, true);
    let (_, put) = advance_to_device_state_put(host, state, &mut server, started, false);
    let (_, removed) = phone.ask(
        &mut server,
        &keys,
        Offer::Enrolled,
        "removeDevice",
        &device_id,
    );
    assert_eq!(removed["ok"], true, "{removed}");
    let conflict = install.deliver_conflict(&put);
    refuse(&mut install, &mut server, conflict, FORBIDDEN);
    expect_stopped(&mut install, &keys, &device_id);
}

/// The recovery goes on with new keys.
#[test]
fn a_recovery_keeps_the_removal_of_a_device_that_it_tried_to_add() {
    let (mut server, _, mut install, conflict, device_id) = removed_after_the_first_try(false);
    refuse(&mut install, &mut server, conflict, FORBIDDEN);
    expect_removed(&install, &device_id);
}

/// The old keys never go back into the store, not even for a moment. So it does not
/// matter which write is the last that works.
#[test]
fn a_refused_recovery_does_not_write_the_removed_keys_first() {
    let (mut server, keys, mut install, device_id) = removed_live_install();
    let Install { host, state, .. } = &mut install;
    let started = start_recovery(host, state, false);
    let (_, put) = advance_to_device_state_put(host, state, &mut server, started, false);
    fail_changes(host, "OLD.status = 'enrolled'");
    let body = json!({ "code": FORBIDDEN.1, "error": "refused" });
    let refused = deliver_json(host, state, put.id, FORBIDDEN.0, &body);
    install.effects = drive_workflow(host, state, &mut server, refused)["effects"].clone();
    expect_stopped(&mut install, &keys, &device_id);
}

/// Nothing tells the app that it is closed, so the removal has to be stored by then.
fn expect_remembered_after_close(mut install: Install, keys: &RootKeys, device_id: &str) {
    install.state = WasmEngineState::new();
    let Install { host, state, .. } = &mut install;
    start_sync(host, state, TEST_USER_ID, device_id, true);
    expect_removed(&install, device_id);
    expect_no_live_sync(&mut install, keys);
}

#[test]
fn an_app_that_closes_during_a_recovery_remembers_the_removal() {
    let (mut server, keys, mut install, device_id) = removed_live_install();
    let _ = install.find_removal(&mut server);
    expect_remembered_after_close(install, &keys, &device_id);
}

/// Until the second try sends its new keys, the old ones are the ones in the store.
#[test]
fn an_app_that_closes_during_the_second_try_remembers_the_removal() {
    let (mut server, keys, mut install, conflict, device_id) = removed_after_the_first_try(false);
    let _ = install.read_list(&mut server, conflict);
    expect_remembered_after_close(install, &keys, &device_id);
}

/// Nobody was removed by it, so the user's groups need no new keys.
#[test]
fn a_recovery_that_fails_at_the_second_try_asks_for_no_rotation() {
    let (mut server, _, mut install, conflict, device_id) = removed_after_the_first_try(true);
    let Install { host, state, .. } = &mut install;
    assert!(read_rotation_marker(host).is_some());
    server.key_answer = Some((503, json!({ "error": "unavailable" })));
    let failed = drive_workflow(host, state, &mut server, conflict);
    assert_eq!(failed["lastWorkflowResult"]["status"], 503, "{failed}");
    assert_eq!(read_rotation_marker(host), None);
    expect_removed(&install, &device_id);
}

/// The answer comes for a user who is not signed in any more, so nothing is done with it.
#[test]
fn the_page_looks_again_after_a_removal_if_another_user_signs_in() {
    let (mut server, _, mut install, device_id) = removed_live_install();
    let (status, request) = install.find_removal(&mut server);
    let Install { host, state, .. } = &mut install;
    let engine = &mut state.sync.as_mut().unwrap().engine;
    let mut other = engine.session().unwrap().clone();
    other.user_id = "u-2".to_owned();
    engine.replace_session_snapshot(Some(other));
    let ended = answer_request(host, state, &mut server, &status, request.id);
    let result = &ended["lastWorkflowResult"];
    assert!(
        result["error"].as_str().unwrap().contains("user changed"),
        "{ended}"
    );
    assert!(
        ended["effects"].to_string().contains("\"runtime\""),
        "{ended}"
    );
    expect_removed(&install, &device_id);
}

/// The recovery stops, as it could not store the keys of the next device.
#[test]
fn the_page_looks_again_after_a_removal_if_the_next_keys_cannot_be_stored() {
    let (mut server, keys, mut install, device_id) = removed_live_install();
    let (status, request) = install.find_removal(&mut server);
    let (code, body) = serve_request(&mut server, &status, request.id);
    let faulty = FaultySqlHost {
        inner: install.host,
        fail_matching: Cell::new(Some("SAVEPOINT precommit_device_enrollment")),
        statements: RefCell::new(Vec::new()),
        locks_per_statement: Cell::new(false),
    };
    let body = body.to_string();
    let answer = json!({
        "method": "syncDeliverHttpResponse",
        "params": { "requestId": request.id, "status": code, "headers": [], "body": body },
    });
    let answer = serde_json::to_vec(&answer).unwrap();
    let ended = dispatch_engine_command_with_state(&faulty, &mut install.state, &answer);
    let ended: Value = serde_json::from_slice(&ended).unwrap();
    install.host = faulty.inner;
    // It still signs out before it ends.
    let Install { host, state, .. } = &mut install;
    let ended = drive_workflow(host, state, &mut server, ended["result"].clone());
    assert_eq!(ended["lastWorkflowResult"]["ok"], false, "{ended}");
    install.effects = ended["effects"].clone();
    expect_stopped(&mut install, &keys, &device_id);
}

/// The recovery ends at once, and live sync does not go by the old record.
#[test]
fn live_sync_stops_if_a_recovery_cannot_store_the_removal_that_it_found() {
    let (mut server, _, mut install, _) = removed_live_install();
    let Install { host, state, .. } = &mut install;
    fail_changes(host, "TRUE");
    let started = start_recovery(host, state, false);
    let failed = drive_workflow(host, state, &mut server, started);
    assert_eq!(failed["lastWorkflowResult"]["ok"], false, "{failed}");
    assert!(!is_live(state), "live sync holds no keys");
    let told = failed["effects"].to_string();
    assert!(told.contains("\"runtime\""), "{told}");
}
