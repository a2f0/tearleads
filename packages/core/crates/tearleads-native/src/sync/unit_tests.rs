#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tearleads_client::ports::{HttpHeader, HttpMethod, SqlQuery, StoragePort as _};
use tearleads_proto::Message as _;
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1::{RpcResponse, rpc_response};

use super::events::{
    HttpMetricOutcome, MAX_QUEUED_EVENTS, NativePushEvent, PushEventQueue,
    encode_poll_response_json,
};
use super::lifecycle_tests::{call_raw_rpc_err, close_and_stop, start_sync_session};
use super::proto::{
    MAX_SYNC_HTTP_BLOB_BODY_BYTES, MAX_SYNC_HTTP_BODY_BYTES, extract_and_strip_sync_status,
    max_sync_http_body_bytes, organizations_refused_for_payment, validate_ws_url_for_origin,
};
use super::tests::mock_server::{MockServerMode, spawn_mock_api_server_with_logout_counter};
use super::tests::{
    cold_start_request, enable_native_sync, open_seeded_handle, poll_events, poll_until,
    run_bg_sync, spawn_stalling_tcp_server, sync_init, sync_set_session,
};
use crate::engine_entry::lookup_engine;
use crate::engine_tests::call_proto;

fn wrap_payload<M: tearleads_proto::Message>(msg: &M) -> Vec<u8> {
    RpcResponse {
        result: Some(rpc_response::Result::Payload(msg.encode_to_vec())),
    }
    .encode_to_vec()
}

fn sample_status_with_effect() -> pb::SyncStatus {
    pb::SyncStatus {
        lifecycle: i32::from(pb::SyncLifecycle::Active),
        authenticated: true,
        effects: vec![pb::HostEffect {
            effect: Some(pb::host_effect::Effect::ScheduleTimer(
                pb::ScheduleTimerEffect {
                    timer_id: 7,
                    delay_ms: 250,
                },
            )),
        }],
        ..Default::default()
    }
}

#[test]
fn extract_and_strip_sync_status_handles_field1_and_outcome_field2() {
    let step_resp = wrap_payload(&pb::SyncStepResponse {
        status: Some(sample_status_with_effect()),
    });
    let (extracted, stripped) =
        extract_and_strip_sync_status("tearleads.engine.v1.EngineSyncService/SyncStep", &step_resp)
            .unwrap();
    assert_eq!(extracted.effects.len(), 1);
    let env = RpcResponse::decode(stripped.as_slice()).unwrap();
    let Some(rpc_response::Result::Payload(ref bytes)) = env.result else {
        panic!("expected payload");
    };
    let decoded = pb::SyncStepResponse::decode(bytes.as_slice()).unwrap();
    assert_eq!(decoded.status.unwrap().effects.len(), 0);

    let purge_doc_resp = wrap_payload(&pb::PurgeDocumentResponse {
        outcome: Some(pb::purge_document_response::Outcome::RemoteSyncStatus(
            sample_status_with_effect(),
        )),
    });
    let (doc_extracted, doc_stripped) = extract_and_strip_sync_status(
        "tearleads.engine.v1.EngineDocumentService/PurgeDocument",
        &purge_doc_resp,
    )
    .unwrap();
    assert_eq!(doc_extracted.effects.len(), 1);
    let doc_env = RpcResponse::decode(doc_stripped.as_slice()).unwrap();
    let Some(rpc_response::Result::Payload(ref doc_bytes)) = doc_env.result else {
        panic!("expected payload");
    };
    let decoded_doc = pb::PurgeDocumentResponse::decode(doc_bytes.as_slice()).unwrap();
    let Some(pb::purge_document_response::Outcome::RemoteSyncStatus(s)) = decoded_doc.outcome
    else {
        panic!("expected remote sync status");
    };
    assert_eq!(s.effects.len(), 0);

    let local_delete_resp = wrap_payload(&pb::DeleteContainerResponse {
        outcome: Some(pb::delete_container_response::Outcome::Local(
            pb::LocalDeleteContainerResult {
                container_id: "c-1".to_owned(),
                deleted: true,
                deleted_at: None,
            },
        )),
    });
    assert!(
        extract_and_strip_sync_status(
            "tearleads.engine.v1.EngineContainerService/DeleteContainer",
            &local_delete_resp,
        )
        .is_none()
    );
}

