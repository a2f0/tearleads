#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_user_device_enrollment,
};

use crate::auth::tests_remote_auth_ops::{call_ok, call_raw};
use crate::auth::tests_remote_org_removed_device::enrollment;
use crate::auth::tests_remote_pairing_fixtures::{
    MockAuthServer, RootKeys, TEST_USER_ID, drive_workflow, enroll_root, new_install,
};
use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;

pub(crate) const CLAIM_TOKEN: &str = "claim-pair-rec-0123456789abcdef";

pub(crate) struct PairingApprovalSpec<'a> {
    pub(crate) root_verify_b64: &'a str,
    pub(crate) root_encap_b64: &'a str,
    pub(crate) label: &'a str,
    pub(crate) actor: Value,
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
    let (init_host, mut init_state) = new_install(server, false);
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
pub(crate) fn pair_device(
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
    let (second_host, _) = pair_new_device(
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

    // 3) The list opens with the user's first key, and with the next one after a removal.
    let second_id = enrollment(&second_host).device_id;
    let list = |state: &mut WasmEngineState, server: &mut MockAuthServer| {
        let asked = json!({
            "operation": "listDevices", "userId": TEST_USER_ID,
            "rootSigningPublicKeyBase64": keys.verify, "rootRecoveryPublicKeyBase64": keys.encap,
        });
        let started = call_ok(&root_host, state, "remoteAuthWorkflow", &asked);
        let listed = drive_workflow(&root_host, state, server, started);
        let devices = listed["lastWorkflowResult"]["data"]["devices"].as_array();
        let mut labels: Vec<String> = devices
            .unwrap()
            .iter()
            .map(|device| device["label"].as_str().unwrap().to_owned())
            .collect();
        labels.sort();
        labels
    };
    let [first, root, second] = [
        "First Paired Device",
        "Founder Root",
        "Second Paired Device",
    ];
    assert_eq!(list(&mut root_state, &mut server), [first, root, second]);

    let started = call_ok(
        &root_host,
        &mut root_state,
        "remoteAuthWorkflow",
        &json!({
            "operation": "removeDevice", "userId": TEST_USER_ID,
            "rootSigningPublicKeyBase64": keys.verify, "rootRecoveryPublicKeyBase64": keys.encap,
            "actor": { "kind": "enrolledDevice" }, "targetDeviceId": second_id,
        }),
    );
    let removed = drive_workflow(&root_host, &mut root_state, &mut server, started);
    assert_eq!(removed["lastWorkflowResult"]["data"]["keyEpoch"], 2);
    assert_eq!(list(&mut root_state, &mut server), [first, root]);
}
