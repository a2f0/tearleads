//! Installing live sync credentials, by what the install has stored of its device.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::{SqlQuery, StoragePort};
use tearleads_client::repos::device_enrollments::DeviceEnrollmentStatus;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_proto::engine::v1::{
    SyncAuthorCredentials, SyncInstallCredentialsRequest, SyncInstallCredentialsResponse,
};
use tearleads_proto::v1::ErrorResponse;

use crate::auth::tests_remote_org_removed_device::{
    create_organization, enrollment, go_live, remove_from_a_phone,
};
use crate::auth::tests_remote_pairing_fixtures::{
    MockAuthServer, RootKeys, TEST_USER_ID, drive_workflow, enroll_device, enroll_root, setup_host,
    start_sync,
};
use crate::auth::tests_remote_pairing_recovery::{PairingApprovalSpec, pair_device};
use crate::auth::tests_remote_unanswered_enrollment::{
    advance_to_device_state_put, deliver_network_drop, start_enroll,
};
use crate::host_bridge::HostStoragePort;
use crate::remote::tests_remote_unanswered_recovery::{phrase_root_keys, start_recovery};
use crate::session_state::WasmEngineState;
use crate::sync::commands_sync_creds::refresh_live_executor_enrollment_keys;
use crate::test_host::{
    NativeCallbackHost, save_test_device_enrollment, sync_install_credentials_res_proto,
};

/// What the page calls this install as long as it signs with the root key.
const ROOT_SIGNER: &str = "dev-test";

/// Starts sync as a page that knows of no enrolled device, with the root key.
pub(crate) fn install_root_key(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    keys: &RootKeys,
) -> Result<SyncInstallCredentialsResponse, ErrorResponse> {
    start_sync(host, state, TEST_USER_ID, ROOT_SIGNER, true);
    send_root_key(host, state, keys)
}

fn send_root_key(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    keys: &RootKeys,
) -> Result<SyncInstallCredentialsResponse, ErrorResponse> {
    let mut author = SyncAuthorCredentials::default();
    "org-1".clone_into(&mut author.organization_id);
    TEST_USER_ID.clone_into(&mut author.signer_user_id);
    author.signer_device_id = Some(ROOT_SIGNER.to_owned());
    author.signer_public_key = Some(decode_canonical_base64(&keys.verify).unwrap());
    author.signer_secret_key = Some(decode_canonical_base64(&keys.sign).unwrap());
    let mut req = SyncInstallCredentialsRequest::default();
    req.author = Some(author);
    "seed".clone_into(&mut req.runtime_peer_seed);
    sync_install_credentials_res_proto(host, state, &req)
}

pub(crate) fn run_sql(host: &NativeCallbackHost, sql: &str) {
    let query = SqlQuery {
        sql: sql.to_owned(),
        bindings: vec![],
    };
    let _ = host.db.borrow_mut().exec(&query).unwrap();
}

fn is_live(state: &WasmEngineState) -> bool {
    state.sync.as_ref().unwrap().executor.is_some()
}

/// An install whose device another one removed, and that has noticed.
pub(crate) fn removed_install(
    server: &mut MockAuthServer,
    keys: &RootKeys,
) -> (NativeCallbackHost, WasmEngineState) {
    let (host, mut state) = enroll_root(server, keys);
    go_live(&host, &mut state);
    let _ = remove_from_a_phone(server, keys, &host);
    let _ = create_organization(&host, &mut state, server);
    assert_eq!(enrollment(&host).status, DeviceEnrollmentStatus::Removed);
    (host, state)
}

#[test]
fn a_removed_device_does_not_go_on_with_the_root_key() {
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let keys = RootKeys::new();
    let (host, mut state) = removed_install(&mut server, &keys);

    let refused = install_root_key(&host, &mut state, &keys).unwrap_err();
    assert!(
        refused.message.starts_with("[device_removed]"),
        "{refused:?}"
    );
    assert!(!is_live(&state), "live sync holds no keys");
}

/// Live sync may still run with the keys of the device from before, so they go too.
#[test]
fn live_sync_stops_as_the_root_key_is_offered_for_a_device_that_is_gone() {
    let cases = [
        ("status = 'removed'", "[device_removed]"),
        // An unfinished enrollment that takes the place of a removed device.
        ("status = 'pending'", "[enrollment_required]"),
    ];
    for (stored, tag) in cases {
        let mut server = MockAuthServer::new(TEST_USER_ID);
        let keys = RootKeys::new();
        let (host, mut state) = enroll_root(&mut server, &keys);
        go_live(&host, &mut state);
        run_sql(
            &host,
            &format!("UPDATE \"user_device_enrollments\" SET {stored}"),
        );
        assert!(is_live(&state));
        let refused = send_root_key(&host, &mut state, &keys).unwrap_err();
        assert!(refused.message.starts_with(tag), "{refused:?}");
        assert!(!is_live(&state), "live sync holds no keys");
    }
}

/// The same goes for when it looks for newer keys, after a change of the devices. A
/// record that cannot be read does not say that the device is gone.
#[test]
fn live_sync_stops_as_it_looks_for_the_keys_of_a_device_that_is_gone() {
    let cases = [("removed", false), ("pending", false), ("unknown", true)];
    for (stored, goes_on) in cases {
        let mut server = MockAuthServer::new(TEST_USER_ID);
        let keys = RootKeys::new();
        let (host, mut state) = enroll_root(&mut server, &keys);
        go_live(&host, &mut state);
        run_sql(
            &host,
            &format!("UPDATE \"user_device_enrollments\" SET status = '{stored}'"),
        );
        refresh_live_executor_enrollment_keys(&host, state.sync.as_mut().unwrap());
        assert_eq!(is_live(&state), goes_on, "{stored}");
    }
}

