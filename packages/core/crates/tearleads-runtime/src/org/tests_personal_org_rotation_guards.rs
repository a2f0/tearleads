//! Guard tests for inline removal rotation security incidents, definite 4xx
//! marker cleanup, and step-limit settlement.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpRequest};
use tearleads_client::repos::device_enrollments::{
    clear_pending_personal_org_rotation, mark_pending_personal_org_rotation,
};
use tearleads_client::repos::incidents::list_security_incidents;

use super::super::MAX_QUIET_WAIT_MS;
use super::runtime_tests::{
    ORIGIN, PERSONAL_ORG, advance_to_next_put, advance_to_principal_policy_get,
    deliver_memberships, held_epochs, marker_of, reopen_with_org, set_online, start_removal_to_put,
    start_removal_with_org, two_devices, waiting_at_ms,
};
use crate::auth::tests_remote_auth_ops::{call_ok, deliver_json};
use crate::auth::tests_remote_pairing_fixtures::{TEST_USER_ID, drive_workflow, serve_request};
use crate::host_bridge::HostStoragePort;
use crate::org::tests_remote_unanswered_rotation::{Install, pending};
use crate::remote::remote_tape::RemoteWorkflowOpState;
use crate::sync::sync_effects::PendingHttpOp;
use crate::sync::tests_live_sync_fixtures::{acknowledge_ws, send_known_containers_ack};

/// A keying refusal during inline personal-org rotation must be recorded under
/// `principal.group.rotate` (matching standalone `flushPersonalOrgRotation` and
/// `securityIncidentGuidance.ts`).
#[test]
fn inline_rotation_keying_refusal_records_principal_group_rotate_incident() {
    let (keys, mut server, mut laptop, phone_id) = two_devices();
    let started = start_removal_with_org(&mut laptop, &keys, &phone_id);
    let (_, req, _) = advance_to_principal_policy_get(&mut laptop, &mut server, started);

    // Delivering a malformed policy state (valid 64-hex stateHash, missing
    // signed fields) triggers `SyncError::Keying` during principal-policy
    // verification.
    let forged_policy = json!({
        "currentState": {
            "principalType": "organization",
            "principalId": PERSONAL_ORG,
            "version": 1,
            "stateHash": "a".repeat(64),
        },
        "currentProjection": [],
        "currentGrants": [],
        "previousStates": [],
        "historyPage": { "afterVersion": 0, "nextAfterVersion": null },
    });
    let done = deliver_json(&laptop.host, &mut laptop.state, req.id, 200, &forged_policy);
    let res = &done["lastWorkflowResult"];
    assert_eq!(res["ok"], true, "{done}");
    assert_eq!(res["data"]["personalOrgRotated"], false, "{res}");
    assert_eq!(held_epochs(&laptop), 2);
    assert_eq!(
        waiting_at_ms(&laptop),
        None,
        "keying refusal should not arm infinite background retries"
    );

    let mut storage = HostStoragePort::new(&laptop.host);
    let incidents = list_security_incidents(&mut storage, 20).unwrap();
    assert!(
        incidents
            .iter()
            .any(|inc| inc.operation == "principal.group.rotate"),
        "expected principal.group.rotate incident, got: {incidents:?}"
    );
    assert!(
        !incidents
            .iter()
            .any(|inc| inc.operation == "flushPersonalOrgRotation"),
        "must not record raw flushPersonalOrgRotation operation name: {incidents:?}"
    );
}

/// A clear 4xx refusal on `PUT /auth/device-state` must clear the freshly
/// written pending-rotation marker and must NOT arm background follow-up.
#[test]
fn definite_4xx_refusal_on_device_removal_put_clears_marker_and_skips_retry() {
    let (_server, mut laptop, _status, put_req) = start_removal_to_put();

    let refused = deliver_json(
        &laptop.host,
        &mut laptop.state,
        put_req.id,
        403,
        &json!({ "error": "forbidden" }),
    );
    let res = &refused["lastWorkflowResult"];
    assert_eq!(res["ok"], false, "{refused}");
    assert_eq!(res["serverMayHaveCommitted"], Value::Null, "{res}");
    assert_eq!(
        marker_of(&laptop),
        None,
        "definite 403 refusal on PUT must clear fresh pending-rotation marker"
    );
    assert_eq!(
        waiting_at_ms(&laptop),
        None,
        "definite 403 refusal on PUT must not arm background retry"
    );
}