#[test]
fn organizations_refused_for_payment_matches_direct_402_and_pull_batch() {
    let direct = organizations_refused_for_payment(
        HttpMethod::Post,
        "https://api.example/containers",
        402,
        br#"{"code":"billing_paused","organizationId":"org-pay-1"}"#,
    );
    assert_eq!(direct, vec!["org-pay-1".to_owned()]);

    let unnamed = organizations_refused_for_payment(
        HttpMethod::Post,
        "https://api.example/containers",
        402,
        br#"{"error":"payment required"}"#,
    );
    assert_eq!(unnamed, Vec::<String>::new());

    let batch = organizations_refused_for_payment(
        HttpMethod::Post,
        "https://api.example/documents/pulls/query",
        200,
        br#"{"results":[
            {"ok":true},
            {"failure":{"status":402,"body":{"organizationId":"org-a"}}},
            {"failure":{"status":402,"body":{"organizationId":"org-b"}}},
            {"failure":{"status":402,"body":{"organizationId":"org-a"}}},
            {"failure":{"status":403,"body":{"organizationId":"org-c"}}}
        ]}"#,
    );
    assert_eq!(batch, vec!["org-a".to_owned(), "org-b".to_owned()]);
}

#[test]
fn max_sync_http_body_bytes_grants_blob_cap_only_to_non_json_gets() {
    assert_eq!(
        max_sync_http_body_bytes(HttpMethod::Post, &[]),
        MAX_SYNC_HTTP_BODY_BYTES
    );
    assert_eq!(
        max_sync_http_body_bytes(
            HttpMethod::Get,
            &[HttpHeader {
                name: "Accept".to_owned(),
                value: "application/json".to_owned(),
            }]
        ),
        MAX_SYNC_HTTP_BODY_BYTES
    );
    assert_eq!(
        max_sync_http_body_bytes(HttpMethod::Get, &[]),
        MAX_SYNC_HTTP_BLOB_BODY_BYTES
    );
}

#[test]
fn push_event_queue_coalesces_under_backpressure_without_dropping_workflows() {
    let queue = PushEventQueue::new();
    for _ in 0..(MAX_QUEUED_EVENTS + 32) {
        queue.push(NativePushEvent::PaymentRequired {
            organization_id: "org-keep".to_owned(),
        });
    }
    queue.push(NativePushEvent::SyncStatus {
        status_proto_base64: "workflow-status".to_owned(),
        preserve_on_coalesce: true,
    });
    for i in 0..(MAX_QUEUED_EVENTS + 128) {
        queue.push(NativePushEvent::HttpMetricFinish {
            request_id: u64::try_from(i).unwrap(),
            method: "GET".to_owned(),
            url: "https://api.example/x".to_owned(),
            outcome: HttpMetricOutcome::Succeeded,
            status: Some(200),
            server_timing: None,
        });
    }
    let (drained, closed) = queue.poll(Duration::ZERO);
    assert!(!closed);
    assert!(drained.len() <= MAX_QUEUED_EVENTS);
    assert_eq!(
        drained
            .iter()
            .filter(|e| matches!(
                e,
                NativePushEvent::PaymentRequired { organization_id } if organization_id == "org-keep"
            ))
            .count(),
        1
    );
    assert!(drained.iter().any(|e| matches!(
        e,
        NativePushEvent::SyncStatus { status_proto_base64, preserve_on_coalesce: true }
            if status_proto_base64 == "workflow-status"
    )));
}

