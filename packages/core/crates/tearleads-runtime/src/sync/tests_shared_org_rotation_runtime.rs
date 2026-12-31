//! Runtime integration tests for engine-driven shared-organization key rotation
//! and `system-monitor` slice group key refusals.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::key_looks::{OrganizationKeyLook, save_organization_key_look};
use tearleads_proto::Message as _;
use tearleads_proto::engine::v1::{
    GetSliceSnapshotRequest, GetSliceSnapshotResponse, SetOrgSyncPauseRequest,
    SetOrgSyncPauseResponse, SystemMonitorSliceParams, get_slice_snapshot_request,
    get_slice_snapshot_response,
};
use tearleads_proto::v1::{RpcRequest, RpcResponse, rpc_response};

use super::super::SharedKeyRotationTimingMs;
use crate::auth::tests_remote_auth_ops::{call_ok, deliver_json};
use crate::auth::tests_remote_pairing_fixtures::{
    MockAuthServer, RootKeys, TEST_USER_ID, start_sync,
};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::org::tests_remote_unanswered_rotation::{Install, pending};
use crate::proto_dispatch::dispatch_engine_proto_with_state;
use crate::session_state::WasmEngineState;
use crate::test_host::{
    NativeCallbackHost, acknowledge_ws_proto, find_send_http_effect, sync_logout_with_revoke_proto,
};

pub(super) const TEAM_ORG: &str = "org-team";
pub(super) const CLUB_ORG: &str = "org-club";
pub(super) const CAROL: &str = "carol";

pub(super) fn fast_timing() -> SharedKeyRotationTimingMs {
    SharedKeyRotationTimingMs {
        after_connect: 50,
        min_interval: 250,
        max_retry: 2_000,
        max_quiet_wait: 500,
        repeat: None,
    }
}

pub(super) fn read_system_monitor_refusals(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
) -> Vec<(String, String, Option<String>, String)> {
    let req = RpcRequest {
        method: "tearleads.engine.v1.EngineSliceService/GetSliceSnapshot".to_owned(),
        payload: GetSliceSnapshotRequest {
            params: Some(get_slice_snapshot_request::Params::SystemMonitor(
                SystemMonitorSliceParams {
                    incident_limit: Some(1),
                    intent_limit: Some(1),
                },
            )),
        }
        .encode_to_vec(),
    };
    let raw = dispatch_engine_proto_with_state(host, state, &req.encode_to_vec());
    let resp = RpcResponse::decode(raw.as_slice()).unwrap();
    let Some(rpc_response::Result::Payload(ref payload)) = resp.result else {
        panic!("GetSliceSnapshot failed: {resp:?}");
    };
    let snap = GetSliceSnapshotResponse::decode(payload.as_slice()).unwrap();
    let Some(get_slice_snapshot_response::State::SystemMonitor(mon)) = snap.state else {
        panic!("expected system-monitor slice state");
    };
    mon.group_key_refusals
        .into_iter()
        .map(|r| (r.organization_id, r.group_id, r.user_id, r.reason))
        .collect()
}

pub(super) fn pause_org(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    org_id: &str,
    paused: bool,
) {
    let req = RpcRequest {
        method: "tearleads.engine.v1.EngineOrgService/SetOrgSyncPause".to_owned(),
        payload: SetOrgSyncPauseRequest {
            organization_id: org_id.to_owned(),
            paused,
            resume_nonce: None,
        }
        .encode_to_vec(),
    };
    let raw = dispatch_engine_proto_with_state(host, state, &req.encode_to_vec());
    let resp = RpcResponse::decode(raw.as_slice()).unwrap();
    let Some(rpc_response::Result::Payload(ref payload)) = resp.result else {
        panic!("SetOrgSyncPause failed: {resp:?}");
    };
    let _ = SetOrgSyncPauseResponse::decode(payload.as_slice()).unwrap();
}

pub(crate) fn seed_admin_requester_for(host: &NativeCallbackHost, org_id: &str, user_id: &str) {
    let mut storage = HostStoragePort::new(host);
    storage
        .exec(&SqlQuery {
            sql: r#"INSERT INTO "organization_read_model_requesters"
                    (organization_id, user_id, is_org_admin, applied_cursor, updated_at)
                    VALUES (?1, ?2, 1, 'cur-1', '2026-01-01T00:00:00Z')"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(org_id.to_owned()),
                SqlValue::Text(user_id.to_owned()),
            ],
        })
        .unwrap();
}

pub(super) fn seed_admin_requester(host: &NativeCallbackHost, org_id: &str) {
    seed_admin_requester_for(host, org_id, TEST_USER_ID);
}

