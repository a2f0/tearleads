//! Runtime integration tests for inline personal-org rotation and background retry.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use serde_json::{Value, json};
use tearleads_client::repos::device_enrollments::{
    clear_pending_personal_org_rotation, get_pending_personal_org_rotation,
    get_user_device_enrollment, mark_pending_personal_org_rotation,
};
use tearleads_engine::auth::device_enrollment::decode_key_epoch_secrets;

use super::super::{FIRST_WAIT_MS, MAX_QUIET_WAIT_MS, UNANSWERED_FIRST_WAIT_MS};
use crate::auth::commands_remote_auth_removal::REMOVAL_ROTATION_TIMEOUT_MS;
use crate::auth::tests_remote_auth_ops::{deliver_json, sync_step_json};
use crate::auth::tests_remote_org_removed_device::go_live;
use crate::auth::tests_remote_pairing_fixtures::{
    MockAuthServer, RootKeys, TEST_USER_ID, answer_request, drive_workflow, enroll_root,
    serve_request, start_sync,
};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::org::personal_org_rotation_retry::PersonalOrgRotationEvent;
use crate::org::tests_remote_unanswered_rotation::{Install, Request, pending};
use crate::session_state::WasmEngineState;
use crate::test_host::{
    acknowledge_ws_proto, find_send_http_effect, last_remote_workflow_result,
    parse_workflow_data_json, sync_on_timer_proto,
};

pub(super) const ORIGIN: &str = "https://api.tearleads.test";
pub(super) const PERSONAL_ORG: &str = "org-personal";

pub(super) fn two_devices() -> (RootKeys, MockAuthServer, Install, String) {
    let keys = RootKeys::new();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let phone = Install::enroll(&mut server, &keys);
    let laptop = Install::enroll(&mut server, &keys);
    let phone_id = phone.row().device_id;
    (keys, server, laptop, phone_id)
}

pub(super) fn waiting_at_ms(install: &Install) -> Option<u64> {
    install
        .state
        .sync
        .as_ref()
        .unwrap()
        .personal_org_rotation
        .waiting_at_ms()
}

pub(super) fn start_removal_with_org(
    install: &mut Install,
    keys: &RootKeys,
    device_id: &str,
) -> Value {
    let req = keys.remove_device_req(
        device_id,
        Some(PERSONAL_ORG),
        crate::test_host::enrolled_device_actor(),
    );
    let status = crate::test_host::remote_auth_proto(&install.host, &mut install.state, &req);
    crate::test_host::proto_status_to_test_json(&status)
}

fn latest_timer_id(status: &Value) -> Option<u64> {
    status["effects"]
        .as_array()?
        .iter()
        .rev()
        .find(|e| e["type"] == "scheduleTimer")
        .and_then(|e| e["timerId"].as_u64())
}

