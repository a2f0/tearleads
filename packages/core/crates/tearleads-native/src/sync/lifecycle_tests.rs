#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::panic
)]

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, save_user_device_enrollment,
};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_proto::Message as _;
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1::{RpcRequest, RpcResponse, rpc_response};

use super::tests::mock_server::{MockServerMode, spawn_mock_api_server};
use super::tests::{
    cold_start_request, enable_native_sync, open_enabled_session, open_seeded_handle, poll_events,
    poll_until, run_bg_sync, spawn_stalling_tcp_server, sync_init, sync_set_session, sync_step,
};
use crate::engine_entry::lookup_engine;
use crate::engine_tests::{call_proto, take_bytes};
use crate::{
    tearleads_native_engine_cancel_background_sync, tearleads_native_engine_close,
    tearleads_native_engine_proto_call,
};

fn enroll_test_device(handle: u64, trust_domain: &str, user_id: &str, device_id: &str) {
    let (dev_pub, dev_priv) = ml_dsa87_keygen(&[0x41_u8; 32]).unwrap();
    let (dev_kem_pub, dev_kem_priv) = ml_kem1024_keygen(&[0x42_u8; 64]).unwrap();
    let row = UserDeviceEnrollment {
        identity_trust_domain: trust_domain.to_owned(),
        user_id: user_id.to_owned(),
        status: DeviceEnrollmentStatus::Enrolled,
        device_id: device_id.to_owned(),
        signing_public_key: encode_canonical_base64(&dev_pub),
        signing_private_key: encode_canonical_base64(&dev_priv),
        encapsulation_public_key: encode_canonical_base64(&dev_kem_pub),
        encapsulation_secret_key: encode_canonical_base64(&dev_kem_priv),
        key_epoch_secrets: json!([encode_canonical_base64(&[0x77_u8; 32])]).to_string(),
        chain_version: 1,
        chain_state_hash: "c".repeat(64),
        updated_at: "2026-04-01T00:00:00.000Z".to_owned(),
    };
    let entry = lookup_engine(handle).unwrap();
    let guard = entry.instance.lock().unwrap();
    guard.as_ref().unwrap().host.with_db_for_test(|db| {
        save_user_device_enrollment(db, &row, true).unwrap();
    });
}

#[allow(unsafe_code)]
pub(super) fn call_raw_rpc_err<Req: tearleads_proto::Message>(
    handle: u64,
    method: &str,
    req: &Req,
) -> bool {
    let envelope = RpcRequest {
        method: method.to_owned(),
        payload: req.encode_to_vec(),
    }
    .encode_to_vec();
    let mut out_ptr = 0_u64;
    let mut out_len = 0_u64;
    let rc = unsafe {
        tearleads_native_engine_proto_call(
            handle,
            envelope.as_ptr(),
            u64::try_from(envelope.len()).unwrap(),
            &raw mut out_ptr,
            &raw mut out_len,
        )
    };
    assert_eq!(rc, 0);
    let bytes = take_bytes(out_ptr, out_len);
    let resp = RpcResponse::decode(bytes.as_slice()).unwrap();
    matches!(resp.result, Some(rpc_response::Result::Error(_)))
}

