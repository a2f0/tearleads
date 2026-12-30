#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::sync::Arc;
use std::thread;
use std::time::Duration;

use tearleads_client::ports::{HttpHeader, HttpMethod};
use tearleads_proto::Message as _;
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1::{RpcResponse, rpc_response};

use super::background::{BackgroundSyncRequest, parse_request};
use super::events::{
    HttpMetricOutcome, MAX_QUEUED_EVENTS, NativePushEvent, PushEventQueue,
    encode_poll_response_json,
};
use super::proto::{
    MAX_SYNC_HTTP_BLOB_BODY_BYTES, MAX_SYNC_HTTP_BODY_BYTES, extract_and_strip_sync_status,
    max_sync_http_body_bytes, organizations_refused_for_payment, validate_ws_url_for_origin,
};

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

fn strip_and_decode<M: tearleads_proto::Message + Default>(
    method: &str,
    msg: &M,
) -> (pb::SyncStatus, M) {
    let raw = wrap_payload(msg);
    let (extracted, stripped) = extract_and_strip_sync_status(method, &raw).unwrap();
    let env = RpcResponse::decode(stripped.as_slice()).unwrap();
    let Some(rpc_response::Result::Payload(ref bytes)) = env.result else {
        panic!("expected payload");
    };
    (extracted, M::decode(bytes.as_slice()).unwrap())
}

#[test]
fn extract_and_strip_sync_status_handles_field1_and_outcome_field2() {
    let (extracted, decoded) = strip_and_decode(
        "tearleads.engine.v1.EngineSyncService/SyncStep",
        &pb::SyncStepResponse {
            status: Some(sample_status_with_effect()),
        },
    );
    assert_eq!(extracted.effects.len(), 1);
    assert_eq!(decoded.status.unwrap().effects.len(), 0);

    let (init_extracted, decoded_init) = strip_and_decode(
        "tearleads.engine.v1.EngineSyncService/SyncInit",
        &pb::SyncInitResponse {
            status: Some(sample_status_with_effect()),
            retained_loro_visible_lifetimes: vec!["life-retained-1".to_owned()],
        },
    );
    assert_eq!(init_extracted.effects.len(), 1);
    assert_eq!(decoded_init.status.unwrap().effects.len(), 0);
    assert_eq!(
        decoded_init.retained_loro_visible_lifetimes,
        vec!["life-retained-1".to_owned()]
    );

    let (doc_extracted, decoded_doc) = strip_and_decode(
        "tearleads.engine.v1.EngineDocumentService/PurgeDocument",
        &pb::PurgeDocumentResponse {
            outcome: Some(pb::purge_document_response::Outcome::RemoteSyncStatus(
                sample_status_with_effect(),
            )),
        },
    );
    assert_eq!(doc_extracted.effects.len(), 1);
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
    let (drained, closed) = queue.poll(1, Duration::ZERO);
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
    let waiter = thread::spawn(move || waiter_q.poll(1, Duration::from_secs(10)));
    thread::sleep(Duration::from_millis(30));
    queue.close();
    let (events, closed) = waiter.join().unwrap();
    assert!(closed);
    assert_eq!(events.len(), 0);
    let json: serde_json::Value =
        serde_json::from_slice(&encode_poll_response_json(&events, 1, closed)).unwrap();
    assert_eq!(json["closed"], serde_json::Value::Bool(true));
    assert_eq!(json["epoch"], serde_json::json!(1));

    // Events pushed in the same epoch before close must still be drained with closed=true.
    let q2 = PushEventQueue::new();
    q2.push(NativePushEvent::SyncTrace {
        message: "last-event".to_owned(),
    });
    q2.close();
    let (drained, q2_closed) = q2.poll(1, Duration::ZERO);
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
    let waiter = thread::spawn(move || waiter_q.poll(1, Duration::from_secs(5)));
    thread::sleep(Duration::from_millis(30));
    queue.close();
    let epoch2 = queue.reopen();
    queue.push(NativePushEvent::SyncTrace {
        message: "new-epoch".to_owned(),
    });
    let (events, closed) = waiter.join().unwrap();
    assert!(closed);
    assert_eq!(events.len(), 0);
    let (next_events, next_closed) = queue.poll(epoch2, Duration::ZERO);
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
    let (events, closed) = queue.poll(new_epoch, Duration::ZERO);
    assert!(!closed);
    assert_eq!(events.len(), 1);
    assert!(matches!(
        &events[0],
        NativePushEvent::SyncTrace { message } if message == "live-worker"
    ));
}

#[test]
fn parse_request_parses_optional_transparency_trust_manifest_json() {
    let manifest = r#"{"version":1,"tier":"local"}"#;
    let with_manifest = serde_json::json!({
        "mode": "cold_start",
        "apiOrigin": "http://127.0.0.1:4321",
        "userId": "user-1",
        "deviceId": "dev-1",
        "authToken": "tok-1",
        "transparencyTrustManifestJson": manifest,
    });
    let BackgroundSyncRequest::ColdStart(params) =
        parse_request(&serde_json::to_vec(&with_manifest).unwrap()).unwrap()
    else {
        panic!("expected ColdStart");
    };
    assert_eq!(
        params.transparency_trust_manifest_json.as_deref(),
        Some(manifest)
    );

    let without_manifest = serde_json::json!({
        "mode": "cold_start",
        "apiOrigin": "http://127.0.0.1:4321",
        "userId": "user-1",
        "deviceId": "dev-1",
        "authToken": "tok-1",
        "transparencyTrustManifestJson": "",
    });
    let BackgroundSyncRequest::ColdStart(empty_params) =
        parse_request(&serde_json::to_vec(&without_manifest).unwrap()).unwrap()
    else {
        panic!("expected ColdStart");
    };
    assert!(empty_params.transparency_trust_manifest_json.is_none());

    let null_manifest = serde_json::json!({
        "mode": "cold_start",
        "apiOrigin": "http://127.0.0.1:4321",
        "userId": "user-1",
        "deviceId": "dev-1",
        "authToken": "tok-1",
        "transparencyTrustManifestJson": serde_json::Value::Null,
    });
    let BackgroundSyncRequest::ColdStart(null_params) =
        parse_request(&serde_json::to_vec(&null_manifest).unwrap()).unwrap()
    else {
        panic!("expected ColdStart");
    };
    assert!(null_params.transparency_trust_manifest_json.is_none());

    for invalid_value in [
        serde_json::json!({ "version": 1, "tier": "local" }),
        serde_json::json!(123),
        serde_json::json!(true),
    ] {
        let bad = serde_json::json!({
            "mode": "cold_start",
            "apiOrigin": "http://127.0.0.1:4321",
            "userId": "user-1",
            "deviceId": "dev-1",
            "authToken": "tok-1",
            "transparencyTrustManifestJson": invalid_value,
        });
        let err = parse_request(&serde_json::to_vec(&bad).unwrap())
            .err()
            .expect("non-string transparencyTrustManifestJson must fail closed");
        assert!(
            err.contains("transparencyTrustManifestJson"),
            "unexpected error: {err}"
        );
    }
}
