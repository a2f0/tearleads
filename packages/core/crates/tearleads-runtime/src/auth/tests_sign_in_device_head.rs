//! A sign-in that names a newer state of the user's devices than the install has.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::containers::upsert_verified_session_root;
use tearleads_client::repos::device_enrollments::DeviceEnrollmentStatus;
use tearleads_client::repos::identity_pins::get_user_device_chain_checkpoint;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_engine::auth::device_enrollment::decode_key_epoch_secrets;
use tearleads_engine::sync::crypto::derive_user_encryption_key_pair;
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::mutations::UserEncryptionTarget;

use crate::auth::tests_remote_auth_ops::{call_ok, deliver_json};
use crate::auth::tests_remote_org_removed_device::{
    go_live, is_live, live_executor, live_key_epoch,
};
use crate::auth::tests_remote_pairing_fixtures::{
    MockAuthServer, PERSONAL_ORG, RootKeys, TEST_USER_ID, answer_request, drive_workflow,
};
use crate::auth::tests_session_root::verified_root;
use crate::host_bridge::HostStoragePort;
use crate::org::tests_remote_unanswered_rotation::{Install, pending};

const ORIGIN: &str = "https://api.tearleads.test";

fn start_sign_in(install: &mut Install) -> Value {
    let mut req = crate::test_host::auth_op_req(
        tearleads_proto::engine::v1::RemoteAuthWorkflowOperation::Login,
    );
    req.claim_token = Some("a-token-for-this-sign-in".to_owned());
    req.user_id = Some(TEST_USER_ID.to_owned());
    let status = crate::test_host::remote_auth_proto(&install.host, &mut install.state, &req);
    crate::test_host::proto_status_to_test_json(&status)
}

/// Runs `status` to its end, and returns the paths it asked for and its result.
/// A request whose path contains `down` fails.
fn finish(
    install: &mut Install,
    server: &mut MockAuthServer,
    mut status: Value,
    down: Option<&str>,
) -> (Vec<String>, Value) {
    let mut paths = Vec::new();
    for _ in 0..16 {
        if !status["lastWorkflowResult"].is_null() {
            return (paths, status["lastWorkflowResult"].clone());
        }
        let request = pending(&status).expect("a request");
        let path = request.url.replace(ORIGIN, "");
        paths.push(path.split('?').next().unwrap().to_owned());
        status = if down.is_some_and(|down| request.url.contains(down)) {
            let body = json!({ "error": "down" });
            deliver_json(&install.host, &mut install.state, request.id, 503, &body)
        } else {
            answer_request(
                &install.host,
                &mut install.state,
                server,
                &status,
                request.id,
            )
        };
    }
    panic!("the sign-in did not end");
}

fn sign_in(
    install: &mut Install,
    server: &mut MockAuthServer,
    down: Option<&str>,
) -> (Vec<String>, Value) {
    let started = start_sign_in(install);
    finish(install, server, started, down)
}

/// A sign-in whose answer names `named`, at a server that lists the truth.
fn sign_in_naming(
    install: &mut Install,
    server: &mut MockAuthServer,
    named: Option<Value>,
) -> (Vec<String>, Value) {
    let listed = std::mem::replace(&mut server.head, named);
    let mut status = start_sign_in(install);
    while let Some(request) = pending(&status)
        && !request.url.contains("/auth/device-states/")
    {
        status = answer_request(
            &install.host,
            &mut install.state,
            server,
            &status,
            request.id,
        );
    }
    server.head = listed;
    finish(install, server, status, None)
}

/// The newest version of the device list that `install` has verified.
fn verified_version(install: &Install, keys: &RootKeys) -> i64 {
    let fingerprint = |key: &str| hex_lower(&sha256_bytes(&decode_canonical_base64(key).unwrap()));
    let known = get_user_device_chain_checkpoint(
        &mut HostStoragePort::new(&install.host),
        ORIGIN,
        TEST_USER_ID,
        &fingerprint(&keys.verify),
        &fingerprint(&keys.encap),
    );
    known.unwrap().unwrap().version
}

fn device_reads(paths: &[String]) -> Vec<&str> {
    let reads = paths.iter().map(String::as_str);
    reads
        .filter(|path| path.contains("/device-state"))
        .collect()
}

