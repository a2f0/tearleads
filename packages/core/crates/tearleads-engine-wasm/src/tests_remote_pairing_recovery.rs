#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_user_device_enrollment,
};

use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests_remote_auth_ops::{call_ok, call_raw};
use crate::tests_remote_pairing_fixtures::{
    MockAuthServer, RootKeys, TEST_USER_ID, drive_workflow, enroll_root, setup_host,
};

pub(crate) const CLAIM_TOKEN: &str = "claim-pair-rec-0123456789abcdef";

pub(super) struct PairingApprovalSpec<'a> {
    pub(super) root_verify_b64: &'a str,
    pub(super) root_encap_b64: &'a str,
    pub(super) label: &'a str,
    pub(super) actor: Value,
}

/// Exports a pairing that is being finished. An export never waits, so it may take
/// the live pairing away between two steps of the other workflow.
fn take_pairing_away(host: &NativeCallbackHost, state: &mut WasmEngineState, pairing_id: &str) {
    let exported = call_ok(
        host,
        state,
        "remoteAuthWorkflow",
        &json!({ "operation": "exportPairingSession", "pairingId": pairing_id, "claimToken": CLAIM_TOKEN }),
    );
    assert_eq!(exported["lastWorkflowResult"]["ok"], true, "{exported}");
}

fn pair_new_device(
    approver_host: &NativeCallbackHost,
    approver_state: &mut WasmEngineState,
    server: &mut MockAuthServer,
    spec: &PairingApprovalSpec<'_>,
) -> (NativeCallbackHost, WasmEngineState) {
    let (init_host, mut init_state) = setup_host(TEST_USER_ID, false);
    pair_device(
        &init_host,
        &mut init_state,
        approver_host,
        approver_state,
        server,
        spec,
    );
    (init_host, init_state)
}

/// Starts to pair the install `init_host`, up to where `approver_host` can approve
/// it. Returns the id of the pairing.
pub(super) fn start_inspected_pairing(
    init_host: &NativeCallbackHost,
    init_state: &mut WasmEngineState,
    approver_host: &NativeCallbackHost,
    approver_state: &mut WasmEngineState,
    server: &mut MockAuthServer,
) -> String {
    let started_raw = call_ok(
        init_host,
        init_state,
        "remoteAuthWorkflow",
        &json!({
            "operation": "startDevicePairing",
            "claimToken": CLAIM_TOKEN,
            "descriptor": { "platform": "web", "os": "macOS" }
        }),
    );
    let started = drive_workflow(init_host, init_state, server, started_raw);
    let swf = &started["lastWorkflowResult"];
    assert_eq!(swf["ok"], true);
    assert!(swf["data"].get("pairingToken").is_none());
    let claimed = call_ok(
        init_host,
        init_state,
        "takeRemoteWorkflowResult",
        &json!({ "workflowId": swf["requestId"].as_u64().unwrap(), "claimToken": CLAIM_TOKEN }),
    );
    let pair_tok = claimed["data"]["pairingToken"].as_str().unwrap().to_owned();
    let pair_id = swf["data"]["pairingId"].as_str().unwrap().to_owned();

    let ins_raw = call_ok(
        approver_host,
        approver_state,
        "remoteAuthWorkflow",
        &json!({ "operation": "inspectDevicePairing", "pairingToken": pair_tok }),
    );
    let inspected = drive_workflow(approver_host, approver_state, server, ins_raw);
    assert_eq!(inspected["lastWorkflowResult"]["ok"], true);
    assert_eq!(
        inspected["lastWorkflowResult"]["data"]["descriptor"]["platform"],
        "web"
    );
    pair_id
}

/// Pairs the first install up to where it knows that the second one has approved. Returns
/// the id of the pairing.
pub(super) fn approve_pairing(
    (init_host, init_state): (&NativeCallbackHost, &mut WasmEngineState),
    (approver_host, approver_state): (&NativeCallbackHost, &mut WasmEngineState),
    server: &mut MockAuthServer,
    spec: &PairingApprovalSpec<'_>,
) -> String {
    let pair_id =
        start_inspected_pairing(init_host, init_state, approver_host, approver_state, server);
    let app_raw = call_ok(
        approver_host,
        approver_state,
        "remoteAuthWorkflow",
        &json!({
            "operation": "approveDevicePairing",
            "pairingId": pair_id,
            "userId": TEST_USER_ID,
            "rootSigningPublicKeyBase64": spec.root_verify_b64,
            "rootRecoveryPublicKeyBase64": spec.root_encap_b64,
            "label": spec.label,
            "actor": spec.actor,
        }),
    );
    let approved = drive_workflow(approver_host, approver_state, server, app_raw);
    assert_eq!(approved["lastWorkflowResult"]["ok"], true, "{approved}");

    let poll_raw = call_ok(
        init_host,
        init_state,
        "remoteAuthWorkflow",
        &json!({ "operation": "pollDevicePairingStatus", "pairingId": pair_id }),
    );
    let polled = drive_workflow(init_host, init_state, server, poll_raw);
    assert_eq!(polled["lastWorkflowResult"]["data"]["status"], "approved");
    pair_id
}

