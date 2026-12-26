#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, StoragePort as _};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus, upsert_local_intent,
};
use tearleads_proto::engine::v1 as pb;

use super::lifecycle_tests::{
    call_raw_rpc_err, close_and_stop, cold_start_request_with_credentials, enroll_test_device,
    start_sync_session,
};
use super::tests::mock_server::{MockServerMode, spawn_mock_api_server_with_logout_counter};
use super::tests::{
    cold_start_request, enable_native_sync, enable_native_sync_epoch, open_enabled_session,
    open_seeded_handle, poll_events, poll_events_for_epoch, poll_until, run_bg_sync,
    spawn_stalling_tcp_server, sync_init, sync_set_session, sync_step,
};
use crate::engine_entry::lookup_engine;
use crate::engine_tests::call_proto;

fn open_counted_session(tag: &str) -> (u64, Arc<AtomicBool>, Arc<AtomicUsize>) {
    let (origin, stop, logout_hits) =
        spawn_mock_api_server_with_logout_counter(MockServerMode::HealthyRealtime);
    let handle = open_seeded_handle();
    let cfg = json!({ "enabled": true, "apiOrigin": origin }).to_string();
    assert_eq!(enable_native_sync(handle, &cfg), 0);
    let _ = sync_init(handle, &origin, &format!("u-{tag}"), &format!("d-{tag}"));
    let _ = sync_set_session(
        handle,
        &format!("u-{tag}"),
        &format!("tok-{tag}-0123456789"),
    );
    (handle, stop, logout_hits)
}

fn set_online(handle: u64, online: bool) {
    let _: pb::SyncSetOnlineResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineSyncService/SyncSetOnline",
        &pb::SyncSetOnlineRequest { online },
    );
}