#[test]
#[allow(unsafe_code)]
fn enable_native_sync_disable_and_reenable_restarts_cleanly() {
    let (origin, stop) = spawn_mock_api_server(MockServerMode::HealthyRealtime);
    let handle = open_seeded_handle();
    assert_eq!(enable_native_sync(handle, r#"{"enabled":true}"#), 0);

    let poller = thread::spawn(move || poll_events(handle, 5_000));
    thread::sleep(Duration::from_millis(30));
    assert_eq!(enable_native_sync(handle, r#"{"enabled":false}"#), 0);
    let closed_batch = poller.join().unwrap();
    assert_eq!(closed_batch["closed"], Value::Bool(true));

    // Re-enable with explicit apiOrigin and verify healthy realtime sync still runs.
    let cfg = json!({ "enabled": true, "apiOrigin": origin }).to_string();
    assert_eq!(enable_native_sync(handle, &cfg), 0);
    let _ = sync_init(handle, &origin, "u-reenable", "d-reenable");
    // A failed SyncInit (empty userId) must not wipe the pinned http_port.
    assert!(call_raw_rpc_err(
        handle,
        "tearleads.engine.v1.EngineSyncService/SyncInit",
        &pb::SyncInitRequest {
            api_origin: "not-a-valid-origin".to_owned(),
            app_kind: None,
            user_id: String::new(),
            device_id: "d-reenable".to_owned(),
        },
    ));
    let _ = sync_set_session(handle, "u-reenable", "tok-reenable-0123456789");
    let _: pb::SyncRequestCrawlResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineSyncService/SyncRequestCrawl",
        &pb::SyncRequestCrawlRequest::default(),
    );
    let _ = sync_step(handle);

    assert!(
        poll_until(handle, Duration::from_secs(5), |ev| ev["type"]
            == "syncStatus"),
        "expected push events after re-enable"
    );
    assert_eq!(unsafe { tearleads_native_engine_close(handle) }, 0);
    stop.store(true, Ordering::Release);
}

pub(super) fn start_sync_session(
    handle: u64,
    origin: &str,
    user_id: &str,
    device_id: &str,
    token: &str,
) {
    let _ = sync_init(handle, origin, user_id, device_id);
    let _ = sync_set_session(handle, user_id, token);
    let _ = sync_step(handle);
}

#[allow(unsafe_code)]
pub(super) fn close_and_stop(handle: u64, stop: &AtomicBool) {
    assert_eq!(unsafe { tearleads_native_engine_close(handle) }, 0);
    stop.store(true, Ordering::Release);
}

#[test]
#[allow(unsafe_code)]
fn sync_set_online_false_cancels_in_flight_http_and_emits_cancelled_metric() {
    let (origin, stop) = spawn_stalling_tcp_server();
    let handle = open_seeded_handle();
    let cfg =
        json!({"enabled": true, "httpTimeoutMs": 1500, "wsConnectTimeoutMs": 1500}).to_string();
    assert_eq!(enable_native_sync(handle, &cfg), 0);
    start_sync_session(
        handle,
        &origin,
        "u-offline",
        "d-offline",
        "tok-offline-0123456789",
    );

    assert!(
        poll_until(handle, Duration::from_secs(3), |ev| {
            ev["type"] == "httpMetric" && ev["event"]["phase"] == "start"
        }),
        "expected initial httpMetric start"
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
                && ev["event"]["outcome"] == "cancelled"
        }),
        "expected cancelled httpMetric finish"
    );
    close_and_stop(handle, &stop);
}

#[test]
#[allow(unsafe_code)]
fn engine_close_waits_for_active_background_sync_to_exit() {
    let (origin, stop) = spawn_stalling_tcp_server();
    let handle = open_seeded_handle();
    let bg_finished = Arc::new(AtomicBool::new(false));
    let bg_finished_worker = Arc::clone(&bg_finished);
    let req = cold_start_request(
        &origin,
        "u-close-race",
        "d-close-race",
        "tok-close-race-0123456789",
        20_000,
        false,
    );

    let runner = thread::spawn(move || {
        let res = run_bg_sync(handle, &req);
        bg_finished_worker.store(true, Ordering::Release);
        res
    });
    thread::sleep(Duration::from_millis(80));
    assert_ne!(enable_native_sync(handle, r#"{"enabled":true}"#), 0);
    // External proto_call must be rejected while cold_start owns the handle.
    let status_env = RpcRequest {
        method: "tearleads.engine.v1.EngineSyncService/GetSyncStatus".to_owned(),
        payload: pb::GetSyncStatusRequest {}.encode_to_vec(),
    }
    .encode_to_vec();
    let (mut p, mut l) = (0_u64, 0_u64);
    let rpc_rc = unsafe {
        tearleads_native_engine_proto_call(
            handle,
            status_env.as_ptr(),
            u64::try_from(status_env.len()).unwrap(),
            &raw mut p,
            &raw mut l,
        )
    };
    let _ = take_bytes(p, l);
    assert_ne!(rpc_rc, 0);

    let t0 = Instant::now();
    assert_eq!(unsafe { tearleads_native_engine_close(handle) }, 0);
    assert!(t0.elapsed() < Duration::from_secs(2));
    let (rc, res) = runner.join().unwrap();
    assert_eq!(rc, 0);
    assert_eq!(res["outcome"], "cancelled");
    assert!(bg_finished.load(Ordering::Acquire));
    stop.store(true, Ordering::Release);
}

#[test]
#[allow(unsafe_code)]
fn cold_start_background_sync_renews_expired_session_and_returns_new_token() {
    const OLD_TOKEN: &str = "tok-old-expired-0123456789abcdef";
    const NEW_TOKEN: &str = "tok-new-renewed-0123456789abcdef";
    const USER_ID: &str = "u-bg-renew";
    const DEVICE_ID: &str = "d-bg-renew";

    let (origin, stop) = spawn_mock_api_server(MockServerMode::RenewExpiredToken {
        old_token: OLD_TOKEN,
        new_token: NEW_TOKEN,
        user_id: USER_ID,
    });
    let handle = open_seeded_handle();
    enroll_test_device(handle, &origin, USER_ID, DEVICE_ID);

    let req = cold_start_request(&origin, USER_ID, DEVICE_ID, OLD_TOKEN, 10_000, true);
    let (rc, res) = run_bg_sync(handle, &req);
    assert_eq!(rc, 0, "renewal background sync failed: {res}");
    assert_eq!(res["outcome"], "settled");
    assert_eq!(res["renewedAuthToken"], NEW_TOKEN);
    assert_eq!(
        res["renewedTwoFactorDeviceToken"],
        "tf-renewed-device-token"
    );

    assert_eq!(unsafe { tearleads_native_engine_close(handle) }, 0);
    stop.store(true, Ordering::Release);
}

#[test]
#[allow(unsafe_code)]
fn http_effect_fails_closed_when_origin_is_not_pinned() {
    let (origin, stop) = spawn_mock_api_server(MockServerMode::HealthyRealtime);
    let handle = open_seeded_handle();
    let _ = sync_init(handle, &origin, "u-unpinned", "d-unpinned");
    let _ = sync_set_session(handle, "u-unpinned", "tok-unpinned-0123456789");
    assert_eq!(enable_native_sync(handle, r#"{"enabled":true}"#), 0);
    let _ = sync_step(handle);

    assert!(
        poll_until(handle, Duration::from_secs(3), |ev| {
            ev["type"] == "httpMetric"
                && ev["event"]["phase"] == "finish"
                && ev["event"]["outcome"] == "failed"
                && ev["event"]["status"].is_null()
        }),
        "expected fail-closed HTTP rejection when origin was never pinned"
    );
    close_and_stop(handle, &stop);
}

#[test]
#[allow(unsafe_code)]
fn clear_session_resets_driver_and_invalid_origin_preserves_active_driver() {
    let (origin, stop) = spawn_stalling_tcp_server();
    let handle = open_seeded_handle();
    let cfg = json!({"enabled": true, "apiOrigin": origin, "httpTimeoutMs": 1500}).to_string();
    assert_eq!(enable_native_sync(handle, &cfg), 0);

    // Invalid apiOrigin must fail without tearing down the active driver or queue.
    assert_ne!(
        enable_native_sync(
            handle,
            r#"{"enabled":true,"apiOrigin":"http://remote.example"}"#
        ),
        0
    );
    assert_eq!(poll_events(handle, 10)["closed"], Value::Bool(false));

    // Active driver still runs after rejected reconfigure.
    start_sync_session(
        handle,
        &origin,
        "u-clear",
        "d-clear",
        "tok-clear-0123456789",
    );
    assert!(poll_until(handle, Duration::from_secs(3), |ev| {
        ev["type"] == "httpMetric" && ev["event"]["phase"] == "start"
    }));

    // ClearSession must cancel in-flight work, reset transport, and wipe pinned origin.
    let cleared: pb::ClearSessionResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineSystemService/ClearSession",
        &pb::ClearSessionRequest {},
    );
    assert!(cleared.cleared);
    assert!(poll_until(handle, Duration::from_secs(4), |ev| {
        ev["type"] == "httpMetric"
            && ev["event"]["phase"] == "finish"
            && ev["event"]["outcome"] == "cancelled"
    }));
    close_and_stop(handle, &stop);
}

#[test]
#[allow(unsafe_code)]
fn drain_mode_cancels_promptly_under_active_stalled_work() {
    let (origin, stop) = spawn_stalling_tcp_server();
    let handle = open_seeded_handle();
    let cfg = json!({ "enabled": true, "apiOrigin": origin }).to_string();
    assert_eq!(enable_native_sync(handle, &cfg), 0);
    start_sync_session(
        handle,
        &origin,
        "u-drain-cancel",
        "d-drain-cancel",
        "tok-drain-0123456789",
    );
    assert!(poll_until(handle, Duration::from_secs(3), |ev| {
        ev["type"] == "httpMetric" && ev["event"]["phase"] == "start"
    }));

    let runner = thread::spawn(move || run_bg_sync(handle, r#"{"mode":"drain","budgetMs":15000}"#));
    thread::sleep(Duration::from_millis(80));
    let t0 = Instant::now();
    assert_eq!(
        unsafe { tearleads_native_engine_cancel_background_sync(handle) },
        0
    );
    let (rc, res) = runner.join().unwrap();
    assert_eq!(rc, 0);
    assert_eq!(res["outcome"], "cancelled");
    assert!(t0.elapsed() < Duration::from_secs(1));
    close_and_stop(handle, &stop);
}

#[test]
#[allow(unsafe_code)]
fn cold_start_installs_credentials_proto_before_stepping() {
    const DEVICE_UUID: &str = "00000000-0000-4000-8000-000000000001";
    let (origin, stop) = spawn_mock_api_server(MockServerMode::HealthyRealtime);
    let handle = open_seeded_handle();
    enroll_test_device(handle, &origin, "u-bg-cred", DEVICE_UUID);
    let creds = pb::SyncInstallCredentialsRequest {
        author: Some(pb::SyncAuthorCredentials {
            organization_id: "org-bg-cred".to_owned(),
            signer_user_id: "u-bg-cred".to_owned(),
            signer_device_id: Some(DEVICE_UUID.to_owned()),
            use_enrolled_device_signer: true,
            signer_public_key: None,
            signer_secret_key: None,
        }),
        caller_keys: None,
        user_targets: Vec::new(),
        group_policies: Vec::new(),
        signer_public_keys: Vec::new(),
        known_keks: std::collections::HashMap::new(),
        runtime_peer_seed: "peer-seed-bg-cred".to_owned(),
        only_if_missing: true,
    };
    let req = json!({
        "mode": "cold_start",
        "apiOrigin": origin,
        "appKind": "documents",
        "userId": "u-bg-cred",
        "deviceId": DEVICE_UUID,
        "authToken": "tok-bg-cred-0123456789",
        "issuedAtMs": 1_775_044_800_000_u64,
        "credentialsProtoBase64": encode_canonical_base64(&creds.encode_to_vec()),
        "budgetMs": 8000,
        "initialCrawl": true,
        "waitForRealtimeAck": true
    })
    .to_string();
    let (rc, res) = run_bg_sync(handle, &req);
    assert_eq!(rc, 0, "cold_start with credentials failed: {res}");
    assert_eq!(res["outcome"], "settled");
    close_and_stop(handle, &stop);
}

#[test]
#[allow(unsafe_code)]
fn close_racing_with_enable_native_sync_joins_cleanly() {
    for _ in 0..8 {
        let handle = open_seeded_handle();
        let enabler = thread::spawn(move || enable_native_sync(handle, r#"{"enabled":true}"#));
        let closer = thread::spawn(move || unsafe { tearleads_native_engine_close(handle) });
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
    // Immediately mark offline so any queued pre-offline ApplyEffects are dropped.
    let _: pb::SyncSetOnlineResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineSyncService/SyncSetOnline",
        &pb::SyncSetOnlineRequest { online: false },
    );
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
#[allow(unsafe_code)]
fn remote_logout_workflow_transitions_to_logged_out_and_tears_down_transport() {
    let (handle, _, stop) = open_enabled_session(MockServerMode::HealthyRealtime, "logout-wf");
    let _: pb::SyncRequestCrawlResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineSyncService/SyncRequestCrawl",
        &pb::SyncRequestCrawlRequest::default(),
    );
    let _ = sync_step(handle);
    assert!(poll_until(handle, Duration::from_secs(5), |ev| {
        ev["type"] == "syncStatus"
            && decode_canonical_base64(ev["statusProtoBase64"].as_str().unwrap())
                .and_then(|raw| pb::SyncStatus::decode(raw.as_slice()).ok())
                .is_some_and(|s| s.realtime_state == i32::from(pb::RealtimeState::Acknowledged))
    }));
    let mut req = pb::RemoteAuthWorkflowRequest::default();
    req.operation = i32::from(pb::RemoteAuthWorkflowOperation::Logout);
    let _: pb::RemoteAuthWorkflowResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteAuthWorkflow",
        &req,
    );
    // Queue concurrent pre-logout step effects that must be discarded once LoggedOut lands.
    let _ = sync_step(handle);
    assert!(poll_until(handle, Duration::from_secs(5), |ev| {
        ev["type"] == "syncStatus"
            && decode_canonical_base64(ev["statusProtoBase64"].as_str().unwrap())
                .and_then(|raw| pb::SyncStatus::decode(raw.as_slice()).ok())
                .is_some_and(|s| {
                    s.lifecycle == i32::from(pb::SyncLifecycle::LoggedOut)
                        && !s.authenticated
                        && s.realtime_state == i32::from(pb::RealtimeState::Closed)
                })
    }));
    let (rc_drain, drain_res) = run_bg_sync(handle, r#"{"mode":"drain","budgetMs":2000}"#);
    assert_eq!(rc_drain, 0);
    assert_eq!(drain_res["outcome"], "settled");
    close_and_stop(handle, &stop);
}
