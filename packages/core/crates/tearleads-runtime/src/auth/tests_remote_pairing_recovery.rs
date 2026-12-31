#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_user_device_enrollment,
};
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1::ErrorCode;

use crate::auth::tests_remote_org_removed_device::enrollment;
use crate::auth::tests_remote_pairing_fixtures::{
    MockAuthServer, RootKeys, TEST_USER_ID, drive_workflow_proto, enroll_root, new_install,
};
use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::test_host::{
    NativeCallbackHost, assert_proto_err_tag, auth_device_req, auth_op_req, auth_pairing_req,
    enrolled_device_actor, last_remote_workflow_result, parse_workflow_data_json,
    remote_auth_proto, remote_auth_res_proto, root_device_actor, take_remote_data_proto,
};

pub(crate) const CLAIM_TOKEN: &str = "claim-pair-rec-0123456789abcdef";

pub(crate) struct PairingApprovalSpec<'a> {
    pub(crate) keys: &'a RootKeys,
    pub(crate) label: &'a str,
    pub(crate) use_root_actor: bool,
}

/// Exports a pairing that is being finished. An export never waits, so it may take
/// the live pairing away between two steps of the other workflow.
fn take_pairing_away(host: &NativeCallbackHost, state: &mut WasmEngineState, pairing_id: &str) {
    let req = auth_pairing_req(
        pb::RemoteAuthWorkflowOperation::ExportPairingSession,
        pairing_id,
        Some(CLAIM_TOKEN),
    );
    let exported = remote_auth_proto(host, state, &req);
    assert!(last_remote_workflow_result(&exported).ok, "{exported:?}");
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
    let mut start_req = auth_op_req(pb::RemoteAuthWorkflowOperation::StartDevicePairing);
    start_req.claim_token = Some(CLAIM_TOKEN.to_owned());
    start_req.descriptor = Some(pb::RemoteDeviceDescriptor {
        platform: pb::RemoteDevicePlatform::Web as i32,
        os: Some("macOS".to_owned()),
    });
    let started_raw = remote_auth_proto(init_host, init_state, &start_req);
    let started = drive_workflow_proto(init_host, init_state, server, started_raw);
    let swf = last_remote_workflow_result(&started);
    assert!(swf.ok, "{swf:?}");
    let swf_data = parse_workflow_data_json(swf);
    assert!(swf_data.get("pairingToken").is_none());
    let claimed_data =
        take_remote_data_proto(init_host, init_state, swf.request_id.unwrap(), CLAIM_TOKEN);
    let pair_tok = claimed_data["pairingToken"].as_str().unwrap().to_owned();
    let pair_id = swf_data["pairingId"].as_str().unwrap().to_owned();

    let mut ins_req = auth_op_req(pb::RemoteAuthWorkflowOperation::InspectDevicePairing);
    ins_req.pairing_token = Some(pair_tok);
    let ins_raw = remote_auth_proto(approver_host, approver_state, &ins_req);
    let inspected = drive_workflow_proto(approver_host, approver_state, server, ins_raw);
    let iwf = last_remote_workflow_result(&inspected);
    assert!(iwf.ok, "{iwf:?}");
    assert_eq!(
        parse_workflow_data_json(iwf)["descriptor"]["platform"],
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
    let (v, e) = spec.keys.pub_bytes();
    let mut app_req = auth_device_req(
        pb::RemoteAuthWorkflowOperation::ApproveDevicePairing,
        TEST_USER_ID,
        (&v, &e),
    );
    app_req.pairing_id = Some(pair_id.clone());
    app_req.label = Some(spec.label.to_owned());
    app_req.actor = Some(if spec.use_root_actor {
        let fp = spec.keys.open_identity(approver_host, approver_state);
        root_device_actor(&fp)
    } else {
        enrolled_device_actor()
    });
    let app_raw = remote_auth_proto(approver_host, approver_state, &app_req);
    let approved = drive_workflow_proto(approver_host, approver_state, server, app_raw);
    assert!(last_remote_workflow_result(&approved).ok, "{approved:?}");

    let poll_req = auth_pairing_req(
        pb::RemoteAuthWorkflowOperation::PollDevicePairingStatus,
        &pair_id,
        None,
    );
    let poll_raw = remote_auth_proto(init_host, init_state, &poll_req);
    let polled = drive_workflow_proto(init_host, init_state, server, poll_raw);
    assert_eq!(
        parse_workflow_data_json(last_remote_workflow_result(&polled))["status"],
        "approved"
    );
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
    let missing_ct = remote_auth_res_proto(
        init_host,
        init_state,
        &auth_pairing_req(
            pb::RemoteAuthWorkflowOperation::FinishDevicePairing,
            &pair_id,
            None,
        ),
    )
    .unwrap_err();
    assert_proto_err_tag(&missing_ct, ErrorCode::InvalidArgument, "invalid_params");

    let fin_raw = remote_auth_proto(
        init_host,
        init_state,
        &auth_pairing_req(
            pb::RemoteAuthWorkflowOperation::FinishDevicePairing,
            &pair_id,
            Some(CLAIM_TOKEN),
        ),
    );
    take_pairing_away(init_host, init_state, &pair_id);
    let finished = drive_workflow_proto(init_host, init_state, server, fin_raw);
    let fwf = last_remote_workflow_result(&finished);
    assert!(fwf.ok, "{fwf:?}");
    assert_eq!(fwf.sensitive_result_available, Some(true));
    assert!(parse_workflow_data_json(fwf).get("token").is_none());
    assert!(finished.authenticated);
    let claimed_fin_data =
        take_remote_data_proto(init_host, init_state, fwf.request_id.unwrap(), CLAIM_TOKEN);
    assert!(
        claimed_fin_data["token"]
            .as_str()
            .unwrap()
            .starts_with("secret-tok-")
    );
    // The served root waits for its verification.
    assert!(claimed_fin_data["rootContainerId"].is_null());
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
            keys: &keys,
            label: "First Paired Device",
            use_root_actor: true,
        },
    );

    // 2) First paired device approves second device using actor: { kind: "enrolledDevice" }.
    let (second_host, _) = pair_new_device(
        &first_host,
        &mut first_state,
        &mut server,
        &PairingApprovalSpec {
            keys: &keys,
            label: "Second Paired Device",
            use_root_actor: false,
        },
    );

    // 3) The list opens with the user's first key, and with the next one after a removal.
    let second_id = enrollment(&second_host).device_id;
    let list = |state: &mut WasmEngineState, server: &mut MockAuthServer| {
        let req = keys.list_devices_req(None);
        let started = remote_auth_proto(&root_host, state, &req);
        let listed = drive_workflow_proto(&root_host, state, server, started);
        let data = parse_workflow_data_json(last_remote_workflow_result(&listed));
        let mut labels: Vec<String> = data["devices"]
            .as_array()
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

    let rem_req = keys.remove_device_req(&second_id, None, enrolled_device_actor());
    let started = remote_auth_proto(&root_host, &mut root_state, &rem_req);
    let removed = drive_workflow_proto(&root_host, &mut root_state, &mut server, started);
    assert_eq!(
        parse_workflow_data_json(last_remote_workflow_result(&removed))["keyEpoch"],
        2
    );
    assert_eq!(list(&mut root_state, &mut server), [first, root]);
}
