#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::panic
)]

use std::net::TcpListener;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::Value;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_proto::Message as _;
use tearleads_proto::engine::v1 as pb;

#[path = "mock_server.rs"]
mod mock_server;

use mock_server::{MockServerMode, spawn_mock_api_server};

use crate::engine_tests::{call_proto, open_seeded_memory_handle, take_bytes};
use crate::{
    tearleads_native_engine_cancel_background_sync, tearleads_native_engine_close,
    tearleads_native_engine_enable_native_sync, tearleads_native_engine_poll_events,
    tearleads_native_engine_run_background_sync,
};

fn open_seeded_handle() -> u64 {
    open_seeded_memory_handle(&[0x42_u8; 32])
}

#[allow(unsafe_code)]
fn enable_native_sync(handle: u64, cfg_json: &str) -> i32 {
    let mut err_ptr = 0_u64;
    let mut err_len = 0_u64;
    let rc = unsafe {
        tearleads_native_engine_enable_native_sync(
            handle,
            cfg_json.as_ptr(),
            u64::try_from(cfg_json.len()).unwrap(),
            &raw mut err_ptr,
            &raw mut err_len,
        )
    };
    let _ = take_bytes(err_ptr, err_len);
    rc
}

#[allow(unsafe_code)]
fn poll_events(handle: u64, timeout_ms: u32) -> Value {
    let mut out_ptr = 0_u64;
    let mut out_len = 0_u64;
    let rc = unsafe {
        tearleads_native_engine_poll_events(handle, timeout_ms, &raw mut out_ptr, &raw mut out_len)
    };
    assert_eq!(rc, 0);
    serde_json::from_slice(&take_bytes(out_ptr, out_len)).unwrap()
}

#[allow(unsafe_code)]
fn run_bg_sync(handle: u64, req_json: &str) -> (i32, Value) {
    let mut out_ptr = 0_u64;
    let mut out_len = 0_u64;
    let rc = unsafe {
        tearleads_native_engine_run_background_sync(
            handle,
            req_json.as_ptr(),
            u64::try_from(req_json.len()).unwrap(),
            &raw mut out_ptr,
            &raw mut out_len,
        )
    };
    let val = serde_json::from_slice(&take_bytes(out_ptr, out_len)).unwrap();
    (rc, val)
}

#[test]
#[allow(unsafe_code)]
fn foreground_native_sync_drives_http_ws_and_wakes_poller_on_close() {
    let (origin, stop) = spawn_mock_api_server(MockServerMode::PaymentRequiredOnMemberships);
    let handle = open_seeded_handle();
    assert_eq!(enable_native_sync(handle, r#"{"enabled":true}"#), 0);

    let init: pb::SyncInitResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineSyncService/SyncInit",
        &pb::SyncInitRequest {
            api_origin: origin,
            app_kind: Some("documents".to_owned()),
            user_id: "u-native-1".to_owned(),
            device_id: "d-native-1".to_owned(),
        },
    );
    assert_eq!(init.status.unwrap().effects.len(), 0);

    let sess: pb::SyncSetSessionResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineSyncService/SyncSetSession",
        &pb::SyncSetSessionRequest {
            user_id: "u-native-1".to_owned(),
            token: "tok-native-1234567890".to_owned(),
            issued_at_ms: 1_775_044_800_000,
            login_ws_ticket: None,
        },
    );
    assert_eq!(sess.status.unwrap().effects.len(), 0);

    let crawl_resp: pb::SyncRequestCrawlResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineSyncService/SyncRequestCrawl",
        &pb::SyncRequestCrawlRequest {
            parent_id: None,
            container_id: None,
            reset_backoff: true,
            retry_item_id: None,
        },
    );
    assert_eq!(crawl_resp.status.unwrap().effects.len(), 0);

    let step_resp: pb::SyncStepResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineSyncService/SyncStep",
        &pb::SyncStepRequest {},
    );
    assert_eq!(step_resp.status.unwrap().effects.len(), 0);

    let mut saw_ack = false;
    let mut saw_http_metric = false;
    let mut saw_payment_required = false;
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline && !(saw_ack && saw_http_metric && saw_payment_required) {
        let batch = poll_events(handle, 500);
        for ev in batch["events"].as_array().unwrap() {
            match ev["type"].as_str() {
                Some("httpMetric") => saw_http_metric = true,
                Some("paymentRequired") if ev["organizationId"] == "org-pay-live" => {
                    saw_payment_required = true;
                }
                Some("syncStatus") => {
                    let b64 = ev["statusProtoBase64"].as_str().unwrap();
                    let raw = decode_canonical_base64(b64).unwrap();
                    let st = pb::SyncStatus::decode(raw.as_slice()).unwrap();
                    assert_eq!(st.effects.len(), 0);
                    if st.realtime_state == i32::from(pb::RealtimeState::Acknowledged)
                        && st.tree_ready
                    {
                        saw_ack = true;
                    }
                }
                _ => {}
            }
        }
    }
    assert!(saw_ack, "expected realtime Acknowledged + tree_ready push");
    assert!(saw_http_metric, "expected httpMetric push event");
    assert!(
        saw_payment_required,
        "expected paymentRequired push event for 402 organizationId"
    );

    // Cold-start background sync must be rejected while foreground driver owns the handle;
    // drain mode is permitted.
    let (rc_conflict, _) = run_bg_sync(
        handle,
        r#"{"mode":"cold_start","apiOrigin":"http://127.0.0.1:9","userId":"u","deviceId":"d","authToken":"tok-0123456789abcdef"}"#,
    );
    assert_ne!(rc_conflict, 0);

    let (rc_drain, drain_res) = run_bg_sync(handle, r#"{"mode":"drain","budgetMs":3000}"#);
    assert_eq!(rc_drain, 0);
    assert_eq!(drain_res["outcome"], "settled");

    // Closing the handle wakes a blocked poller promptly with closed=true.
    let _ = poll_events(handle, 0);
    let poller = thread::spawn(move || {
        loop {
            let batch = poll_events(handle, 10_000);
            if batch["closed"] == Value::Bool(true) {
                return batch;
            }
        }
    });
    thread::sleep(Duration::from_millis(40));
    let t0 = Instant::now();
    assert_eq!(unsafe { tearleads_native_engine_close(handle) }, 0);
    let final_batch = poller.join().unwrap();
    assert_eq!(final_batch["closed"], Value::Bool(true));
    assert!(t0.elapsed() < Duration::from_secs(2));
    stop.store(true, Ordering::Release);
}