/// Reaching `MAX_REMOTE_WORKFLOW_STEPS` mid-rotation after `remove_user_device`
/// already committed settles the removal cleanly (`ok: true`, `personalOrgRotated: false`),
/// commits epoch 2, and arms background retry.
#[test]
fn step_limit_during_inline_rotation_commits_removal_and_arms_retry() {
    let (keys, mut server, mut laptop, phone_id) = two_devices();
    let started = start_removal_with_org(&mut laptop, &keys, &phone_id);
    let (at_policy, policy_req, _) =
        advance_to_principal_policy_get(&mut laptop, &mut server, started);
    let sent = at_policy["effects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["type"] == "sendHttp" && e["requestId"].as_u64() == Some(policy_req.id))
        .expect("sendHttp effect for policy request");
    let headers = sent["headers"]
        .as_array()
        .unwrap()
        .iter()
        .map(|h| tearleads_client::ports::HttpHeader {
            name: h["name"].as_str().unwrap().to_owned(),
            value: h["value"].as_str().unwrap().to_owned(),
        })
        .collect();
    let next_request = HttpRequest {
        method: HttpMethod::Get,
        url: policy_req.url,
        headers,
        body: Vec::new(),
    };

    let rt = laptop.state.sync.as_mut().unwrap();
    let op = rt.driver.take_matching_http(policy_req.id).unwrap();
    let PendingHttpOp::RemoteWorkflow(wf) = op else {
        panic!("expected RemoteWorkflow");
    };
    let RemoteWorkflowOpState::Tape(mut st) = *wf else {
        panic!("expected Tape workflow");
    };
    assert!(st.run.removal_rotation_deadline_ms.is_some());

    let mut effects = Vec::new();
    let settled = rt
        .settle_step_limit_removal(&laptop.host, &mut st, &next_request, &mut effects)
        .expect("expected step-limit settlement result");
    assert_eq!(settled["ok"], true, "{settled}");
    assert_eq!(settled["data"]["removedDeviceId"], phone_id, "{settled}");
    assert_eq!(settled["data"]["personalOrgRotated"], false, "{settled}");
    assert!(
        rt.personal_org_rotation.waiting_at_ms().is_some(),
        "step-limit settlement must arm background retry"
    );
    assert_eq!(held_epochs(&laptop), 2);
}

/// If the first removal `PUT` conflicts with 409 (e.g. concurrent rename) and
/// the retried `PUT` is cancelled in flight by going offline, the pending
/// rotation marker must survive so the background follow-up reads the device
/// chain instead of treating the removal as refused.
#[test]
fn conflict_409_then_offline_during_retry_put_keeps_marker_and_reads_chain() {
    let (mut server, mut laptop, _status1, put1) = start_removal_to_put();

    let after_409 = deliver_json(
        &laptop.host,
        &mut laptop.state,
        put1.id,
        409,
        &json!({ "code": "user_device_state_conflict", "error": "conflict" }),
    );
    let (status2, put2) = advance_to_next_put(&mut laptop, &mut server, after_409);
    assert_ne!(put2.id, put1.id);
    // The server commits the retried PUT before the client goes offline.
    assert_eq!(serve_request(&mut server, &status2, put2.id).0, 200);

    let _offline = set_online(&mut laptop, false);
    assert_eq!(
        marker_of(&laptop),
        Some(2),
        "cancelling retried PUT in flight must keep the pending-rotation marker"
    );
    assert!(
        waiting_at_ms(&laptop).is_some(),
        "cancelling retried PUT in flight must arm background follow-up"
    );

    let back_online = set_online(&mut laptop, true);
    let chain_req = pending(&back_online).expect("expected follow-up device chain read");
    assert!(
        chain_req.url.contains("/auth/device-states/"),
        "expected follow-up to read device chain, got {}",
        chain_req.url
    );
}

fn sent_http_id(status: &Value) -> Option<u64> {
    status["effects"]
        .as_array()?
        .iter()
        .find(|effect| effect["type"] == "sendHttp")
        .and_then(|effect| effect["requestId"].as_u64())
}

fn laptop_at_epoch_two() -> (Install, String) {
    let (keys, mut server, mut laptop, phone_id) = two_devices();
    let device_id = laptop.row().device_id;
    let started = laptop.start_removal(&keys, &phone_id);
    let done = drive_workflow(&laptop.host, &mut laptop.state, &mut server, started);
    assert_eq!(done["lastWorkflowResult"]["ok"], true, "{done}");
    assert_eq!(held_epochs(&laptop), 2);
    (laptop, device_id)
}

#[test]
fn quiet_personal_org_waiting_check_does_not_drain_foreground_read() {
    let (mut laptop, device_id) = laptop_at_epoch_two();
    {
        let mut storage = HostStoragePort::new(&laptop.host);
        clear_pending_personal_org_rotation(&mut storage, ORIGIN, TEST_USER_ID, 2).unwrap();
    }
    laptop.state = reopen_with_org(&laptop.host, &device_id);
    let mem_req = pending(&acknowledge_ws(&laptop.host, &mut laptop.state)).expect("memberships");
    let crawl_req = pending(&deliver_memberships(&mut laptop, mem_req.id)).expect("root crawl");
    let fg_read_id = laptop.start_read_model_sync("org-other");
    let after_crawl = laptop.deliver_empty_root_crawl(crawl_req.id);
    assert_eq!(
        after_crawl["canStartForegroundConcurrent"], true,
        "WaitingQuiet personal-org check must not start an exclusive drain lease: {after_crawl}"
    );
    let after_read = laptop.deliver_transient_error(fg_read_id);
    let check_req = pending(&after_read).expect("personal-org check must start once read ends");
    assert!(
        check_req.url.contains("/auth/device-states/"),
        "{}",
        check_req.url
    );

    // Overdue path (`BusySlot::Drain`): advancing past `MAX_QUIET_WAIT_MS` while a
    // foreground read stays open MUST take a drain lease and run once the read ends.
    laptop.state = reopen_with_org(&laptop.host, &device_id);
    let mem_overdue =
        pending(&acknowledge_ws(&laptop.host, &mut laptop.state)).expect("second memberships");
    let crawl_overdue =
        pending(&deliver_memberships(&mut laptop, mem_overdue.id)).expect("second root crawl");
    let fg_overdue_id = laptop.start_read_model_sync("org-other");
    let _ = laptop.deliver_empty_root_crawl(crawl_overdue.id);
    laptop.host.advance_ms(MAX_QUIET_WAIT_MS);
    let draining = call_ok(&laptop.host, &mut laptop.state, "syncStep", &json!({}));
    assert_eq!(
        draining["canStartForegroundConcurrent"], false,
        "overdue personal-org check must take an exclusive drain lease: {draining}"
    );
    let after_overdue = laptop.deliver_transient_error(fg_overdue_id);
    let overdue_req =
        pending(&after_overdue).expect("overdue personal-org check must claim slot after read");
    assert!(
        overdue_req.url.contains("/auth/device-states/"),
        "{}",
        overdue_req.url
    );
}

#[test]
fn marked_personal_org_pending_check_does_not_drain_foreground_read() {
    let (mut laptop, device_id) = laptop_at_epoch_two();
    {
        let mut storage = HostStoragePort::new(&laptop.host);
        mark_pending_personal_org_rotation(
            &mut storage,
            ORIGIN,
            TEST_USER_ID,
            2,
            "2026-04-01T00:00:00Z",
        )
        .unwrap();
    }
    laptop.state = reopen_with_org(&laptop.host, &device_id);
    let _ = call_ok(
        &laptop.host,
        &mut laptop.state,
        "syncRequestCrawl",
        &json!({}),
    );
    let step = call_ok(&laptop.host, &mut laptop.state, "syncStep", &json!({}));
    let open = call_ok(&laptop.host, &mut laptop.state, "syncOnWsOpen", &json!({}));
    let crawl_id = open["pendingHttpRequestId"]
        .as_u64()
        .or_else(|| step["pendingHttpRequestId"].as_u64())
        .expect("initial crawl before ws known_containers");
    let after_init_crawl = laptop.deliver_empty_root_crawl(crawl_id);
    let ws_text = after_init_crawl["effects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["type"] == "sendWebSocket")
        .and_then(|e| e["text"].as_str())
        .expect("known_containers WS frame")
        .to_owned();
    let fg_read_id = laptop.start_read_model_sync("org-other");
    let acked = send_known_containers_ack(&laptop.host, &mut laptop.state, &ws_text);
    assert_eq!(
        acked["canStartForegroundConcurrent"], true,
        "marked Pending->WaitingQuiet must not leave an orphaned drain lease: {acked}"
    );
    let mem_req_id = sent_http_id(&acked).expect("memberships refresh must not be blocked");
    let _ = laptop.deliver_transient_error(fg_read_id);
    let after_mem = deliver_memberships(&mut laptop, mem_req_id);
    let crawl_req = pending(&after_mem).expect("startup root crawl after memberships");
    assert!(
        crawl_req.url.contains("/containers/parent-lanes/query"),
        "{}",
        crawl_req.url
    );
    let after_crawl = laptop.deliver_empty_root_crawl(crawl_req.id);
    let check_req = pending(&after_crawl)
        .expect("marked rotation must start once foreground read and startup sync end");
    assert!(
        check_req.url.contains("/auth/device-states/"),
        "{}",
        check_req.url
    );
}
