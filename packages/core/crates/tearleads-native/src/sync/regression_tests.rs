#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::sync::atomic::Ordering;
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, StoragePort as _};
use tearleads_proto::engine::v1 as pb;

use super::lifecycle_tests::{call_raw_rpc_err, close_and_stop, start_sync_session};
use super::tests::mock_server::{MockServerMode, spawn_mock_api_server_with_logout_counter};
use super::tests::{
    cold_start_request, enable_native_sync, open_seeded_handle, poll_events, poll_until,
    run_bg_sync, spawn_stalling_tcp_server, sync_init, sync_set_session,
};
use crate::engine_entry::lookup_engine;
use crate::engine_tests::call_proto;

#[test]
fn reconfigure_or_disable_rejected_while_http_request_in_flight() {
    let (origin, stop) = spawn_stalling_tcp_server();
    let handle = open_seeded_handle();
    let cfg = json!({ "enabled": true, "apiOrigin": origin, "httpTimeoutMs": 5000 }).to_string();
    assert_eq!(enable_native_sync(handle, &cfg), 0);
    start_sync_session(
        handle,
        &origin,
        "u-reconf-busy",
        "d-reconf-busy",
        "tok-reconf-busy-0123456789",
    );
    assert!(poll_until(handle, Duration::from_secs(3), |ev| {
        ev["type"] == "httpMetric" && ev["event"]["phase"] == "start"
    }));

    assert_ne!(enable_native_sync(handle, r#"{"enabled":false}"#), 0);
    assert_ne!(
        enable_native_sync(handle, r#"{"enabled":true,"httpTimeoutMs":2500}"#),
        0
    );
    assert_eq!(poll_events(handle, 10)["closed"], Value::Bool(false));

    let _: pb::ClearSessionResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineSystemService/ClearSession",
        &pb::ClearSessionRequest {},
    );
    assert_eq!(enable_native_sync(handle, r#"{"enabled":false}"#), 0);
    assert_eq!(poll_events(handle, 10)["closed"], Value::Bool(true));
    close_and_stop(handle, &stop);
}

#[test]
fn sync_logout_followed_immediately_by_clear_session_still_revokes_server_session() {
    let (origin, stop, logout_hits) =
        spawn_mock_api_server_with_logout_counter(MockServerMode::HealthyRealtime);
    let handle = open_seeded_handle();
    let cfg = json!({ "enabled": true, "apiOrigin": origin }).to_string();
    assert_eq!(enable_native_sync(handle, &cfg), 0);
    let _ = sync_init(handle, &origin, "u-logout-clear", "d-logout-clear");
    let _ = sync_set_session(handle, "u-logout-clear", "tok-logout-clear-0123456789");

    let _: pb::SyncLogoutResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineSyncService/SyncLogout",
        &pb::SyncLogoutRequest {
            revoke_session: Some(true),
        },
    );
    let _: pb::ClearSessionResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineSystemService/ClearSession",
        &pb::ClearSessionRequest {},
    );

    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline && logout_hits.load(Ordering::Acquire) == 0 {
        thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(
        logout_hits.load(Ordering::Acquire),
        1,
        "expected POST /auth/logout to reach server despite immediate ClearSession"
    );
    close_and_stop(handle, &stop);
}

#[test]
fn cold_start_preserves_kept_folder_names_on_exit() {
    let (origin, stop, _) =
        spawn_mock_api_server_with_logout_counter(MockServerMode::HealthyRealtime);
    let handle = open_seeded_handle();
    let entry = lookup_engine(handle).unwrap();
    {
        let guard = entry.instance.lock().unwrap();
        guard.as_ref().unwrap().host.with_db_for_test(|db| {
            db.exec(&SqlQuery {
                sql: "INSERT INTO folders_left_out (container_id, organization_id, name, state, recorded_at) VALUES ('c-kept', 'org-1', 'Taxes', 'name_kept', '2026-04-01T00:00:00.000Z')".to_owned(),
                bindings: Vec::new(),
            })
            .unwrap();
        });
    }
    let req = cold_start_request(
        &origin,
        "u-kept",
        "d-kept",
        "tok-kept-0123456789abcdef",
        8000,
        true,
    );
    let (rc, res) = run_bg_sync(handle, &req);
    assert_eq!(rc, 0, "cold_start failed: {res}");
    assert_eq!(res["outcome"], "settled");
    assert!(call_raw_rpc_err(
        handle,
        "tearleads.engine.v1.EngineSyncService/GetSyncStatus",
        &pb::GetSyncStatusRequest {},
    ));
    let kept_rows = {
        let guard = entry.instance.lock().unwrap();
        guard.as_ref().unwrap().host.with_db_for_test(|db| {
            db.exec(&SqlQuery {
                sql: "SELECT container_id FROM folders_left_out WHERE state = 'name_kept'"
                    .to_owned(),
                bindings: Vec::new(),
            })
            .unwrap()
            .rows
            .len()
        })
    };
    assert_eq!(
        kept_rows, 1,
        "cold_start cleanup must preserve name_kept rows for signed-in users"
    );
    close_and_stop(handle, &stop);
}

#[test]
fn repeated_sync_set_online_false_preserves_offline_started_workflow() {
    let (origin, stop, logout_hits) =
        spawn_mock_api_server_with_logout_counter(MockServerMode::HealthyRealtime);
    let handle = open_seeded_handle();
    let cfg = json!({ "enabled": true, "apiOrigin": origin }).to_string();
    assert_eq!(enable_native_sync(handle, &cfg), 0);
    let _ = sync_init(handle, &origin, "u-off-wf", "d-off-wf");
    let _ = sync_set_session(handle, "u-off-wf", "tok-off-wf-0123456789");
    let _: pb::SyncSetOnlineResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineSyncService/SyncSetOnline",
        &pb::SyncSetOnlineRequest { online: false },
    );
    let mut req = pb::RemoteAuthWorkflowRequest::default();
    req.operation = i32::from(pb::RemoteAuthWorkflowOperation::Logout);
    let _: pb::RemoteAuthWorkflowResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteAuthWorkflow",
        &req,
    );
    let _: pb::SyncSetOnlineResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineSyncService/SyncSetOnline",
        &pb::SyncSetOnlineRequest { online: false },
    );
    assert!(
        poll_until(handle, Duration::from_secs(4), |ev| {
            ev["type"] == "httpMetric"
                && ev["event"]["phase"] == "finish"
                && ev["event"]["outcome"] == "succeeded"
                && ev["event"]["url"]
                    .as_str()
                    .is_some_and(|u| u.ends_with("/auth/logout"))
        }),
        "offline-started workflow must complete despite duplicate SyncSetOnline(false)"
    );
    assert_eq!(logout_hits.load(Ordering::Acquire), 1);
    close_and_stop(handle, &stop);
}

#[test]
fn cold_start_rejected_when_host_driven_sync_session_is_active() {
    let (origin, stop, _) =
        spawn_mock_api_server_with_logout_counter(MockServerMode::HealthyRealtime);
    let handle = open_seeded_handle();
    let _ = sync_init(handle, &origin, "u-host-live", "d-host-live");
    let _ = sync_set_session(handle, "u-host-live", "tok-host-live-0123456789");
    let req = cold_start_request(
        &origin,
        "u-bg-clash",
        "d-bg-clash",
        "tok-bg-clash-0123456789",
        4000,
        false,
    );
    let (rc, _) = run_bg_sync(handle, &req);
    assert_ne!(
        rc, 0,
        "cold_start must not clobber host-driven sync session"
    );
    let after: pb::GetSyncStatusResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineSyncService/GetSyncStatus",
        &pb::GetSyncStatusRequest {},
    );
    let st = after.status.unwrap();
    assert_eq!(st.lifecycle, i32::from(pb::SyncLifecycle::Active));
    assert!(st.authenticated);
    close_and_stop(handle, &stop);
}