pub(super) fn seed_cached_refusals(
    host: &NativeCallbackHost,
    org_id: &str,
    now_ms: u64,
    refusals: &Value,
) {
    seed_admin_requester(host, org_id);
    let mut storage = HostStoragePort::new(host);
    save_organization_key_look(
        &mut storage,
        org_id,
        TEST_USER_ID,
        &OrganizationKeyLook {
            looked_at_ms: i64::try_from(now_ms).unwrap(),
            feed_cursor: "cur-1".to_owned(),
            reasons_json: "[]".to_owned(),
            refusals_json: refusals.to_string(),
            refused_times: 1,
        },
    )
    .unwrap();
}

pub(super) fn deliver_memberships(
    install: &mut Install,
    req_id: u64,
    org_ids: &[(&str, bool)],
) -> Value {
    let memberships: Vec<Value> = org_ids
        .iter()
        .map(|(org_id, paused)| {
            json!({
                "organizationId": org_id,
                "isPersonalOrganizationOwner": false,
                "syncPaused": paused,
                "leaveRequestedAt": null,
            })
        })
        .collect();
    deliver_json(
        &install.host,
        &mut install.state,
        req_id,
        200,
        &json!({ "memberships": memberships, "revision": "rev-1" }),
    )
}

pub(super) fn drain_root_crawl(install: &mut Install, mut status: Value) -> Value {
    for _ in 0..8 {
        let Some(req) = pending(&status) else {
            return status;
        };
        if req.url.contains("/containers/parent-lanes/query") {
            status = deliver_json(
                &install.host,
                &mut install.state,
                req.id,
                200,
                &json!({ "results": [{ "laneId": "root", "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": Value::Null } }] }),
            );
        } else {
            return status;
        }
    }
    status
}

pub(super) fn install_enrolled_credentials(install: &mut Install) -> Value {
    call_ok(
        &install.host,
        &mut install.state,
        "syncInstallCredentials",
        &json!({
            "author": {
                "useEnrolledDeviceSigner": true,
                "organizationId": TEAM_ORG,
                "signerUserId": TEST_USER_ID,
            },
            "runtimePeerSeed": "seed",
        }),
    )
}

pub(crate) fn seed_directory_user(
    host: &NativeCallbackHost,
    org_id: &str,
    user_id: &str,
    sort_order: i64,
    signing_fp: &str,
    encapsulation_fp: &str,
) {
    let mut storage = HostStoragePort::new(host);
    storage
        .exec(&SqlQuery {
            sql: r#"INSERT INTO "organization_read_model_directory_users"
                    (organization_id, user_id, sort_order, signing_key_fingerprint,
                     encapsulation_key_fingerprint, is_personal_organization_owner,
                     created_at, status, profile_document_id, joined_at, updated_at,
                     disabled_at, disabled_by_user_id, leave_request, two_factor_required,
                     user_key_epoch)
                    VALUES (?1, ?2, ?3, ?4, ?5, 0, '2026-01-01T00:00:00Z',
                            'active', NULL, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z',
                            NULL, NULL, NULL, 0, 1)"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(org_id.to_owned()),
                SqlValue::Text(user_id.to_owned()),
                SqlValue::Integer(sort_order),
                SqlValue::Text(signing_fp.to_owned()),
                SqlValue::Text(encapsulation_fp.to_owned()),
            ],
        })
        .unwrap();
}

pub(super) fn seed_due_org(host: &NativeCallbackHost, org_id: &str) {
    seed_admin_requester(host, org_id);
    seed_directory_user(host, org_id, CAROL, 0, "fp-sign", "fp-enc");
}

pub(super) fn connect_with_orgs(install: &mut Install, orgs: &[(&str, bool)]) {
    let acked = acknowledge_ws_proto(&install.host, &mut install.state);
    let mem_req = find_send_http_effect(&acked).expect("memberships refresh on ack");
    assert!(mem_req.url.contains("/organization-memberships"));
    let after_mem = deliver_memberships(install, mem_req.request_id, orgs);
    let _ = drain_root_crawl(install, after_mem);
    let _ = install_enrolled_credentials(install);
}

pub(super) fn reopen_fresh_sync(install: &mut Install) {
    let device_id = install.row().device_id;
    install.state = WasmEngineState::new();
    start_sync(
        &install.host,
        &mut install.state,
        TEST_USER_ID,
        &device_id,
        true,
    );
    install
        .state
        .sync
        .as_mut()
        .unwrap()
        .shared_org_rotation
        .set_timing(fast_timing());
}