/// Pairs the install `init_host`, which may have had a device before.
pub(super) fn pair_device(
    init_host: &NativeCallbackHost,
    init_state: &mut WasmEngineState,
    approver_host: &NativeCallbackHost,
    approver_state: &mut WasmEngineState,
    server: &mut MockAuthServer,
    spec: &PairingApprovalSpec<'_>,
) {
    let pair_id = approve_pairing(
        (init_host, &mut *init_state),
        (approver_host, approver_state),
        server,
        spec,
    );
    let missing_ct = call_raw(
        init_host,
        init_state,
        "remoteAuthWorkflow",
        &json!({ "operation": "finishDevicePairing", "pairingId": pair_id }),
    );
    assert_eq!(missing_ct["ok"], false);
    assert_eq!(missing_ct["code"], "invalid_params");

    let fin_raw = call_ok(
        init_host,
        init_state,
        "remoteAuthWorkflow",
        &json!({ "operation": "finishDevicePairing", "pairingId": pair_id, "claimToken": CLAIM_TOKEN }),
    );
    take_pairing_away(init_host, init_state, &pair_id);
    let finished = drive_workflow(init_host, init_state, server, fin_raw);
    let fwf = &finished["lastWorkflowResult"];
    assert_eq!(fwf["ok"], true, "{fwf}");
    assert_eq!(fwf["sensitiveResultAvailable"], true);
    assert!(fwf["data"].get("token").is_none());
    assert_eq!(finished["authenticated"], true);
    let claimed_fin = call_ok(
        init_host,
        init_state,
        "takeRemoteWorkflowResult",
        &json!({ "workflowId": fwf["requestId"].as_u64().unwrap(), "claimToken": CLAIM_TOKEN }),
    );
    assert!(
        claimed_fin["data"]["token"]
            .as_str()
            .unwrap()
            .starts_with("secret-tok-")
    );
    // The served root waits for its verification.
    assert!(claimed_fin["data"]["rootContainerId"].is_null());
    let mut storage = HostStoragePort::new(init_host);
    let row = get_user_device_enrollment(&mut storage, "https://api.tearleads.test", TEST_USER_ID)
        .unwrap()
        .unwrap();
    assert_eq!(row.status, DeviceEnrollmentStatus::Enrolled);
}

#[test]
fn remote_auth_device_pairing_full_round_trip_root_and_enrolled_device_approvers() {
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let keys = RootKeys::new();
    let (root_host, mut root_state) = enroll_root(&mut server, &keys);

    // 1) Root approves first paired device.
    let (first_host, mut first_state) = pair_new_device(
        &root_host,
        &mut root_state,
        &mut server,
        &PairingApprovalSpec {
            root_verify_b64: &keys.verify,
            root_encap_b64: &keys.encap,
            label: "First Paired Device",
            actor: json!({
                "kind": "root",
                "signingPublicKeyBase64": keys.verify,
                "signingSecretKeyBase64": keys.sign,
                "recoveryPublicKeyBase64": keys.encap,
                "recoverySecretKeyBase64": keys.decap,
            }),
        },
    );

    // 2) First paired device approves second device using actor: { kind: "enrolledDevice" }.
    let _second = pair_new_device(
        &first_host,
        &mut first_state,
        &mut server,
        &PairingApprovalSpec {
            root_verify_b64: &keys.verify,
            root_encap_b64: &keys.encap,
            label: "Second Paired Device",
            actor: json!({ "kind": "enrolledDevice" }),
        },
    );

    // 3) Verify deviceStateRead tracks headKeyEpoch + active epoch KEM key across rotation.
    assert_device_state_read_tracks_key_epoch_rotation(
        &root_host,
        &mut root_state,
        &mut server,
        &keys,
    );
}

fn assert_device_state_read_tracks_key_epoch_rotation(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    server: &mut MockAuthServer,
    keys: &RootKeys,
) {
    let read_req = json!({
        "operation": "deviceStateRead", "userId": TEST_USER_ID,
        "rootSigningPublicKeyBase64": keys.verify, "rootRecoveryPublicKeyBase64": keys.encap,
    });
    let r1 = call_ok(host, state, "remoteAuthWorkflow", &read_req);
    let d1 = drive_workflow(host, state, server, r1)["lastWorkflowResult"]["data"].clone();
    assert_eq!(d1["present"], true);
    assert_eq!(d1["headKeyEpoch"], 1);
    let ep1_pk = d1["headUserEncryptionPublicKey"].as_str().unwrap();
    let ep1_fp = d1["headUserEncryptionKeyFingerprint"].as_str().unwrap();
    assert_ne!(ep1_pk, "");
    assert_eq!(ep1_fp.len(), 64);

    let rot = call_ok(
        host,
        state,
        "remoteAuthWorkflow",
        &json!({
            "operation": "rotateDeviceKeyEpoch", "userId": TEST_USER_ID,
            "rootSigningPublicKeyBase64": keys.verify, "rootRecoveryPublicKeyBase64": keys.encap,
            "actor": {
                "kind": "root", "signingPublicKeyBase64": keys.verify, "signingSecretKeyBase64": keys.sign,
                "recoveryPublicKeyBase64": keys.encap, "recoverySecretKeyBase64": keys.decap,
            },
        }),
    );
    assert_eq!(
        drive_workflow(host, state, server, rot)["lastWorkflowResult"]["data"]["keyEpoch"],
        2
    );

    let r2 = call_ok(host, state, "remoteAuthWorkflow", &read_req);
    let d2 = drive_workflow(host, state, server, r2)["lastWorkflowResult"]["data"].clone();
    assert_eq!(d2["headKeyEpoch"], 2);
    assert_ne!(d2["headUserEncryptionPublicKey"].as_str().unwrap(), ep1_pk);
    assert_ne!(
        d2["headUserEncryptionKeyFingerprint"].as_str().unwrap(),
        ep1_fp
    );
}
