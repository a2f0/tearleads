//! Runtime integration tests for inline personal-org rotation and background retry.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use serde_json::{Value, json};
use tearleads_client::repos::device_enrollments::{
    get_pending_personal_org_rotation, get_user_device_enrollment,
};
use tearleads_engine::auth::device_enrollment::decode_key_epoch_secrets;

use super::super::{FIRST_WAIT_MS, UNANSWERED_FIRST_WAIT_MS};
use crate::commands_remote_auth_removal::REMOVAL_ROTATION_TIMEOUT_MS;
use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::tests_remote_auth_ops::{call_ok, deliver_json};
use crate::tests_remote_pairing_fixtures::{
    MockAuthServer, RootKeys, TEST_USER_ID, answer_request, enroll_root, serve_request, start_sync,
};
use crate::tests_remote_unanswered_rotation::{Install, pending};
use crate::tests_wave8b_runtime::acknowledge_ws;

const ORIGIN: &str = "https://api.tearleads.test";
const PERSONAL_ORG: &str = "org-personal";

fn start_removal_with_org(install: &mut Install, keys: &RootKeys, device_id: &str) -> Value {
    call_ok(
        &install.host,
        &mut install.state,
        "remoteAuthWorkflow",
        &json!({
            "operation": "removeDevice",
            "userId": TEST_USER_ID,
            "rootSigningPublicKeyBase64": keys.verify,
            "rootRecoveryPublicKeyBase64": keys.encap,
            "targetDeviceId": device_id,
            "organizationId": PERSONAL_ORG,
            "actor": { "kind": "enrolledDevice" },
        }),
    )
}

fn latest_timer_id(status: &Value) -> Option<u64> {
    status["effects"]
        .as_array()?
        .iter()
        .rev()
        .find(|e| e["type"] == "scheduleTimer")
        .and_then(|e| e["timerId"].as_u64())
}

fn advance_to_principal_policy_get(
    install: &mut Install,
    server: &mut MockAuthServer,
    mut status: Value,
) -> (
    Value,
    crate::tests_remote_unanswered_rotation::Request,
    Option<u64>,
) {
    let mut timer_id = latest_timer_id(&status);
    for _ in 0..16 {
        let req = pending(&status).expect("expected pending HTTP request");
        if req.url.contains("/principals/") {
            return (status, req, timer_id);
        }
        status = answer_request(&install.host, &mut install.state, server, &status, req.id);
        if let Some(next_timer) = latest_timer_id(&status) {
            timer_id = Some(next_timer);
        }
    }
    panic!("inline personal-org rotation never requested /principals/");
}

fn marker_of(install: &Install) -> Option<i64> {
    let mut storage = HostStoragePort::new(&install.host);
    get_pending_personal_org_rotation(&mut storage, ORIGIN, TEST_USER_ID).unwrap()
}

fn held_epochs(install: &Install) -> usize {
    let mut storage = HostStoragePort::new(&install.host);
    let row = get_user_device_enrollment(&mut storage, ORIGIN, TEST_USER_ID)
        .unwrap()
        .unwrap();
    decode_key_epoch_secrets(&row.key_epoch_secrets)
        .unwrap()
        .len()
}

#[test]
fn remove_device_commits_removal_and_arms_retry_when_inline_rotation_hits_503() {
    let keys = RootKeys::new();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let phone = Install::enroll(&mut server, &keys);
    let mut laptop = Install::enroll(&mut server, &keys);
    let phone_id = phone.row().device_id;

    let started = start_removal_with_org(&mut laptop, &keys, &phone_id);
    let (at_policy, req, _) = advance_to_principal_policy_get(&mut laptop, &mut server, started);
    assert!(req.url.contains(PERSONAL_ORG), "{}", req.url);

    let failed = deliver_json(
        &laptop.host,
        &mut laptop.state,
        req.id,
        503,
        &json!({ "error": "unavailable" }),
    );
    let res = &failed["lastWorkflowResult"];
    assert_eq!(res["ok"], true, "{failed}");
    assert_eq!(res["data"]["removedDeviceId"], phone_id, "{res}");
    assert_eq!(res["data"]["removedCurrentDevice"], false, "{res}");
    assert_eq!(res["data"]["personalOrgRotated"], false, "{res}");
    assert_eq!(held_epochs(&laptop), 2);
    assert_eq!(marker_of(&laptop), Some(2));
    assert!(
        laptop
            .state
            .sync
            .as_ref()
            .unwrap()
            .personal_org_rotation
            .waiting_at_ms()
            .is_some(),
        "retry should be armed after 503"
    );

    // After FIRST_WAIT_MS, pumping starts the background personal-org rotation.
    let _ = at_policy;
    laptop.host.advance_ms(FIRST_WAIT_MS);
    let stepped = call_ok(&laptop.host, &mut laptop.state, "syncStep", &json!({}));
    let retry_req = pending(&stepped).expect("expected retry HTTP request");
    assert!(
        retry_req.url.contains("/auth/device-states/"),
        "{}",
        retry_req.url
    );
    let after_chain = answer_request(
        &laptop.host,
        &mut laptop.state,
        &mut server,
        &stepped,
        retry_req.id,
    );
    let policy_req = pending(&after_chain).expect("expected org policy read on retry");
    assert!(
        policy_req
            .url
            .contains(&format!("/principals/organization/{PERSONAL_ORG}/policy")),
        "{}",
        policy_req.url
    );
}

