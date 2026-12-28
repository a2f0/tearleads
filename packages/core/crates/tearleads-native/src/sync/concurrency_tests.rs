//! Multi-threaded concurrency and teardown stress tests for `NativeSyncDriver`,
//! `poll_events`, `run_background_sync`, `cancel_background_sync`, and `close()`,
//! designed to run cleanly under `ThreadSanitizer` (`TSan`) and `AddressSanitizer`.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    unsafe_code
)]

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::thread;
use std::time::Duration;

use serde_json::{Value, json};
use tearleads_proto::Message as _;
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1::RpcRequest;

use super::lifecycle_tests::start_sync_session;
use super::tests::mock_server::{MockServerMode, spawn_mock_api_server};
use super::tests::{
    enable_native_sync, enable_native_sync_epoch, open_seeded_handle, poll_events_for_epoch,
    run_bg_sync, spawn_stalling_tcp_server, sync_step,
};
use crate::engine_tests::take_bytes;
use crate::{
    tearleads_native_engine_cancel_background_sync, tearleads_native_engine_close,
    tearleads_native_engine_proto_call,
};

fn raw_get_sync_status(handle: u64) -> i32 {
    let envelope = RpcRequest {
        method: "tearleads.engine.v1.EngineSyncService/GetSyncStatus".to_owned(),
        payload: pb::GetSyncStatusRequest {}.encode_to_vec(),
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
    let _ = take_bytes(out_ptr, out_len);
    rc
}

fn open_tsan_session(handle: u64, origin: &str, tag: &str) {
    let user = format!("u-tsan-{tag}");
    let device = format!("d-tsan-{tag}");
    let token = format!("tok-tsan-{tag}-0123456789");
    start_sync_session(handle, origin, &user, &device, &token);
}

#[test]
fn concurrent_pollers_reconfigure_and_close_race_cleanly() {
    for _ in 0..4 {
        let (origin, stop) = spawn_mock_api_server(MockServerMode::HealthyRealtime);
        let handle = open_seeded_handle();
        let cfg = json!({ "enabled": true, "apiOrigin": origin }).to_string();
        let (rc, epoch1) = enable_native_sync_epoch(handle, &cfg);
        assert_eq!(rc, 0);
        assert!(epoch1 >= 1);

        // Spawn two concurrent pollers on epoch1 plus one on a stale epoch.
        let p1 = thread::spawn(move || {
            loop {
                let batch = poll_events_for_epoch(handle, epoch1, 200);
                if batch["closed"] == Value::Bool(true) {
                    return;
                }
            }
        });
        let p2 = thread::spawn(move || {
            loop {
                let batch = poll_events_for_epoch(handle, epoch1, 200);
                if batch["closed"] == Value::Bool(true) {
                    return;
                }
            }
        });
        let p_stale = thread::spawn(move || {
            let batch = poll_events_for_epoch(handle, epoch1 + 99, 50);
            assert_eq!(batch["closed"], Value::Bool(true));
        });

        let reconfigurer = thread::spawn(move || {
            let _ = enable_native_sync(handle, r#"{"enabled":true,"httpTimeoutMs":2000}"#);
        });
        let caller = thread::spawn(move || {
            for _ in 0..8 {
                let _ = raw_get_sync_status(handle);
                thread::yield_now();
            }
        });

        thread::sleep(Duration::from_millis(15));
        assert_eq!(unsafe { tearleads_native_engine_close(handle) }, 0);

        p1.join().unwrap();
        p2.join().unwrap();
        p_stale.join().unwrap();
        reconfigurer.join().unwrap();
        caller.join().unwrap();
        stop.store(true, Ordering::Release);
    }
}

#[test]
fn concurrent_drain_cancel_proto_call_and_close_teardown() {
    for _ in 0..4 {
        let (origin, stop) = spawn_stalling_tcp_server();
        let handle = open_seeded_handle();
        let cfg =
            json!({ "enabled": true, "apiOrigin": origin, "httpTimeoutMs": 2000 }).to_string();
        let (rc, epoch) = enable_native_sync_epoch(handle, &cfg);
        assert_eq!(rc, 0);
        open_tsan_session(handle, &origin, "drain");

        let poller = thread::spawn(move || {
            loop {
                let batch = poll_events_for_epoch(handle, epoch, 250);
                if batch["closed"] == Value::Bool(true) {
                    return;
                }
            }
        });
        let drainer =
            thread::spawn(move || run_bg_sync(handle, r#"{"mode":"drain","budgetMs":5000}"#));
        let canceller = thread::spawn(move || {
            thread::sleep(Duration::from_millis(20));
            let _ = unsafe { tearleads_native_engine_cancel_background_sync(handle) };
        });
        let rpc_spammer = thread::spawn(move || {
            for _ in 0..6 {
                let _ = raw_get_sync_status(handle);
                thread::sleep(Duration::from_millis(5));
            }
        });

        thread::sleep(Duration::from_millis(35));
        assert_eq!(unsafe { tearleads_native_engine_close(handle) }, 0);

        poller.join().unwrap();
        let _ = drainer.join().unwrap();
        canceller.join().unwrap();
        rpc_spammer.join().unwrap();
        stop.store(true, Ordering::Release);
    }
}

#[test]
fn concurrent_multi_closer_race_succeeds_exactly_once() {
    let (origin, stop) = spawn_mock_api_server(MockServerMode::HealthyRealtime);
    let handle = open_seeded_handle();
    let cfg = json!({ "enabled": true, "apiOrigin": origin }).to_string();
    assert_eq!(enable_native_sync(handle, &cfg), 0);
    open_tsan_session(handle, &origin, "close");
    let _ = sync_step(handle);

    let go = Arc::new(AtomicBool::new(false));
    let ok_closes = Arc::new(AtomicUsize::new(0));
    let mut threads = Vec::new();
    for _ in 0..4 {
        let go_flag = Arc::clone(&go);
        let ok_count = Arc::clone(&ok_closes);
        threads.push(thread::spawn(move || {
            while !go_flag.load(Ordering::Acquire) {
                thread::yield_now();
            }
            if unsafe { tearleads_native_engine_close(handle) } == 0 {
                ok_count.fetch_add(1, Ordering::AcqRel);
            }
        }));
    }
    let go_rpc = Arc::clone(&go);
    threads.push(thread::spawn(move || {
        while !go_rpc.load(Ordering::Acquire) {
            thread::yield_now();
        }
        for _ in 0..10 {
            let _ = raw_get_sync_status(handle);
        }
    }));

    go.store(true, Ordering::Release);
    for t in threads {
        t.join().unwrap();
    }
    assert_eq!(
        ok_closes.load(Ordering::Acquire),
        1,
        "exactly one concurrent close() must succeed"
    );
    stop.store(true, Ordering::Release);
}
