#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::panic
)]

use std::collections::BTreeMap;
use std::net::TcpListener;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_proto::Message as _;
use tearleads_proto::engine::v1 as pb;

#[path = "mock_server.rs"]
pub(super) mod mock_server;

use mock_server::{MockServerMode, spawn_mock_api_server};

use crate::engine_tests::{call_proto, open_seeded_memory_handle, take_bytes};
use crate::{
    tearleads_native_engine_cancel_background_sync, tearleads_native_engine_close,
    tearleads_native_engine_enable_native_sync, tearleads_native_engine_poll_events,
    tearleads_native_engine_run_background_sync,
};

pub(super) fn open_seeded_handle() -> u64 {
    open_seeded_memory_handle(&[0x42_u8; 32])
}

pub(super) fn spawn_stalling_tcp_server() -> (String, Arc<AtomicBool>) {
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
    (format!("http://{addr}"), stop)
}

pub(super) fn sync_init(
    handle: u64,
    origin: &str,
    user_id: &str,
    device_id: &str,
) -> pb::SyncStatus {
    let resp: pb::SyncInitResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineSyncService/SyncInit",
        &pb::SyncInitRequest {
            api_origin: origin.to_owned(),
            app_kind: Some("documents".to_owned()),
            user_id: user_id.to_owned(),
            device_id: device_id.to_owned(),
            transparency_trust_manifest_json: None,
            loro_lifetime: None,
        },
    );
    resp.status.unwrap()
}

pub(super) fn sync_set_session(handle: u64, user_id: &str, token: &str) -> pb::SyncStatus {
    let resp: pb::SyncSetSessionResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineSyncService/SyncSetSession",
        &pb::SyncSetSessionRequest {
            user_id: user_id.to_owned(),
            token: token.to_owned(),
            issued_at_ms: 1_775_044_800_000,
            login_ws_ticket: None,
        },
    );
    resp.status.unwrap()
}

pub(super) fn sync_step(handle: u64) -> pb::SyncStatus {
    let resp: pb::SyncStepResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineSyncService/SyncStep",
        &pb::SyncStepRequest {},
    );
    resp.status.unwrap()
}

pub(super) fn poll_until(
    handle: u64,
    timeout: Duration,
    mut on_event: impl FnMut(&Value) -> bool,
) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        let batch = poll_events(handle, 250);
        for ev in batch["events"].as_array().unwrap() {
            if on_event(ev) {
                return true;
            }
        }
    }
    false
}

pub(super) fn cold_start_request(
    origin: &str,
    user_id: &str,
    device_id: &str,
    token: &str,
    budget_ms: u64,
    crawl_and_ack: bool,
) -> String {
    json!({
        "mode": "cold_start",
        "apiOrigin": origin,
        "appKind": "documents",
        "userId": user_id,
        "deviceId": device_id,
        "authToken": token,
        "issuedAtMs": 1_775_044_800_000_u64,
        "budgetMs": budget_ms,
        "initialCrawl": crawl_and_ack,
        "waitForRealtimeAck": crawl_and_ack
    })
    .to_string()
}

fn test_epochs() -> &'static Mutex<BTreeMap<u64, u64>> {
    static MAP: OnceLock<Mutex<BTreeMap<u64, u64>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(BTreeMap::new()))
}

#[allow(unsafe_code)]
pub(super) fn enable_native_sync_epoch(handle: u64, cfg_json: &str) -> (i32, u64) {
    let (mut out_ptr, mut out_len) = (0_u64, 0_u64);
    let rc = unsafe {
        tearleads_native_engine_enable_native_sync(
            handle,
            cfg_json.as_ptr(),
            u64::try_from(cfg_json.len()).unwrap(),
            &raw mut out_ptr,
            &raw mut out_len,
        )
    };
    let bytes = take_bytes(out_ptr, out_len);
    let epoch = if rc == 0 {
        serde_json::from_slice::<Value>(&bytes).unwrap()["epoch"]
            .as_u64()
            .unwrap()
    } else {
        0
    };
    if rc == 0 && epoch > 0 {
        test_epochs().lock().unwrap().insert(handle, epoch);
    }
    (rc, epoch)
}

pub(super) fn enable_native_sync(handle: u64, cfg_json: &str) -> i32 {
    enable_native_sync_epoch(handle, cfg_json).0
}

#[allow(unsafe_code)]
pub(super) fn poll_events_for_epoch(handle: u64, epoch: u64, timeout_ms: u32) -> Value {
    let (mut out_ptr, mut out_len) = (0_u64, 0_u64);
    let rc = unsafe {
        tearleads_native_engine_poll_events(
            handle,
            epoch,
            timeout_ms,
            &raw mut out_ptr,
            &raw mut out_len,
        )
    };
    assert_eq!(rc, 0);
    serde_json::from_slice(&take_bytes(out_ptr, out_len)).unwrap()
}