fn assert_logout_hit(logout_hits: &AtomicUsize, timeout: Duration, msg: &str) {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline && logout_hits.load(Ordering::Acquire) == 0 {
        thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(logout_hits.load(Ordering::Acquire), 1, "{msg}");
}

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
    let (handle, stop, logout_hits) = open_counted_session("logout-clear");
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

    assert_logout_hit(
        &logout_hits,
        Duration::from_secs(3),
        "expected POST /auth/logout to reach server despite immediate ClearSession",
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
    let (handle, stop, logout_hits) = open_counted_session("off-wf");
    set_online(handle, false);
    let mut req = pb::RemoteAuthWorkflowRequest::default();
    req.operation = i32::from(pb::RemoteAuthWorkflowOperation::Logout);
    let _: pb::RemoteAuthWorkflowResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteAuthWorkflow",
        &req,
    );
    set_online(handle, false);
    assert_logout_hit(
        &logout_hits,
        Duration::from_secs(4),
        "offline-started workflow must complete despite duplicate SyncSetOnline(false)",
    );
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

#[test]
fn held_slot_taken_intent_allows_drain_to_settle() {
    let (handle, _, stop) = open_enabled_session(MockServerMode::HealthyRealtime, "slot-held");
    seed_container_create_intent(
        handle,
        "intent-held-slot",
        LocalIntentHold::Held {
            kind: "slot_taken".to_owned(),
            since: "2026-04-01T00:00:00.000Z".to_owned(),
        },
    );
    let entry = lookup_engine(handle).unwrap();
    assert!(
        !super::background::has_pending_local_intents(&entry, Duration::from_secs(5), false),
        "user-held slot_taken intent must not block background settle"
    );
    let (rc, res) = run_bg_sync(handle, r#"{"mode":"drain","budgetMs":3000}"#);
    assert_eq!(rc, 0);
    assert_eq!(res["outcome"], "settled");
    close_and_stop(handle, &stop);
}

#[test]
fn drain_while_offline_with_queued_document_sync_returns_offline_or_error() {
    let (handle, _, stop) = open_enabled_session(MockServerMode::HealthyRealtime, "drain-off");
    let _: pb::SyncRequestDocumentSyncResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineSyncService/SyncRequestDocumentSync",
        &pb::SyncRequestDocumentSyncRequest {
            local_id: "loc-offline-1".to_owned(),
            document_id: "doc-offline-1".to_owned(),
            if_needed: false,
        },
    );
    set_online(handle, false);
    let (rc, res) = run_bg_sync(handle, r#"{"mode":"drain","budgetMs":3000}"#);
    assert_eq!(rc, 0);
    assert_eq!(res["outcome"], "offline_or_error");
    close_and_stop(handle, &stop);
}

fn seed_container_create_intent(handle: u64, id: &str, hold: LocalIntentHold) {
    let entry = lookup_engine(handle).unwrap();
    let guard = entry.instance.lock().unwrap();
    let inst = guard.as_ref().unwrap();
    let rec = LocalIntentRecord {
        id: id.to_owned(),
        lane: LocalIntentLane::ContainerCreate,
        intent_type: "container.create".to_owned(),
        subject_id: format!("c-{id}"),
        local_id: None,
        target_container_id: "root-1".to_owned(),
        source_container_id: None,
        replace_linked_containers: false,
        remote_container_id: None,
        remote_metadata_document_id: None,
        remote_metadata_access_state_hash: None,
        sync_status: LocalIntentSyncStatus::Pending,
        hold,
        failure_code: None,
        last_error: None,
        last_attempted_at: None,
        created_at: "2026-04-01T00:00:00.000Z".to_owned(),
        updated_at: "2026-04-01T00:00:00.000Z".to_owned(),
    };
    inst.host.with_db_for_test(|db| {
        upsert_local_intent(db, &rec).unwrap();
    });
}

#[test]
fn pending_local_intent_prevents_drain_from_settling() {
    let (handle, _, stop) = open_enabled_session(MockServerMode::HealthyRealtime, "intent");
    seed_container_create_intent(handle, "intent-pending-1", LocalIntentHold::None);
    let entry = lookup_engine(handle).unwrap();
    assert!(super::background::has_pending_local_intents(
        &entry,
        Duration::from_secs(5),
        false,
    ));
    let (rc, res) = run_bg_sync(handle, r#"{"mode":"drain","budgetMs":600}"#);
    assert_eq!(rc, 0);
    assert_eq!(res["outcome"], "budget_exhausted");
    close_and_stop(handle, &stop);
}

#[test]
#[allow(unsafe_code)]
fn stale_epoch_poller_between_polls_sees_closed_without_stealing_new_epoch_events() {
    let handle = open_seeded_handle();
    let (rc1, epoch1) = enable_native_sync_epoch(handle, r#"{"enabled":true}"#);
    assert_eq!(rc1, 0);
    assert!(epoch1 >= 1);
    assert_eq!(
        poll_events_for_epoch(handle, epoch1, 0)["closed"],
        Value::Bool(false)
    );

    // Reconfigure live while NO poller is blocked in poll_events.
    let (rc2, epoch2) =
        enable_native_sync_epoch(handle, r#"{"enabled":true,"httpTimeoutMs":2000}"#);
    assert_eq!(rc2, 0);
    assert!(epoch2 > epoch1);

    // Trigger a SyncError event in epoch2 via a rejected non-loopback http:// SyncInit origin.
    let _ = sync_init(handle, "http://remote.example", "u-ep", "d-ep");

    // Stale epoch1 poller calling poll_events after reconfigure must see closed=true
    // immediately WITHOUT draining epoch2's event.
    let stale_batch = poll_events_for_epoch(handle, epoch1, 50);
    assert_eq!(stale_batch["closed"], Value::Bool(true));
    assert_eq!(stale_batch["events"].as_array().unwrap().len(), 0);

    // Epoch2 poller must still receive the SyncError event intact.
    let fresh_batch = poll_events_for_epoch(handle, epoch2, 500);
    assert_eq!(fresh_batch["closed"], Value::Bool(false));
    assert!(
        fresh_batch["events"]
            .as_array()
            .unwrap()
            .iter()
            .any(|ev| ev["type"] == "syncError"),
        "expected epoch2 syncError event to remain intact: {fresh_batch}"
    );
    assert_eq!(unsafe { crate::tearleads_native_engine_close(handle) }, 0);
}

#[test]
fn cold_start_waits_for_deferred_discovery_recovery_before_settling() {
    const DEVICE_UUID: &str = "00000000-0000-4000-8000-000000000002";
    let (origin, stop, _) =
        spawn_mock_api_server_with_logout_counter(MockServerMode::DelayedWsUpgrade {
            ws_delay_ms: 450,
        });
    let handle = open_seeded_handle();
    enroll_test_device(handle, &origin, "u-bg-ack", DEVICE_UUID);
    let req = cold_start_request_with_credentials(&origin, "u-bg-ack", DEVICE_UUID, false);
    let t0 = Instant::now();
    let (rc, res) = run_bg_sync(handle, &req);
    assert_eq!(rc, 0, "cold_start failed: {res}");
    assert_eq!(res["outcome"], "settled");
    assert!(
        t0.elapsed() >= Duration::from_millis(400),
        "cold_start must wait for deferred discovery recovery (WS ack) even with waitForRealtimeAck=false; elapsed={:?}",
        t0.elapsed()
    );
    close_and_stop(handle, &stop);
}

#[test]
#[allow(unsafe_code)]
fn close_racing_with_enable_native_sync_joins_cleanly() {
    for _ in 0..8 {
        let handle = open_seeded_handle();
        let enabler = thread::spawn(move || enable_native_sync(handle, r#"{"enabled":true}"#));
        let closer = thread::spawn(move || unsafe { crate::tearleads_native_engine_close(handle) });
        let _ = enabler.join().unwrap();
        assert_eq!(closer.join().unwrap(), 0);
        // Handle must remain closed and wake any subsequent poll immediately.
        assert_eq!(poll_events(handle, 100)["closed"], Value::Bool(true));
    }
}

#[test]
#[allow(unsafe_code)]
fn sync_set_online_false_drops_queued_pre_offline_effects() {
    let (handle, _, stop) = open_enabled_session(MockServerMode::HealthyRealtime, "offline-q");
    let _ = sync_step(handle);
    set_online(handle, false);
    thread::sleep(Duration::from_millis(120));
    let status: pb::GetSyncStatusResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineSyncService/GetSyncStatus",
        &pb::GetSyncStatusRequest {},
    );
    let st = status.status.unwrap();
    assert_eq!(
        st.realtime_state,
        i32::from(pb::RealtimeState::Disconnected)
    );
    assert!(!st.tree_ready);
    close_and_stop(handle, &stop);
}

#[test]
fn drain_wake_if_offline_wakes_suspended_handle_crawls_and_restores_offline() {
    let (handle, _, stop) = open_enabled_session(MockServerMode::HealthyRealtime, "wake-drain");
    let _ = sync_step(handle);
    set_online(handle, false);
    thread::sleep(Duration::from_millis(80));

    // Plain drain without wakeIfOffline reports offline_or_error on a suspended handle.
    let (rc_plain, plain) = run_bg_sync(handle, r#"{"mode":"drain","budgetMs":1500}"#);
    assert_eq!(rc_plain, 0);
    assert_eq!(plain["outcome"], "offline_or_error");

    // Periodic wakeup with wakeIfOffline + initialCrawl wakes the suspended handle,
    // completes sync HTTP work, settles, and restores online=false afterwards.
    let (rc_wake, wake) = run_bg_sync(
        handle,
        r#"{"mode":"drain","budgetMs":3000,"wakeIfOffline":true,"initialCrawl":true}"#,
    );
    assert_eq!(rc_wake, 0, "wake drain failed: {wake}");
    assert_eq!(wake["outcome"], "settled");
    assert!(wake["httpRequestsCompleted"].as_u64().unwrap_or(0) >= 1);

    // Handle must be back offline so plain drain sees offline_or_error again.
    let (rc_after, after) = run_bg_sync(handle, r#"{"mode":"drain","budgetMs":500}"#);
    assert_eq!(rc_after, 0);
    assert_eq!(after["outcome"], "offline_or_error");
    close_and_stop(handle, &stop);
}

#[test]
fn drain_wake_if_offline_preserves_concurrent_foreground_resume_online_state() {
    let (handle, _, stop) = open_enabled_session(
        MockServerMode::DelayedWsUpgrade { ws_delay_ms: 400 },
        "wake-fg",
    );
    let _ = sync_step(handle);
    set_online(handle, false);
    thread::sleep(Duration::from_millis(80));

    let bg_thread = thread::spawn(move || {
        run_bg_sync(
            handle,
            r#"{"mode":"drain","budgetMs":3000,"wakeIfOffline":true,"initialCrawl":true}"#,
        )
    });
    thread::sleep(Duration::from_millis(120));
    // Simulate foreground resume calling SyncSetOnline(true) while periodic drain is active.
    set_online(handle, true);
    let _ = bg_thread.join().unwrap();

    // Foreground's explicit SyncSetOnline(true) must NOT be clobbered back to offline.
    let (rc_after, after) = run_bg_sync(handle, r#"{"mode":"drain","budgetMs":1500}"#);
    assert_eq!(rc_after, 0);
    assert_eq!(after["outcome"], "settled", "unexpected outcome: {after}");
    close_and_stop(handle, &stop);
}