pub(super) fn advance_to_principal_policy_get(
    install: &mut Install,
    server: &mut MockAuthServer,
    mut status: Value,
) -> (Value, Request, Option<u64>) {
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

pub(super) fn advance_to_next_put(
    install: &mut Install,
    server: &mut MockAuthServer,
    mut status: Value,
) -> (Value, Request) {
    loop {
        let req = pending(&status).expect("expected request");
        if req.method == "PUT" {
            return (status, req);
        }
        status = answer_request(&install.host, &mut install.state, server, &status, req.id);
    }
}

pub(super) fn set_online(
    install: &mut Install,
    online: bool,
) -> tearleads_proto::engine::v1::SyncStatus {
    crate::test_host::sync_set_online_proto(&install.host, &mut install.state, online)
}

pub(super) fn start_removal_to_put() -> (MockAuthServer, Install, Value, Request) {
    let (keys, mut server, mut laptop, phone_id) = two_devices();
    let started = start_removal_with_org(&mut laptop, &keys, &phone_id);
    let (status, put_req) = advance_to_next_put(&mut laptop, &mut server, started);
    assert_eq!(marker_of(&laptop), Some(2));
    (server, laptop, status, put_req)
}

pub(super) fn marker_of(install: &Install) -> Option<i64> {
    let mut storage = HostStoragePort::new(&install.host);
    get_pending_personal_org_rotation(&mut storage, ORIGIN, TEST_USER_ID).unwrap()
}

pub(super) fn held_epochs(install: &Install) -> usize {
    let mut storage = HostStoragePort::new(&install.host);
    let row = get_user_device_enrollment(&mut storage, ORIGIN, TEST_USER_ID)
        .unwrap()
        .unwrap();
    decode_key_epoch_secrets(&row.key_epoch_secrets)
        .unwrap()
        .len()
}

pub(super) fn deliver_memberships(install: &mut Install, req_id: u64) -> Value {
    deliver_json(
        &install.host,
        &mut install.state,
        req_id,
        200,
        &json!({ "memberships": [], "revision": "rev-1" }),
    )
}

fn due_at_ms(state: &WasmEngineState) -> Option<u64> {
    state
        .sync
        .as_ref()
        .unwrap()
        .personal_org_rotation
        .due_at_ms_for(Some(TEST_USER_ID), true)
}

pub(super) fn reopen_with_org(
    host: &crate::test_host::NativeCallbackHost,
    device_id: &str,
) -> WasmEngineState {
    let mut state = WasmEngineState::new();
    start_sync(host, &mut state, TEST_USER_ID, device_id, true);
    state.sync.as_mut().unwrap().session_root_binding = Some((
        TEST_USER_ID.to_owned(),
        PERSONAL_ORG.to_owned(),
        "root-1".to_owned(),
    ));
    state
}

/// Removes the phone from the laptop, whose read of the organization's policy is
/// answered with what no retry would change: the removal stands, the
/// organization keeps its key, and nothing is scheduled.
#[track_caller]
pub(super) fn remove_and_refuse_policy_for_good(status: u16, body: &Value) -> Install {
    let (keys, mut server, mut laptop, phone_id) = two_devices();
    let started = start_removal_with_org(&mut laptop, &keys, &phone_id);
    let (_, req, _) = advance_to_principal_policy_get(&mut laptop, &mut server, started);
    let done = deliver_json(&laptop.host, &mut laptop.state, req.id, status, body);
    let res = &done["lastWorkflowResult"];
    assert_eq!(res["ok"], true, "{done}");
    assert_eq!(res["data"]["personalOrgRotated"], false, "{res}");
    assert_eq!(held_epochs(&laptop), 2);
    assert_eq!(
        waiting_at_ms(&laptop),
        None,
        "a final refusal should not arm infinite background retries"
    );
    laptop
}

/// A laptop that has removed the phone without naming an organization, and its ID.
#[track_caller]
pub(super) fn laptop_at_epoch_two() -> (Install, String) {
    let (keys, mut server, mut laptop, phone_id) = two_devices();
    let device_id = laptop.row().device_id;
    let started = laptop.start_removal(&keys, &phone_id);
    let done = drive_workflow(&laptop.host, &mut laptop.state, &mut server, started);
    assert_eq!(done["lastWorkflowResult"]["ok"], true, "{done}");
    assert_eq!(held_epochs(&laptop), 2);
    (laptop, device_id)
}

/// The same, where nothing says that the organization's key is still to change.
#[track_caller]
pub(super) fn laptop_at_epoch_two_without_marker() -> (Install, String) {
    let (laptop, device_id) = laptop_at_epoch_two();
    let mut storage = HostStoragePort::new(&laptop.host);
    clear_pending_personal_org_rotation(&mut storage, ORIGIN, TEST_USER_ID, 2).unwrap();
    (laptop, device_id)
}

/// The client asks for the user's device chain, with which a rotation starts.
#[track_caller]
pub(super) fn assert_reads_device_chain(url: &str) {
    assert!(url.contains("/auth/device-states/"), "{url}");
}

/// The client asks for the folders of its roots.
#[track_caller]
pub(super) fn assert_crawls_roots(url: &str) {
    assert!(url.contains("/containers/parent-lanes/query"), "{url}");
}

#[test]
fn remove_device_commits_removal_evicts_caches_and_arms_retry_on_503() {
    let (keys, mut server, mut laptop, phone_id) = two_devices();

    // Prime a cached container projection on a live executor so we prove a
    // failed inline rotation evicts potentially stale projections.
    go_live(&laptop.host, &mut laptop.state);
    laptop
        .state
        .sync
        .as_mut()
        .unwrap()
        .executor
        .as_mut()
        .unwrap()
        .prime_verified_container_projection("folder-1".to_owned(), json!({ "id": "folder-1" }));

    let started = start_removal_with_org(&mut laptop, &keys, &phone_id);
    let (_at_policy, req, _) = advance_to_principal_policy_get(&mut laptop, &mut server, started);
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
    assert!(waiting_at_ms(&laptop).is_some(), "retry armed after 503");
    assert!(
        laptop
            .state
            .sync
            .as_ref()
            .unwrap()
            .executor
            .as_ref()
            .unwrap()
            .cached_verified_container_projection("folder-1")
            .is_none(),
        "failed inline rotation must evict cached executor projections"
    );
    assert!(
        failed["effects"].as_array().unwrap().iter().any(|e| {
            e["type"] == "invalidateSlices"
                && ["org-manager", "explorer"]
                    .iter()
                    .all(|s| e["sliceKeys"].as_array().unwrap().contains(&json!(s)))
        }),
        "failed inline rotation must invalidate org-manager and explorer: {failed}"
    );

    // After FIRST_WAIT_MS, pumping starts the background personal-org rotation.
    laptop.host.advance_ms(FIRST_WAIT_MS);
    let stepped = sync_step_json(&laptop.host, &mut laptop.state);
    let retry_req = pending(&stepped).expect("expected retry HTTP request");
    assert_reads_device_chain(&retry_req.url);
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
    let (keys, mut server, mut laptop, phone_id) = two_devices();
    let started = start_removal_with_org(&mut laptop, &keys, &phone_id);
    let _ = advance_to_principal_policy_get(&mut laptop, &mut server, started);
    let offline = set_online(&mut laptop, false);
    let res = last_remote_workflow_result(&offline);
    assert!(res.ok, "{offline:?}");
    assert_eq!(
        parse_workflow_data_json(res)["personalOrgRotated"],
        false,
        "{res:?}"
    );
    assert_eq!(held_epochs(&laptop), 2);
    assert_eq!(marker_of(&laptop), Some(2));
    assert!(waiting_at_ms(&laptop).is_some());

    let back_online = set_online(&mut laptop, true);
    let retry_req =
        find_send_http_effect(&back_online).expect("expected immediate retry on reconnect");
    assert_reads_device_chain(&retry_req.url);

    // Stalling mid-rotation expires after REMOVAL_ROTATION_TIMEOUT_MS and arms retry.
    let second_phone = Install::enroll(&mut server, &keys);
    let mut tablet = Install::enroll(&mut server, &keys);
    let second_phone_id = second_phone.row().device_id;
    let started2 = start_removal_with_org(&mut tablet, &keys, &second_phone_id);
    let (_, _, timer_id) = advance_to_principal_policy_get(&mut tablet, &mut server, started2);
    let timer_id = timer_id.expect("expected removal rotation timeout timer");
    tablet.host.advance_ms(REMOVAL_ROTATION_TIMEOUT_MS);
    let timed_out = sync_on_timer_proto(&tablet.host, &mut tablet.state, timer_id);
    let res2 = last_remote_workflow_result(&timed_out);
    assert!(res2.ok, "{timed_out:?}");
    assert_eq!(
        parse_workflow_data_json(res2)["personalOrgRotated"],
        false,
        "{res2:?}"
    );
    assert_eq!(held_epochs(&tablet), 3);
    assert!(waiting_at_ms(&tablet).is_some());
}

#[test]
fn unanswered_removal_drop_arms_background_followup_without_restart() {
    let (mut server, mut laptop, status, put_req) = start_removal_to_put();
    assert_eq!(serve_request(&mut server, &status, put_req.id).0, 200);
    assert_eq!(held_epochs(&laptop), 1);

    let dropped = crate::test_host::sync_deliver_http_error_proto(
        &laptop.host,
        &mut laptop.state,
        put_req.id,
        "connection reset",
    );
    let res = last_remote_workflow_result(&dropped);
    assert!(!res.ok, "{dropped:?}");
    assert_eq!(res.server_may_have_committed, Some(true), "{res:?}");
    assert!(
        waiting_at_ms(&laptop).is_some(),
        "unanswered removal must arm background retry without restart"
    );

    laptop.host.advance_ms(UNANSWERED_FIRST_WAIT_MS);
    let mut follow = sync_step_json(&laptop.host, &mut laptop.state);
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
    let _ = remove_and_refuse_policy_for_good(403, &json!({ "error": "forbidden" }));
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
    let mut state = reopen_with_org(&host, &device_id);
    let acked = acknowledge_ws_proto(&host, &mut state);
    assert!(
        find_send_http_effect(&acked).is_none_or(|req| {
            !req.url.contains("/auth/device-states/") && !req.url.contains("/principals/")
        }),
        "{acked:?}"
    );
    assert_eq!(due_at_ms(&state), None);

    // With a durable pending rotation marker, pre-sync waits for WS acknowledgement
    // and then starts follow-up immediately upon acknowledgement.
    {
        let mut storage = HostStoragePort::new(&host);
        mark_pending_personal_org_rotation(
            &mut storage,
            ORIGIN,
            TEST_USER_ID,
            2,
            "2026-01-01T00:00:00.000Z",
        )
        .unwrap();
    }
    state = reopen_with_org(&host, &device_id);
    let pre_ack = sync_step_json(&host, &mut state);
    assert!(
        pending(&pre_ack).is_none_or(|req| {
            !req.url.contains("/auth/device-states/") && !req.url.contains("/principals/")
        }),
        "pre-sync should not hijack slot before realtime acknowledgement: {pre_ack}"
    );
    let acked2 = acknowledge_ws_proto(&host, &mut state);
    let req =
        find_send_http_effect(&acked2).expect("expected automatic background follow-up for marker");
    assert_reads_device_chain(&req.url);
}

#[test]
fn newer_epoch_without_marker_waits_for_quiet_caps_at_ten_seconds_and_skips_recheck() {
    let (mut laptop, device_id) = laptop_at_epoch_two_without_marker();

    // Reopen at epoch 2 with no marker: ack triggers background memberships refresh,
    // so the routine stale-key check must wait for quiet (capped at MAX_QUIET_WAIT_MS).
    laptop.state = reopen_with_org(&laptop.host, &device_id);
    let acked = acknowledge_ws_proto(&laptop.host, &mut laptop.state);
    let bg_req =
        find_send_http_effect(&acked).expect("expected background memberships request on ack");
    assert!(
        bg_req.url.contains("/organization-memberships"),
        "quiet check must not preempt startup background pass: {}",
        bg_req.url
    );
    assert_eq!(
        due_at_ms(&laptop.state),
        Some(laptop.host.now_ms() + MAX_QUIET_WAIT_MS)
    );

    // Answering memberships moves to the queued root crawl (still busy -> still waiting).
    let still_busy = deliver_memberships(&mut laptop, bg_req.request_id);
    let crawl_req = pending(&still_busy).expect("expected startup root crawl");
    assert_crawls_roots(&crawl_req.url);

    // Once the root crawl finishes and sync goes quiet, the stale-key check starts.
    let quiet = deliver_json(
        &laptop.host,
        &mut laptop.state,
        crawl_req.id,
        200,
        &json!({ "results": [{ "laneId": "root", "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": Value::Null } }] }),
    );
    let check_req = pending(&quiet).expect("expected stale-key check once sync goes quiet");
    assert_reads_device_chain(&check_req.url);

    // Advancing MAX_QUIET_WAIT_MS (10s) while busy preempts the next queued crawl.
    laptop.state = reopen_with_org(&laptop.host, &device_id);
    let acked2 = acknowledge_ws_proto(&laptop.host, &mut laptop.state);
    let bg_req2 = find_send_http_effect(&acked2).expect("second memberships");
    laptop.host.advance_ms(MAX_QUIET_WAIT_MS);
    let cap_req = pending(&deliver_memberships(&mut laptop, bg_req2.request_id))
        .expect("10s-cap stale-key check");
    assert!(
        cap_req.url.contains("/auth/device-states/"),
        "10s cap should run before queued crawl: {}",
        cap_req.url
    );

    // Once settled at epoch 2, another LocalCheckWanted skips with zero HTTP and zero timer.
    let rt = laptop.state.sync.as_mut().unwrap();
    rt.end_personal_org_rotation();
    rt.personal_org_rotation
        .apply(PersonalOrgRotationEvent::Finished {
            user_id: TEST_USER_ID.to_owned(),
            organization_id: PERSONAL_ORG.to_owned(),
            key_epoch_count: Some(2),
        });
    rt.personal_org_rotation
        .apply(PersonalOrgRotationEvent::LocalCheckWanted);
    let skipped = sync_step_json(&laptop.host, &mut laptop.state);
    assert!(
        pending(&skipped).is_none_or(|r| !r.url.contains("/auth/device-states/")),
        "{skipped}"
    );
    assert_eq!(due_at_ms(&laptop.state), None);
}
