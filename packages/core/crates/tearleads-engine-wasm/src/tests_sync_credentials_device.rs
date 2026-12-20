//! Installing live sync credentials, by what the install has stored of its device.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, StoragePort};
use tearleads_client::repos::device_enrollments::DeviceEnrollmentStatus;
use tearleads_core::identity::{derive_identity_key_pairs, read_seed_phrase};
use tearleads_core::keying::base64::encode_canonical_base64;

use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::test_host::{NativeCallbackHost, save_test_device_enrollment};
use crate::tests_live_sync_fixtures::{call_cmd, call_ok};
use crate::tests_remote_auth_edge::VALID_TEST_PHRASE;
use crate::tests_remote_org_removed_device::{
    create_organization, enrollment, go_live, remove_from_a_phone,
};
use crate::tests_remote_pairing_fixtures::{
    MockAuthServer, RootKeys, TEST_USER_ID, drive_workflow, enroll_device, enroll_root, setup_host,
    start_sync,
};
use crate::tests_remote_pairing_recovery::{CLAIM_TOKEN, PairingApprovalSpec, pair_device};

/// What the page calls this install as long as it signs with the root key.
const ROOT_SIGNER: &str = "dev-test";

/// Starts sync as a page that knows of no enrolled device, with the root key.
fn install_root_key(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    keys: &RootKeys,
) -> Value {
    start_sync(host, state, TEST_USER_ID, ROOT_SIGNER, true);
    call_cmd(
        host,
        state,
        "syncInstallCredentials",
        &json!({
            "author": {
                "organizationId": "org-1",
                "signerUserId": TEST_USER_ID,
                "signerDeviceId": ROOT_SIGNER,
                "signerPublicKeyBase64": keys.verify,
                "signerSecretKeyBase64": keys.sign,
            },
            "runtimePeerSeed": "seed",
        }),
    )
}

fn run_sql(host: &NativeCallbackHost, sql: &str) {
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
fn removed_install(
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

    let refused = install_root_key(&host, &mut state, &keys);
    assert_eq!(refused["ok"], false, "{refused}");
    assert_eq!(refused["code"], "device_removed", "{refused}");
    assert!(!is_live(&state), "live sync holds no keys");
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
    let entropy = read_seed_phrase(VALID_TEST_PHRASE).unwrap().entropy;
    let root = derive_identity_key_pairs(&entropy).unwrap();
    let keys = RootKeys {
        verify: encode_canonical_base64(&root.signing_public_key),
        sign: encode_canonical_base64(&root.signing_secret_key),
        encap: encode_canonical_base64(&root.encapsulation_public_key),
        decap: encode_canonical_base64(&root.encapsulation_secret_key),
    };
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let (host, mut state) = removed_install(&mut server, &keys);
    let removed_id = enrollment(&host).device_id;

    let spec = json!({
        "operation": "recoverWithSeedPhrase",
        "seedPhrase": VALID_TEST_PHRASE,
        "label": "Recovered",
        "claimToken": CLAIM_TOKEN,
    });
    let started = call_ok(&host, &mut state, "remoteAuthWorkflow", &spec);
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
        let refused = install_root_key(&host, &mut state, &keys);
        assert_eq!(refused["ok"], false, "{broken}: {refused}");
        assert_ne!(refused["code"], "device_removed", "{broken}: {refused}");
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
    assert_eq!(absent["ok"], true, "{absent}");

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
    assert_eq!(pending["ok"], true, "{pending}");
    assert!(is_live(&state));
}