pub(super) fn poll_events(handle: u64, timeout_ms: u32) -> Value {
    let epoch = test_epochs()
        .lock()
        .unwrap()
        .get(&handle)
        .copied()
        .unwrap_or(1);
    poll_events_for_epoch(handle, epoch, timeout_ms)
}

#[allow(unsafe_code)]
pub(super) fn run_bg_sync(handle: u64, req_json: &str) -> (i32, Value) {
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

    assert_eq!(
        sync_init(handle, &origin, "u-native-1", "d-native-1")
            .effects
            .len(),
        0
    );
    assert_eq!(
        sync_set_session(handle, "u-native-1", "tok-native-1234567890")
            .effects
            .len(),
        0
    );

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
    assert_eq!(sync_step(handle).effects.len(), 0);

    let mut saw_ack = false;
    let mut saw_http_metric = false;
    let mut saw_payment_required = false;
    let matched = poll_until(handle, Duration::from_secs(5), |ev| {
        match ev["type"].as_str() {
            Some("httpMetric") => saw_http_metric = true,
            Some("paymentRequired") if ev["organizationId"] == "org-pay-live" => {
                saw_payment_required = true;
            }
            Some("syncStatus") => {
                let raw =
                    decode_canonical_base64(ev["statusProtoBase64"].as_str().unwrap()).unwrap();
                let st = pb::SyncStatus::decode(raw.as_slice()).unwrap();
                assert_eq!(st.effects.len(), 0);
                if st.realtime_state == i32::from(pb::RealtimeState::Acknowledged) && st.tree_ready
                {
                    saw_ack = true;
                }
            }
            _ => {}
        }
        saw_ack && saw_http_metric && saw_payment_required
    });
    assert!(
        matched,
        "ack={saw_ack} metric={saw_http_metric} pay={saw_payment_required}"
    );

    // Cold-start background sync must be rejected while foreground driver owns the handle;
    // drain mode is permitted.
    let (rc_conflict, _) = run_bg_sync(
        handle,
        &cold_start_request(
            "http://127.0.0.1:9",
            "u",
            "d",
            "tok-0123456789abcdef",
            3000,
            false,
        ),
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

fn run_cold_start_case(
    mode: MockServerMode,
    tag: &str,
    budget_ms: u64,
    initial_crawl: bool,
    wait_for_ack: bool,
) -> (u64, Arc<AtomicBool>, Value) {
    let (origin, stop) = spawn_mock_api_server(mode);
    let handle = open_seeded_handle();
    let req = json!({
        "mode": "cold_start",
        "apiOrigin": origin,
        "appKind": "documents",
        "userId": format!("u-{tag}"),
        "deviceId": format!("d-{tag}"),
        "authToken": format!("tok-{tag}-0123456789abcdef"),
        "issuedAtMs": 1_775_044_800_000_u64,
        "budgetMs": budget_ms,
        "initialCrawl": initial_crawl,
        "waitForRealtimeAck": wait_for_ack
    })
    .to_string();
    let (rc, res) = run_bg_sync(handle, &req);
    assert_eq!(rc, 0, "cold_start failed: {res}");
    (handle, stop, res)
}

#[test]
#[allow(unsafe_code)]
fn cold_start_background_sync_settles_and_clears_session_on_exit() {
    let (handle, stop, res) =
        run_cold_start_case(MockServerMode::HealthyRealtime, "bg1", 8000, true, true);
    assert_eq!(res["ok"], Value::Bool(true));
    assert_eq!(res["outcome"], "settled");
    assert!(res["httpRequestsCompleted"].as_u64().unwrap() >= 1);

    assert!(super::lifecycle_tests::call_raw_rpc_err(
        handle,
        "tearleads.engine.v1.EngineSyncService/GetSyncStatus",
        &pb::GetSyncStatusRequest {},
    ));

    assert_eq!(unsafe { tearleads_native_engine_close(handle) }, 0);
    stop.store(true, Ordering::Release);
}

#[test]
#[allow(unsafe_code)]
fn cold_start_background_sync_reports_sign_in_required_on_unrenewable_401() {
    let (handle, stop, res) = run_cold_start_case(
        MockServerMode::SessionRefreshRequired,
        "401",
        8000,
        false,
        false,
    );
    assert_eq!(res["outcome"], "sign_in_required");
    assert_eq!(unsafe { tearleads_native_engine_close(handle) }, 0);
    stop.store(true, Ordering::Release);
}

#[test]
#[allow(unsafe_code)]
fn cancel_background_sync_aborts_stalled_run_promptly() {
    let (origin, stop) = spawn_stalling_tcp_server();
    let handle = open_seeded_handle();
    let req = cold_start_request(
        &origin,
        "u-cancel",
        "d-cancel",
        "tok-cancel-0123456789abcdef",
        20_000,
        false,
    );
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

#[test]
#[allow(unsafe_code)]
fn cold_start_background_sync_reports_offline_or_error_on_5xx_outage() {
    let (handle, stop, res) =
        run_cold_start_case(MockServerMode::ServerError503, "503", 4000, true, false);
    assert_eq!(res["outcome"], "offline_or_error");
    assert_eq!(res["httpRequestsCompleted"], 0);
    assert_eq!(unsafe { tearleads_native_engine_close(handle) }, 0);
    stop.store(true, Ordering::Release);
}

#[test]
#[allow(unsafe_code)]
fn live_reconfigure_while_polling_wakes_poller_with_closed_true() {
    let handle = open_seeded_handle();
    assert_eq!(enable_native_sync(handle, r#"{"enabled":true}"#), 0);
    let poller = thread::spawn(move || poll_events(handle, 5_000));
    thread::sleep(Duration::from_millis(40));
    // Re-enable live without an explicit disable step; poller must still see closed=true.
    assert_eq!(
        enable_native_sync(handle, r#"{"enabled":true,"httpTimeoutMs":2000}"#),
        0
    );
    let batch = poller.join().unwrap();
    assert_eq!(batch["closed"], Value::Bool(true));
    assert_eq!(unsafe { tearleads_native_engine_close(handle) }, 0);
}

pub(super) fn open_enabled_session(
    mode: MockServerMode,
    tag: &str,
) -> (u64, String, Arc<AtomicBool>) {
    let (origin, stop) = spawn_mock_api_server(mode);
    let handle = open_seeded_handle();
    let cfg = json!({ "enabled": true, "apiOrigin": origin }).to_string();
    assert_eq!(enable_native_sync(handle, &cfg), 0);
    let _ = sync_init(handle, &origin, &format!("u-{tag}"), &format!("d-{tag}"));
    let _ = sync_set_session(
        handle,
        &format!("u-{tag}"),
        &format!("tok-{tag}-0123456789"),
    );
    (handle, origin, stop)
}

#[test]
#[allow(unsafe_code)]
fn sync_logout_with_revoke_session_executes_logout_http() {
    let (handle, _, stop) = open_enabled_session(MockServerMode::HealthyRealtime, "revoke");
    let _: pb::SyncLogoutResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineSyncService/SyncLogout",
        &pb::SyncLogoutRequest {
            revoke_session: Some(true),
        },
    );
    // Duplicate SyncLogout while revocation HTTP is in flight must not cancel it.
    let _: pb::SyncLogoutResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineSyncService/SyncLogout",
        &pb::SyncLogoutRequest {
            revoke_session: Some(true),
        },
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
        "expected POST /auth/logout to succeed after SyncLogout(revoke_session=true)"
    );
    let (rc_drain, drain_res) = run_bg_sync(handle, r#"{"mode":"drain","budgetMs":2000}"#);
    assert_eq!(rc_drain, 0);
    assert_eq!(drain_res["outcome"], "settled");
    assert_eq!(unsafe { tearleads_native_engine_close(handle) }, 0);
    stop.store(true, Ordering::Release);
}

#[test]
#[allow(unsafe_code)]
fn cold_start_background_sync_rejects_invalid_transparency_manifest_at_bootstrap() {
    let (origin, stop) = spawn_mock_api_server(MockServerMode::HealthyRealtime);
    let handle = open_seeded_handle();
    let req = json!({
        "mode": "cold_start",
        "apiOrigin": origin,
        "appKind": "documents",
        "userId": "u-bad-manifest",
        "deviceId": "d-bad-manifest",
        "authToken": "tok-bad-manifest-0123456789",
        "issuedAtMs": 1_775_044_800_000_u64,
        "budgetMs": 4_000,
        "initialCrawl": true,
        "waitForRealtimeAck": false,
        "transparencyTrustManifestJson": r#"{"version":999}"#
    })
    .to_string();
    let (rc, res) = run_bg_sync(handle, &req);
    assert_ne!(
        rc, 0,
        "cold_start must reject invalid transparencyTrustManifestJson at SyncInit, got rc=0 res={res}"
    );
    assert!(
        res.to_string().contains("transparencyTrustManifestJson"),
        "expected SyncInit manifest error mentioning transparencyTrustManifestJson, got {res}"
    );
    assert_eq!(unsafe { tearleads_native_engine_close(handle) }, 0);
    stop.store(true, Ordering::Release);
}