#[test]
fn remove_device_commits_removal_when_going_offline_or_stalling_mid_rotation() {
    // Going offline mid-rotation settles the removal cleanly and retries on reconnect.
    let keys = RootKeys::new();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let phone = Install::enroll(&mut server, &keys);
    let mut laptop = Install::enroll(&mut server, &keys);
    let phone_id = phone.row().device_id;

    let started = start_removal_with_org(&mut laptop, &keys, &phone_id);
    let (_at_policy, _req, _) = advance_to_principal_policy_get(&mut laptop, &mut server, started);
    let offline = call_ok(
        &laptop.host,
        &mut laptop.state,
        "syncSetOnline",
        &json!({ "online": false }),
    );
    let res = &offline["lastWorkflowResult"];
    assert_eq!(res["ok"], true, "{offline}");
    assert_eq!(res["data"]["personalOrgRotated"], false, "{res}");
    assert_eq!(held_epochs(&laptop), 2);
    assert_eq!(marker_of(&laptop), Some(2));
    assert!(
        laptop
            .state
            .sync
            .as_ref()
            .unwrap()
            .personal_org_rotation
            .waiting_at_ms()
            .is_some()
    );
    let back_online = call_ok(
        &laptop.host,
        &mut laptop.state,
        "syncSetOnline",
        &json!({ "online": true }),
    );
    let retry_req = pending(&back_online).expect("expected immediate retry on reconnect");
    assert!(
        retry_req.url.contains("/auth/device-states/"),
        "{}",
        retry_req.url
    );

    // Stalling mid-rotation expires after REMOVAL_ROTATION_TIMEOUT_MS and arms retry.
    let second_phone = Install::enroll(&mut server, &keys);
    let mut tablet = Install::enroll(&mut server, &keys);
    let second_phone_id = second_phone.row().device_id;
    let started2 = start_removal_with_org(&mut tablet, &keys, &second_phone_id);
    let (_at_policy2, _req2, timer_id) =
        advance_to_principal_policy_get(&mut tablet, &mut server, started2);
    let timer_id = timer_id.expect("expected removal rotation timeout timer");
    tablet.host.advance_ms(REMOVAL_ROTATION_TIMEOUT_MS);
    let timed_out = call_ok(
        &tablet.host,
        &mut tablet.state,
        "syncOnTimer",
        &json!({ "timerId": timer_id }),
    );
    let res2 = &timed_out["lastWorkflowResult"];
    assert_eq!(res2["ok"], true, "{timed_out}");
    assert_eq!(res2["data"]["personalOrgRotated"], false, "{res2}");
    assert_eq!(held_epochs(&tablet), 3);
    assert!(
        tablet
            .state
            .sync
            .as_ref()
            .unwrap()
            .personal_org_rotation
            .waiting_at_ms()
            .is_some()
    );
}

#[test]
fn unanswered_removal_drop_arms_background_followup_without_restart() {
    let keys = RootKeys::new();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let phone = Install::enroll(&mut server, &keys);
    let mut laptop = Install::enroll(&mut server, &keys);
    let phone_id = phone.row().device_id;

    let mut status = start_removal_with_org(&mut laptop, &keys, &phone_id);
    let put_req = loop {
        let req = pending(&status).expect("expected request");
        if req.method == "PUT" {
            break req;
        }
        status = answer_request(
            &laptop.host,
            &mut laptop.state,
            &mut server,
            &status,
            req.id,
        );
    };
    let (code, _) = serve_request(&mut server, &status, put_req.id);
    assert_eq!(code, 200);
    assert_eq!(marker_of(&laptop), Some(2));
    assert_eq!(held_epochs(&laptop), 1);

    let dropped = call_ok(
        &laptop.host,
        &mut laptop.state,
        "syncDeliverHttpError",
        &json!({ "requestId": put_req.id, "kind": "network", "message": "connection reset" }),
    );
    let res = &dropped["lastWorkflowResult"];
    assert_eq!(res["ok"], false, "{dropped}");
    assert_eq!(res["serverMayHaveCommitted"], true, "{res}");
    assert!(
        laptop
            .state
            .sync
            .as_ref()
            .unwrap()
            .personal_org_rotation
            .waiting_at_ms()
            .is_some(),
        "unanswered removal must arm background retry without restart"
    );

    laptop.host.advance_ms(UNANSWERED_FIRST_WAIT_MS);
    let mut follow = call_ok(&laptop.host, &mut laptop.state, "syncStep", &json!({}));
    for _ in 0..8 {
        let req = pending(&follow).expect("expected follow-up request");
        if req
            .url
            .contains(&format!("/principals/organization/{PERSONAL_ORG}/policy"))
        {
            assert_eq!(marker_of(&laptop), Some(2));
            return;
        }
        follow = answer_request(
            &laptop.host,
            &mut laptop.state,
            &mut server,
            &follow,
            req.id,
        );
    }
    panic!("background follow-up never recovered epoch 2 and read org policy");
}