/// Live sync runs for one user. The removal of another user's device leaves it alone.
#[test]
fn live_sync_goes_on_after_the_removal_of_another_users_device() {
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let (host, mut state) = enroll_root(&mut server, &RootKeys::new());
    go_live(&host, &mut state);
    let runtime = state.sync.as_mut().unwrap();
    runtime.remember_own_removal(&host, "user-other", "2026-01-01T00:00:00.000Z");
    assert!(is_live(&state));
}

/// The enrollment does not need live sync, which waits until it is finished.
#[test]
fn a_removed_install_goes_live_once_its_unanswered_enrollment_is_finished() {
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let keys = RootKeys::new();
    let (host, mut state) = removed_install(&mut server, &keys);
    let started = start_enroll(&host, &mut state, &keys);
    let (_, put) = advance_to_device_state_put(&host, &mut state, &mut server, started, false);
    let _ = deliver_network_drop(&host, &mut state, put.id);

    let refused = install_root_key(&host, &mut state, &keys).unwrap_err();
    assert!(
        refused.message.starts_with("[enrollment_required]"),
        "{refused:?}"
    );
    assert!(!is_live(&state));

    enroll_device(&host, &mut state, &mut server, &keys);
    assert_eq!(enrollment(&host).status, DeviceEnrollmentStatus::Enrolled);
    go_live(&host, &mut state);
    assert!(is_live(&state));
}

#[test]
fn a_removed_install_that_is_enrolled_again_goes_live() {
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let keys = RootKeys::new();
    let (host, mut state) = removed_install(&mut server, &keys);
    let removed_id = enrollment(&host).device_id;

    enroll_device(&host, &mut state, &mut server, &keys);
    assert_ne!(enrollment(&host).device_id, removed_id);
    go_live(&host, &mut state);
    assert!(is_live(&state));
}

#[test]
fn a_removed_install_that_is_paired_again_goes_live() {
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let keys = RootKeys::new();
    let (host, mut state) = removed_install(&mut server, &keys);
    let (approver, mut approver_state) = enroll_root(&mut server, &keys);

    let actor = json!({ "kind": "enrolledDevice" });
    let spec = PairingApprovalSpec {
        root_verify_b64: &keys.verify,
        root_encap_b64: &keys.encap,
        label: "Paired again",
        actor,
    };
    pair_device(
        &host,
        &mut state,
        &approver,
        &mut approver_state,
        &mut server,
        &spec,
    );
    go_live(&host, &mut state);
    assert!(is_live(&state));
}

#[test]
fn a_removed_install_that_is_recovered_with_the_seed_phrase_goes_live() {
    let keys = phrase_root_keys();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let (host, mut state) = removed_install(&mut server, &keys);
    let removed_id = enrollment(&host).device_id;

    let started = start_recovery(&host, &mut state, false);
    let done = drive_workflow(&host, &mut state, &mut server, started);
    let recovered = &done["lastWorkflowResult"];
    assert_eq!(recovered["data"]["status"], "recovered", "{recovered}");
    assert_ne!(enrollment(&host).device_id, removed_id);
    go_live(&host, &mut state);
    assert!(is_live(&state));
}

/// The page takes a failed read for "no device" and offers the root key. The engine
/// must not: it does not know whether this device was removed.
#[test]
fn credentials_are_refused_until_the_stored_device_can_be_read() {
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let keys = RootKeys::new();
    let (host, mut state) = enroll_root(&mut server, &keys);
    let cases = [
        (
            r#"ALTER TABLE "user_device_enrollments" RENAME TO "away""#,
            r#"ALTER TABLE "away" RENAME TO "user_device_enrollments""#,
        ),
        (
            r#"UPDATE "user_device_enrollments" SET signing_private_key = '!' || signing_private_key"#,
            r#"UPDATE "user_device_enrollments" SET signing_private_key = substr(signing_private_key, 2)"#,
        ),
        (
            r#"ALTER TABLE "trusted_user_identity_pins" RENAME TO "away""#,
            r#"ALTER TABLE "away" RENAME TO "trusted_user_identity_pins""#,
        ),
    ];
    for (broken, repaired) in cases {
        run_sql(&host, broken);
        let refused = install_root_key(&host, &mut state, &keys).unwrap_err();
        assert!(
            !refused.message.starts_with("[device_removed]"),
            "{broken}: {refused:?}"
        );
        assert!(!is_live(&state), "{broken}");

        run_sql(&host, repaired);
        go_live(&host, &mut state);
        assert!(is_live(&state), "{broken}");
    }
}

#[test]
fn the_root_key_signs_until_a_device_is_enrolled() {
    let keys = RootKeys::new();
    let (host, mut state) = setup_host(TEST_USER_ID, true);
    let absent = install_root_key(&host, &mut state, &keys);
    assert!(absent.is_ok(), "{absent:?}");

    save_test_device_enrollment(
        &mut HostStoragePort::new(&host),
        "https://api.tearleads.test",
        TEST_USER_ID,
        DeviceEnrollmentStatus::Pending,
        "dev-pending",
        "[]".to_owned(),
        0,
    );
    let pending = install_root_key(&host, &mut state, &keys);
    assert!(pending.is_ok(), "{pending:?}");
    assert!(is_live(&state));
}