#[test]
#[allow(unsafe_code)]
fn cold_start_background_sync_settles_and_clears_session_on_exit() {
    let (origin, stop) = spawn_mock_api_server(MockServerMode::HealthyRealtime);
    let handle = open_seeded_handle();
    let req = serde_json::json!({
        "mode": "cold_start",
        "apiOrigin": origin,
        "appKind": "documents",
        "userId": "u-bg-1",
        "deviceId": "d-bg-1",
        "authToken": "tok-bg-0123456789abcdef",
        "issuedAtMs": 1_775_044_800_000_u64,
        "budgetMs": 8000,
        "initialCrawl": true,
        "waitForRealtimeAck": true
    })
    .to_string();
    let (rc, res) = run_bg_sync(handle, &req);
    assert_eq!(rc, 0, "background sync failed: {res}");
    assert_eq!(res["ok"], Value::Bool(true));
    assert_eq!(res["outcome"], "settled");
    assert!(res["httpRequestsCompleted"].as_u64().unwrap() >= 1);

    let after: pb::GetSyncStatusResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineSyncService/GetSyncStatus",
        &pb::GetSyncStatusRequest {},
    );
    let st = after.status.unwrap();
    assert_eq!(st.lifecycle, i32::from(pb::SyncLifecycle::LoggedOut));
    assert!(!st.authenticated);

    assert_eq!(unsafe { tearleads_native_engine_close(handle) }, 0);
    stop.store(true, Ordering::Release);
}

#[test]
#[allow(unsafe_code)]
fn cold_start_background_sync_reports_sign_in_required_on_unrenewable_401() {
    let (origin, stop) = spawn_mock_api_server(MockServerMode::SessionRefreshRequired);
    let handle = open_seeded_handle();
    let req = serde_json::json!({
        "mode": "cold_start",
        "apiOrigin": origin,
        "userId": "u-401",
        "deviceId": "d-401",
        "authToken": "tok-expired-0123456789abcdef",
        "issuedAtMs": 1_775_044_800_000_u64,
        "budgetMs": 8000
    })
    .to_string();
    let (rc, res) = run_bg_sync(handle, &req);
    assert_eq!(rc, 0, "unexpected error: {res}");
    assert_eq!(res["outcome"], "sign_in_required");
    assert_eq!(unsafe { tearleads_native_engine_close(handle) }, 0);
    stop.store(true, Ordering::Release);
}

#[test]
#[allow(unsafe_code)]
fn cancel_background_sync_aborts_stalled_run_promptly() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let stop_flag = Arc::clone(&stop);
    thread::spawn(move || {
        let mut held = Vec::new();
        let _ = listener.set_nonblocking(true);
        while !stop_flag.load(Ordering::Acquire) {
            if let Ok((stream, _)) = listener.accept() {
                held.push(stream);
            }
            thread::sleep(Duration::from_millis(10));
        }
    });

    let handle = open_seeded_handle();
    let req = serde_json::json!({
        "mode": "cold_start",
        "apiOrigin": format!("http://{addr}"),
        "userId": "u-cancel",
        "deviceId": "d-cancel",
        "authToken": "tok-cancel-0123456789abcdef",
        "budgetMs": 20000
    })
    .to_string();
    let runner = thread::spawn(move || run_bg_sync(handle, &req));
    thread::sleep(Duration::from_millis(100));
    let t0 = Instant::now();
    assert_eq!(
        unsafe { tearleads_native_engine_cancel_background_sync(handle) },
        0
    );
    let (rc, res) = runner.join().unwrap();
    assert_eq!(rc, 0);
    assert_eq!(res["outcome"], "cancelled");
    assert!(t0.elapsed() < Duration::from_secs(1));

    assert_eq!(unsafe { tearleads_native_engine_close(handle) }, 0);
    stop.store(true, Ordering::Release);
}
