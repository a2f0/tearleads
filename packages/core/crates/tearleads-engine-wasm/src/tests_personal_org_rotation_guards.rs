//! Guard tests for inline removal rotation security incidents, definite 4xx
//! marker cleanup, and step-limit settlement.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpRequest};
use tearleads_client::repos::incidents::list_security_incidents;

use super::runtime_tests::{
    PERSONAL_ORG, advance_to_next_put, advance_to_principal_policy_get, held_epochs, marker_of,
    start_removal_with_org, two_devices, waiting_at_ms,
};
use crate::host_bridge::HostStoragePort;
use crate::remote_tape::RemoteWorkflowOpState;
use crate::sync_effects::PendingHttpOp;
use crate::tests_remote_auth_ops::{call_ok, deliver_json};
use crate::tests_remote_pairing_fixtures::serve_request;
use crate::tests_remote_unanswered_rotation::pending;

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
    let (keys, mut server, mut laptop, phone_id) = two_devices();
    let started = start_removal_with_org(&mut laptop, &keys, &phone_id);
    let (_status, put_req) = advance_to_next_put(&mut laptop, &mut server, started);
    assert_eq!(marker_of(&laptop), Some(2));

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
    let (keys, mut server, mut laptop, phone_id) = two_devices();
    let started = start_removal_with_org(&mut laptop, &keys, &phone_id);
    let (_status1, put1) = advance_to_next_put(&mut laptop, &mut server, started);
    assert_eq!(marker_of(&laptop), Some(2));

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

    let _offline = call_ok(
        &laptop.host,
        &mut laptop.state,
        "syncSetOnline",
        &json!({ "online": false }),
    );
    assert_eq!(
        marker_of(&laptop),
        Some(2),
        "cancelling retried PUT in flight must keep the pending-rotation marker"
    );
    assert!(
        waiting_at_ms(&laptop).is_some(),
        "cancelling retried PUT in flight must arm background follow-up"
    );

    let back_online = call_ok(
        &laptop.host,
        &mut laptop.state,
        "syncSetOnline",
        &json!({ "online": true }),
    );
    let chain_req = pending(&back_online).expect("expected follow-up device chain read");
    assert!(
        chain_req.url.contains("/auth/device-states/"),
        "expected follow-up to read device chain, got {}",
        chain_req.url
    );
}