/// A laptop has removed the phone. The tablet has not heard of it.
fn removed_elsewhere() -> (MockAuthServer, RootKeys, Install, Install) {
    let keys = RootKeys::new();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let mut laptop = Install::enroll(&mut server, &keys);
    let phone = Install::enroll(&mut server, &keys);
    let tablet = Install::enroll(&mut server, &keys);
    let started = laptop.start_removal(&keys, &phone.row().device_id);
    let done = drive_workflow(&laptop.host, &mut laptop.state, &mut server, started);
    assert_eq!(done["lastWorkflowResult"]["ok"], true, "{done}");
    assert_eq!(tablet.held_key_epochs(), 1);
    (server, keys, laptop, tablet)
}

#[test]
fn a_sign_in_brings_the_key_that_another_device_made() {
    let (mut server, _keys, laptop, mut tablet) = removed_elsewhere();
    // The tablet already verified its root, so the first sign-in does not leave a root check in flight.
    upsert_verified_session_root(
        &mut HostStoragePort::new(&tablet.host),
        &verified_root(PERSONAL_ORG, "ctr-root", TEST_USER_ID),
    )
    .unwrap();
    go_live(&tablet.host, &mut tablet.state);
    assert_eq!(live_key_epoch(&mut tablet.state), 1);
    let (paths, result) = sign_in(&mut tablet, &mut server, None);
    assert_eq!(result["ok"], true, "{result}");
    assert_eq!(
        device_reads(&paths),
        [
            format!("/auth/device-states/{TEST_USER_ID}").as_str(),
            "/auth/device-state/keys"
        ]
    );
    assert_eq!(tablet.held_key_epochs(), 2);
    assert_eq!(live_key_epoch(&mut tablet.state), 2);
    assert_eq!(tablet.row().chain_state_hash, laptop.row().chain_state_hash);

    // The next one names a state that is stored now.
    let (paths, result) = sign_in(&mut tablet, &mut server, None);
    assert_eq!(result["ok"], true, "{result}");
    assert_eq!(device_reads(&paths), [] as [&str; 0]);
}

#[test]
fn a_failed_read_does_not_undo_the_sign_in_and_the_next_one_looks_again() {
    for (down, verified) in [("/auth/device-states/", 0), ("/auth/device-state/keys", 1)] {
        let (mut server, keys, _laptop, mut tablet) = removed_elsewhere();
        let before = tablet.row();
        let (_, result) = sign_in(&mut tablet, &mut server, Some(down));
        assert_eq!(result["ok"], true, "{down}: {result}");
        assert_eq!(tablet.row(), before, "{down}");
        // A list that could be verified is kept even without its keys.
        let newest = before.chain_version + verified;
        assert_eq!(verified_version(&tablet, &keys), newest, "{down}");

        let (paths, _) = sign_in(&mut tablet, &mut server, None);
        assert_eq!(device_reads(&paths).len(), 2, "{down}: {paths:?}");
        assert_eq!(tablet.held_key_epochs(), 2, "{down}");
    }
}

/// Live sync has read the user's new key. The sign-in does not get it, so the stored row
/// still has the old one.
#[test]
fn a_stored_key_does_not_replace_a_newer_one_in_the_live_executor() {
    let (mut server, _keys, laptop, mut tablet) = removed_elsewhere();
    go_live(&tablet.host, &mut tablet.state);
    assert_eq!(live_key_epoch(&mut tablet.state), 1);
    let newest = laptop.row();
    let secrets = decode_key_epoch_secrets(&newest.key_epoch_secrets).unwrap();
    let public_key = derive_user_encryption_key_pair(&secrets[1])
        .unwrap()
        .public_key;
    live_executor(&mut tablet.state).register_user_target(UserEncryptionTarget {
        user_id: TEST_USER_ID.to_owned(),
        user_device_state_hash: newest.chain_state_hash,
        user_key_epoch: 2,
        key_fingerprint: hex_lower(&sha256_bytes(&public_key)),
        public_key,
    });

    let down = Some("/auth/device-state/keys");
    let (_, result) = sign_in(&mut tablet, &mut server, down);
    assert_eq!(result["ok"], true, "{result}");
    assert_eq!(tablet.held_key_epochs(), 1);
    assert_eq!(live_key_epoch(&mut tablet.state), 2);
}

/// The answer to a sign-in is only a hint. The list itself is what counts.
#[test]
fn a_newer_state_that_is_only_claimed_costs_one_read() {
    let (mut server, _keys, mut laptop, _tablet) = removed_elsewhere();
    let before = laptop.row();
    let claimed = json!({
        "userId": TEST_USER_ID, "version": before.chain_version + 1, "stateHash": "a".repeat(64),
    });
    let (paths, result) = sign_in_naming(&mut laptop, &mut server, Some(claimed));
    assert_eq!(result["ok"], true, "{result}");
    assert_eq!(device_reads(&paths).len(), 1, "{paths:?}");
    assert_eq!(laptop.row(), before);
}