#[test]
fn push_event_queue_wakes_blocked_poller_immediately_on_close() {
    let queue = Arc::new(PushEventQueue::new());
    let waiter_q = Arc::clone(&queue);
    let waiter = thread::spawn(move || waiter_q.poll(Duration::from_secs(10)));
    thread::sleep(Duration::from_millis(30));
    queue.close();
    let (events, closed) = waiter.join().unwrap();
    assert!(closed);
    assert_eq!(events.len(), 0);
    let json: serde_json::Value =
        serde_json::from_slice(&encode_poll_response_json(&events, closed)).unwrap();
    assert_eq!(json["closed"], serde_json::Value::Bool(true));

    // Events pushed in the same epoch before close must still be drained with closed=true.
    let q2 = PushEventQueue::new();
    q2.push(NativePushEvent::SyncTrace {
        message: "last-event".to_owned(),
    });
    q2.close();
    let (drained, q2_closed) = q2.poll(Duration::ZERO);
    assert!(q2_closed);
    assert_eq!(drained.len(), 1);
}

#[test]
fn validate_ws_url_for_origin_enforces_matching_scheme_and_authority() {
    assert!(
        validate_ws_url_for_origin(
            "wss://api.tearleads.com/events?ticket=abc",
            "https://api.tearleads.com",
        )
        .is_ok()
    );
    assert!(
        validate_ws_url_for_origin(
            "wss://API.TEARLEADS.COM:443/events?ticket=abc",
            "https://api.tearleads.com",
        )
        .is_ok()
    );
    assert!(
        validate_ws_url_for_origin(
            "ws://127.0.0.1:8080/events?ticket=abc",
            "http://127.0.0.1:8080",
        )
        .is_ok()
    );
    assert!(
        validate_ws_url_for_origin(
            "ws://api.tearleads.com/events?ticket=abc",
            "https://api.tearleads.com",
        )
        .is_err()
    );
    assert!(
        validate_ws_url_for_origin(
            "wss://evil.example/events?ticket=abc",
            "https://api.tearleads.com",
        )
        .is_err()
    );
}

#[test]
fn push_event_queue_reports_closed_across_close_and_immediate_reopen_aba() {
    let queue = Arc::new(PushEventQueue::new());
    let waiter_q = Arc::clone(&queue);
    let waiter = thread::spawn(move || waiter_q.poll(Duration::from_secs(5)));
    thread::sleep(Duration::from_millis(30));
    queue.close();
    queue.reopen();
    queue.push(NativePushEvent::SyncTrace {
        message: "new-epoch".to_owned(),
    });
    let (events, closed) = waiter.join().unwrap();
    assert!(closed);
    assert_eq!(events.len(), 0);
    let (next_events, next_closed) = queue.poll(Duration::ZERO);
    assert!(!next_closed);
    assert_eq!(next_events.len(), 1);
}

#[test]
fn push_for_epoch_ignores_stale_epoch_after_reopen() {
    let queue = PushEventQueue::new_closed();
    let old_epoch = queue.reopen();
    queue.close();
    let new_epoch = queue.reopen();
    assert_ne!(old_epoch, new_epoch);
    queue.push_for_epoch(
        old_epoch,
        NativePushEvent::SyncTrace {
            message: "stale-worker".to_owned(),
        },
    );
    queue.push_for_epoch(
        new_epoch,
        NativePushEvent::SyncTrace {
            message: "live-worker".to_owned(),
        },
    );
    let (events, closed) = queue.poll(Duration::ZERO);
    assert!(!closed);
    assert_eq!(events.len(), 1);
    assert!(matches!(
        &events[0],
        NativePushEvent::SyncTrace { message } if message == "live-worker"
    ));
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

    // Both disabling and reconfiguring must be rejected while session/HTTP is active,
    // preserving the live driver and keeping its event queue open.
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
    // Immediately wipe session state before the worker thread could even poll commands.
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