#[test]
fn permanent_403_refusal_during_inline_rotation_commits_removal_without_retry() {
    let keys = RootKeys::new();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let phone = Install::enroll(&mut server, &keys);
    let mut laptop = Install::enroll(&mut server, &keys);
    let phone_id = phone.row().device_id;

    let started = start_removal_with_org(&mut laptop, &keys, &phone_id);
    let (_at_policy, req, _) = advance_to_principal_policy_get(&mut laptop, &mut server, started);
    let refused = deliver_json(
        &laptop.host,
        &mut laptop.state,
        req.id,
        403,
        &json!({ "error": "forbidden" }),
    );
    let res = &refused["lastWorkflowResult"];
    assert_eq!(res["ok"], true, "{refused}");
    assert_eq!(res["data"]["personalOrgRotated"], false, "{res}");
    assert_eq!(held_epochs(&laptop), 2);
    assert_eq!(
        laptop
            .state
            .sync
            .as_ref()
            .unwrap()
            .personal_org_rotation
            .waiting_at_ms(),
        None,
        "403 refusal should not arm infinite background retries"
    );
}

#[test]
fn fresh_runtime_skips_at_epoch_one_and_triggers_when_marker_exists() {
    let keys = RootKeys::new();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let (host, _) = enroll_root(&mut server, &keys);
    let device_id = {
        let mut storage = HostStoragePort::new(&host);
        get_user_device_enrollment(&mut storage, ORIGIN, TEST_USER_ID)
            .unwrap()
            .unwrap()
            .device_id
    };

    // Fresh runtime at epoch 1 with no marker sends nothing and schedules no rotation timer.
    let mut state = WasmEngineState::new();
    start_sync(&host, &mut state, TEST_USER_ID, &device_id, true);
    state.sync.as_mut().unwrap().session_root_binding = Some((
        TEST_USER_ID.to_owned(),
        PERSONAL_ORG.to_owned(),
        "root-1".to_owned(),
    ));
    let acked = acknowledge_ws(&host, &mut state);
    assert!(
        pending(&acked).is_none_or(|req| {
            !req.url.contains("/auth/device-states/") && !req.url.contains("/principals/")
        }),
        "{acked}"
    );
    assert_eq!(
        state
            .sync
            .as_ref()
            .unwrap()
            .personal_org_rotation
            .due_at_ms_for(Some(TEST_USER_ID), true),
        None
    );

    // With a durable pending rotation marker, pre-sync waits for WS acknowledgement
    // and then starts follow-up immediately upon acknowledgement.
    {
        let mut storage = HostStoragePort::new(&host);
        tearleads_client::repos::device_enrollments::mark_pending_personal_org_rotation(
            &mut storage,
            ORIGIN,
            TEST_USER_ID,
            2,
            "2026-01-01T00:00:00.000Z",
        )
        .unwrap();
    }
    state = WasmEngineState::new();
    start_sync(&host, &mut state, TEST_USER_ID, &device_id, true);
    state.sync.as_mut().unwrap().session_root_binding = Some((
        TEST_USER_ID.to_owned(),
        PERSONAL_ORG.to_owned(),
        "root-1".to_owned(),
    ));
    let pre_ack = call_ok(&host, &mut state, "syncStep", &json!({}));
    assert!(
        pending(&pre_ack).is_none_or(|req| {
            !req.url.contains("/auth/device-states/") && !req.url.contains("/principals/")
        }),
        "pre-sync should not hijack slot before realtime acknowledgement: {pre_ack}"
    );
    let acked2 = acknowledge_ws(&host, &mut state);
    let req = pending(&acked2).expect("expected automatic background follow-up for marker");
    assert!(req.url.contains("/auth/device-states/"), "{}", req.url);
}