#[test]
fn idle_look_surfaces_cached_refusals_on_system_monitor_and_clears_on_pause_or_logout() {
    let keys = RootKeys::new();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let mut laptop = Install::enroll(&mut server, &keys);
    reopen_fresh_sync(&mut laptop);

    // Seed stored refusals (including a folder refusal with no groupId that must be filtered out).
    let now = laptop.host.now_ms();
    seed_cached_refusals(
        &laptop.host,
        TEAM_ORG,
        now,
        &json!([
            { "groupId": "grp-design", "userId": CAROL, "reason": "nobody vouches" },
            { "containerId": "folder-1", "userId": null, "reason": "folder refused" }
        ]),
    );
    seed_cached_refusals(
        &laptop.host,
        CLUB_ORG,
        now,
        &json!([
            { "groupId": "grp-club", "userId": null, "reason": "missing pin" }
        ]),
    );

    connect_with_orgs(&mut laptop, &[(TEAM_ORG, false), (CLUB_ORG, false)]);

    // Before after_connect_ms elapses, refusals are still empty.
    assert_eq!(
        read_system_monitor_refusals(&laptop.host, &mut laptop.state),
        Vec::new()
    );

    // Advancing after_connect_ms runs synchronous idle looks (zero HTTP) for both orgs in one pump.
    laptop.host.advance_ms(50);
    let step1 = call_ok(&laptop.host, &mut laptop.state, "syncStep", &json!({}));
    assert!(
        pending(&step1).is_none(),
        "idle look must send zero HTTP: {step1}"
    );
    assert!(
        step1["effects"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["type"] == "invalidateSlices" && e.to_string().contains("system-monitor")),
        "expected system-monitor invalidation when refusals surfaced: {step1}"
    );

    assert_eq!(
        read_system_monitor_refusals(&laptop.host, &mut laptop.state),
        vec![
            (
                CLUB_ORG.to_owned(),
                "grp-club".to_owned(),
                None,
                "missing pin".to_owned(),
            ),
            (
                TEAM_ORG.to_owned(),
                "grp-design".to_owned(),
                Some(CAROL.to_owned()),
                "nobody vouches".to_owned(),
            ),
        ]
    );

    // Pausing TEAM_ORG clears only TEAM_ORG's refusals.
    pause_org(&laptop.host, &mut laptop.state, TEAM_ORG, true);
    assert_eq!(
        read_system_monitor_refusals(&laptop.host, &mut laptop.state),
        vec![(
            CLUB_ORG.to_owned(),
            "grp-club".to_owned(),
            None,
            "missing pin".to_owned(),
        )]
    );

    // Logging out clears all remaining refusals.
    let _ = sync_logout_with_revoke_proto(&laptop.host, &mut laptop.state, Some(false));
    assert_eq!(
        read_system_monitor_refusals(&laptop.host, &mut laptop.state),
        Vec::new()
    );
}

#[test]
fn due_shared_look_starts_http_and_retries_after_failure() {
    let keys = RootKeys::new();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let mut laptop = Install::enroll(&mut server, &keys);
    reopen_fresh_sync(&mut laptop);

    // Make TEAM_ORG due (no previous look + active other member via directory row).
    seed_due_org(&laptop.host, TEAM_ORG);
    connect_with_orgs(&mut laptop, &[(TEAM_ORG, false)]);

    // After after_connect_ms, the shared look starts reading device states over HTTP.
    laptop.host.advance_ms(50);
    let started = call_ok(&laptop.host, &mut laptop.state, "syncStep", &json!({}));
    let first_req = pending(&started).expect("expected shared look HTTP request");
    assert!(
        first_req.url.contains("/auth/device-states/"),
        "unexpected URL: {}",
        first_req.url
    );

    // A 503 failure surfaces a lane failure and schedules exponential backoff (250ms).
    let failed = deliver_json(
        &laptop.host,
        &mut laptop.state,
        first_req.id,
        503,
        &json!({ "error": "unavailable" }),
    );
    assert!(
        pending(&failed).is_none(),
        "must wait min_interval_ms before retry: {failed}"
    );
    assert!(
        failed["lastLaneErrors"]["shared_key_rotation:org-team"]
            .as_str()
            .is_some_and(|msg| !msg.is_empty()),
        "expected lane error for failed shared look: {failed}"
    );

    laptop.host.advance_ms(249);
    let too_soon = call_ok(&laptop.host, &mut laptop.state, "syncStep", &json!({}));
    assert!(pending(&too_soon).is_none(), "{too_soon}");

    laptop.host.advance_ms(1);
    let retried = call_ok(&laptop.host, &mut laptop.state, "syncStep", &json!({}));
    let retry_req = pending(&retried).expect("expected retry HTTP request after 250ms");
    assert!(
        retry_req.url.contains("/auth/device-states/"),
        "unexpected retry URL: {}",
        retry_req.url
    );
}