#[test]
fn an_older_state_or_none_is_not_read() {
    let older = json!({
        "userId": TEST_USER_ID, "version": 1, "stateHash": "a".repeat(64),
    });
    for named in [Some(older), None] {
        let (mut server, _keys, mut laptop, _tablet) = removed_elsewhere();
        let before = laptop.row();
        let (paths, result) = sign_in_naming(&mut laptop, &mut server, named);
        assert_eq!(result["ok"], true, "{result}");
        assert_eq!(device_reads(&paths), [] as [&str; 0]);
        assert_eq!(laptop.row(), before);
    }
}

#[test]
fn a_list_verified_without_its_keys_is_followed_up_whatever_the_server_names() {
    let (mut server, _keys, _laptop, mut tablet) = removed_elsewhere();
    let row = tablet.row();
    let stored = json!({
        "userId": TEST_USER_ID, "version": row.chain_version, "stateHash": row.chain_state_hash,
    });
    let _ = sign_in(&mut tablet, &mut server, Some("/auth/device-state/keys"));
    assert_eq!(tablet.held_key_epochs(), 1);

    let (_, result) = sign_in_naming(&mut tablet, &mut server, Some(stored));
    assert_eq!(result["ok"], true, "{result}");
    assert_eq!(tablet.held_key_epochs(), 2);
}

#[test]
fn another_state_at_the_stored_version_is_refused_and_recorded() {
    let keys = RootKeys::new();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let mut laptop = Install::enroll(&mut server, &keys);
    let mut forked = server.clone();
    let _phone = Install::enroll(&mut server, &keys);
    let (_, result) = sign_in(&mut laptop, &mut server, None);
    assert_eq!(result["ok"], true, "{result}");
    let before = laptop.row();

    // Another second device, at the version where this install has seen the phone.
    forked.installs = server.installs;
    let _tablet = Install::enroll(&mut forked, &keys);
    assert_eq!(forked.links.len(), server.links.len());
    assert_ne!(forked.head, server.head);
    let (_, result) = sign_in(&mut laptop, &mut forked, None);
    assert_eq!(result["ok"], true, "{result}");
    assert_eq!(laptop.row(), before);
    let mut storage = HostStoragePort::new(&laptop.host);
    let incidents = list_security_incidents(&mut storage, 20).unwrap();
    assert_eq!(incidents.len(), 1, "{incidents:?}");
    assert_eq!(incidents[0].operation, "login");
}

#[test]
fn an_install_that_the_list_shows_as_removed_drops_its_keys() {
    let (mut server, keys, mut laptop, mut tablet) = removed_elsewhere();
    let started = laptop.start_removal(&keys, &tablet.row().device_id);
    let done = drive_workflow(&laptop.host, &mut laptop.state, &mut server, started);
    assert_eq!(done["lastWorkflowResult"]["ok"], true, "{done}");

    // An honest server refuses this sign-in. One that does not still lists the truth.
    go_live(&tablet.host, &mut tablet.state);
    assert!(is_live(&tablet.state));
    let (_, result) = sign_in(&mut tablet, &mut server, None);
    assert_eq!(result["ok"], true, "{result}");
    let row = tablet.row();
    assert_eq!(row.status, DeviceEnrollmentStatus::Removed);
    assert_eq!(row.key_epoch_secrets, "[]");
    assert!(!is_live(&tablet.state), "live sync holds the keys");
}

#[test]
fn a_session_that_the_engine_renews_by_itself_brings_the_key_too() {
    let (mut server, _keys, _laptop, mut tablet) = removed_elsewhere();
    go_live(&tablet.host, &mut tablet.state);
    let _ = crate::test_host::sync_request_crawl_proto(&tablet.host, &mut tablet.state, None, None);
    let mut status = call_ok(&tablet.host, &mut tablet.state, "syncStep", &json!({}));
    let first = pending(&status).expect("a request");
    let expired = json!({ "error": "Session expired", "code": "session_refresh_required" });
    status = deliver_json(&tablet.host, &mut tablet.state, first.id, 401, &expired);
    assert_eq!(status["sessionStanding"], "renewing", "{status}");
    for _ in 0..8 {
        if status["sessionStanding"] == "usable" {
            assert_eq!(tablet.held_key_epochs(), 2);
            assert_eq!(live_key_epoch(&mut tablet.state), 2);
            return;
        }
        let request = pending(&status).expect("a request of the renewal");
        status = answer_request(
            &tablet.host,
            &mut tablet.state,
            &mut server,
            &status,
            request.id,
        );
    }
    panic!("the session was never renewed");
}
