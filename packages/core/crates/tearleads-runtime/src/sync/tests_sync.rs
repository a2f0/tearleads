use serde_json::{Value, json};
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1::ErrorCode;

use crate::host_bridge::EngineHostCallbacks;
use crate::session_state::WasmEngineState;
use crate::test_host::{
    FaultySqlHost, NativeCallbackHost, assert_proto_err_tag, call_proto_err, call_proto_ok,
    deliver_http_json_proto, deliver_http_raw_proto, find_scheduled_timer_effect,
    install_blob_key_proto, read_blob_proto, require_send_http_effect, setup_migrated_host,
    sync_init_origin_proto, sync_logout_proto, sync_on_timer_proto, sync_on_ws_close_proto,
    sync_on_ws_frame_proto, sync_on_ws_open_proto, sync_request_crawl_proto,
    sync_set_session_proto, sync_step_proto, write_blob_proto,
};

#[test]
fn installed_blob_key_avoids_per_call_key_params_and_clears_on_clear_session() {
    let (host, mut state) = setup_migrated_host();
    install_blob_key_proto(&host, &mut state, &[0x42_u8; 32], "ns-installed");

    let secret = b"installed-session-key-secret-blob";
    write_blob_proto(&host, &mut state, "k-installed", secret);
    assert_eq!(
        read_blob_proto(&host, &mut state, "k-installed").as_deref(),
        Some(secret.as_slice())
    );

    let _: pb::ClearSessionResponse = call_proto_ok(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineSystemService/ClearSession",
        &pb::ClearSessionRequest {},
    );
    let err = call_proto_err(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineBlobService/ReadBlob",
        &pb::ReadBlobRequest {
            storage_key: "k-installed".to_owned(),
            encryption: None,
        },
    );
    assert_proto_err_tag(&err, ErrorCode::InvalidArgument, "invalid_params");
    assert!(
        err.message.contains("blob encryption key is not installed"),
        "{}",
        err.message
    );
}

fn setup_connected_sync_host() -> (NativeCallbackHost, WasmEngineState, u64) {
    let (host, mut state) = setup_migrated_host();

    let init = sync_init_origin_proto(
        &host,
        &mut state,
        "https://api.tearleads.com",
        Some("documents"),
        "user-1",
        "dev-1",
    );
    assert_eq!(init.lifecycle, i32::from(pb::SyncLifecycle::Active));
    assert!(!init.authenticated);

    // Install session with no loginWsTicket so SyncStep emits POST /auth/ws-ticket.
    sync_set_session_proto(
        &host,
        &mut state,
        "user-1",
        "bearer-tok-1",
        host.now_ms(),
        None,
    );
    let _ = sync_request_crawl_proto(&host, &mut state, None, None);

    let step1 = sync_step_proto(&host, &mut state);
    let ticket_req = require_send_http_effect(&step1);
    assert_eq!(ticket_req.url, "https://api.tearleads.com/auth/ws-ticket");
    let ticket_req_id = ticket_req.request_id;
    assert!(ticket_req_id > 0);

    // Stale HTTP response ID is ignored cleanly without clearing pending request.
    let stale_ignored = deliver_http_raw_proto(&host, &mut state, 9999, 500, Vec::new());
    assert_eq!(stale_ignored.pending_http_request_id, Some(ticket_req_id));

    // Deliver ticket -> emits ConnectWebSocket AND starts queued root parent-lane crawl.
    let step2 = deliver_http_json_proto(
        &host,
        &mut state,
        ticket_req_id,
        200,
        &json!({ "ticket": "ws-ticket-abc" }),
    );
    assert_eq!(
        step2.realtime_state,
        i32::from(pb::RealtimeState::Connecting)
    );
    assert!(step2.effects.iter().any(|e| matches!(
        &e.effect,
        Some(pb::host_effect::Effect::ConnectWebSocket(ws))
            if ws.url == "wss://api.tearleads.com/events?ticket=ws-ticket-abc"
    )));
    let crawl_req = require_send_http_effect(&step2);
    assert_eq!(
        crawl_req.url,
        "https://api.tearleads.com/containers/parent-lanes/query"
    );
    let crawl_req_id = crawl_req.request_id;

    // Socket opens before tree hydration -> enters awaiting_tree without declaring yet.
    let ws_open = sync_on_ws_open_proto(&host, &mut state);
    assert_eq!(
        ws_open.realtime_state,
        i32::from(pb::RealtimeState::AwaitingTree)
    );
    (host, state, crawl_req_id)
}

fn deliver_two_page_root_crawl(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    crawl_req_id: u64,
) -> pb::SyncStatus {
    // Deliver page 1 (hasMore: true) -> emits page 2 sendHttp + InvalidateSlices.
    let step3 = deliver_http_json_proto(
        host,
        state,
        crawl_req_id,
        200,
        &json!({
            "results": [{
                "laneId": "root",
                "page": {
                    "items": [{
                        "id": "ctr-1",
                        "organizationId": "org-1",
                        "parentId": null,
                        "effectiveAccessLevel": "admin",
                        "metadataDocumentId": "meta-doc-1",
                        "createdAt": "2026-04-01T00:00:00.000Z",
                        "updatedAt": "2026-04-01T00:00:01.000Z"
                    }],
                    "tombstones": [],
                    "hasMore": true,
                    "nextWatermark": { "id": "ctr-1", "updatedAt": "2026-04-01T00:00:01.000Z" }
                }
            }]
        }),
    );
    assert!(
        step3
            .effects
            .iter()
            .any(|e| matches!(e.effect, Some(pb::host_effect::Effect::InvalidateSlices(_))))
    );
    let page2_req_id = require_send_http_effect(&step3).request_id;

    // Deliver page 2 (hasMore: false) -> marks treeReady, emits known_containers WS frame!
    deliver_http_json_proto(
        host,
        state,
        page2_req_id,
        200,
        &json!({
            "results": [{
                "laneId": "root",
                "page": {
                    "items": [],
                    "tombstones": [],
                    "hasMore": false,
                    "nextWatermark": { "id": "ctr-1", "updatedAt": "2026-04-01T00:00:01.000Z" }
                }
            }]
        }),
    )
}

#[test]
fn step_driven_sync_drives_ws_ticket_paginated_crawl_ack_reconnect_and_logout()
-> Result<(), Box<dyn std::error::Error>> {
    let (host, mut state, crawl_req_id) = setup_connected_sync_host();
    let step4 = deliver_two_page_root_crawl(&host, &mut state, crawl_req_id);
    assert!(step4.tree_ready);
    assert_eq!(
        step4.realtime_state,
        i32::from(pb::RealtimeState::DeclaringInitial)
    );
    let decl_text = step4
        .effects
        .iter()
        .find_map(|e| match &e.effect {
            Some(pb::host_effect::Effect::SendWebSocket(ws)) => match &ws.frame {
                Some(pb::send_web_socket_effect::Frame::Text(t)) => Some(t.as_str()),
                _ => None,
            },
            _ => None,
        })
        .ok_or("expected known_containers SendWebSocket")?;
    let decl_json: Value = serde_json::from_str(decl_text)?;
    assert_eq!(decl_json["type"], "known_containers");
    let decl_id = decl_json["declarationId"].as_str().unwrap_or("");

    // Acknowledge declaration -> realtimeState transitions to acknowledged!
    let ack = sync_on_ws_frame_proto(
        &host,
        &mut state,
        &serde_json::to_string(&json!({
            "type": "known_containers_ack",
            "declarationId": decl_id,
            "containerIds": ["ctr-1"],
        }))?,
    );
    assert_eq!(
        ack.realtime_state,
        i32::from(pb::RealtimeState::Acknowledged)
    );

    // Socket closes -> schedules reconnect backoff timer; stale timer is ignored.
    let closed = sync_on_ws_close_proto(&host, &mut state, Some(1006));
    assert_eq!(
        closed.realtime_state,
        i32::from(pb::RealtimeState::Disconnected)
    );
    let (timer_id, _) =
        find_scheduled_timer_effect(&closed).ok_or("expected reconnect ScheduleTimer")?;
    assert_eq!(
        sync_on_timer_proto(&host, &mut state, 9999).effects.len(),
        0
    );
    assert!(timer_id > 0);

    // Logout cancels timer, closes WS, emits POST /auth/logout, and enters logged_out permanently.
    let logged_out = sync_logout_proto(&host, &mut state);
    assert_eq!(
        logged_out.lifecycle,
        i32::from(pb::SyncLifecycle::LoggedOut)
    );
    assert!(logged_out.effects.iter().any(|e| matches!(
        &e.effect,
        Some(pb::host_effect::Effect::CancelTimer(t)) if t.timer_id == timer_id
    )));
    assert!(
        logged_out
            .effects
            .iter()
            .any(|e| matches!(e.effect, Some(pb::host_effect::Effect::CloseWebSocket(_))))
    );
    assert!(logged_out.effects.iter().any(|e| matches!(
        &e.effect,
        Some(pb::host_effect::Effect::SendHttp(h))
            if h.url == "https://api.tearleads.com/auth/logout"
    )));
    Ok(())
}

fn setup_faulty_sync_host() -> Result<(FaultySqlHost, WasmEngineState), Box<dyn std::error::Error>>
{
    let host = FaultySqlHost::open_memory()?;
    let mut state = WasmEngineState::new();
    let _: pb::MigrateSchemaResponse = call_proto_ok(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineSystemService/MigrateSchema",
        &pb::MigrateSchemaRequest {},
    );
    let _ = sync_init_origin_proto(
        &host,
        &mut state,
        "https://api.tearleads.com",
        None,
        "user-fault",
        "dev-fault",
    );
    sync_set_session_proto(
        &host,
        &mut state,
        "user-fault",
        "tok-fault",
        host.now_ms(),
        Some("t-fault"),
    );
    Ok((host, state))
}

fn empty_root_page_body() -> Value {
    json!({
        "results": [{
            "laneId": "root",
            "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": null }
        }]
    })
}

#[test]
fn admitted_lane_settles_and_retries_after_storage_error() -> Result<(), Box<dyn std::error::Error>>
{
    let (host, mut state) = setup_faulty_sync_host()?;
    host.fail_matching.set(Some("container_sync_watermarks"));
    let _ = sync_request_crawl_proto(&host, &mut state, None, None);
    let faulted = sync_step_proto(&host, &mut state);
    assert!(faulted.pending_http_request_id.is_none());
    assert!(faulted.primary_attention.is_some());
    let (fault_timer_id, _) = find_scheduled_timer_effect(&faulted)
        .ok_or("expected backoff timer after storage fault")?;

    let _ = sync_on_ws_open_proto(&host, &mut state);
    host.fail_matching.set(None);
    host.inner.advance_ms(60_000);
    let retried = sync_on_timer_proto(&host, &mut state, fault_timer_id);
    let crawl_id = retried
        .pending_http_request_id
        .ok_or("expected retried root crawl HTTP request")?;
    let finished =
        deliver_http_json_proto(&host, &mut state, crawl_id, 200, &empty_root_page_body());
    assert!(finished.tree_ready);

    // SyncRequestCrawl must refuse specifying both parentId and containerId.
    let bad_crawl = call_proto_err(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineSyncService/SyncRequestCrawl",
        &pb::SyncRequestCrawlRequest {
            parent_id: Some("p1".to_owned()),
            container_id: Some("c1".to_owned()),
            ..Default::default()
        },
    );
    assert_proto_err_tag(&bad_crawl, ErrorCode::InvalidArgument, "invalid_params");
    assert!(
        bad_crawl.message.contains("not both"),
        "expected mutual-exclusion error, got: {}",
        bad_crawl.message
    );

    // Malformed HTTP response body and invalid HTTP status both release the pending slot
    // instead of wedging sync (covering both Ok(resp) parse failure and Err(msg) decode failure).
    let _ = sync_request_crawl_proto(&host, &mut state, None, Some("c1"));
    let doc_step = sync_step_proto(&host, &mut state);
    let doc_req = doc_step
        .pending_http_request_id
        .ok_or("expected doc HTTP")?;
    let bad_body =
        deliver_http_raw_proto(&host, &mut state, doc_req, 200, b"%%%invalid%%%".to_vec());
    assert!(bad_body.pending_http_request_id.is_none());

    let _ = sync_request_crawl_proto(&host, &mut state, None, Some("c2"));
    let decode_step = sync_step_proto(&host, &mut state);
    let decode_req = decode_step
        .pending_http_request_id
        .ok_or("expected second doc HTTP")?;
    let bad_status = deliver_http_raw_proto(&host, &mut state, decode_req, 600, Vec::new());
    assert!(bad_status.pending_http_request_id.is_none());
    Ok(())
}

#[test]
fn ws_close_during_lane_backoff_preserves_both_wakeups() -> Result<(), Box<dyn std::error::Error>> {
    let (host, mut state) = setup_faulty_sync_host()?;
    let _ = sync_request_crawl_proto(&host, &mut state, None, None);
    let started = sync_step_proto(&host, &mut state);
    let _ = sync_on_ws_open_proto(&host, &mut state);
    let crawl_req_id = started
        .pending_http_request_id
        .ok_or("expected initial root crawl HTTP")?;

    // Fail root crawl HTTP 500 -> arms lane backoff; close WS at same tick -> reconnect backoff.
    let failed_http = deliver_http_raw_proto(&host, &mut state, crawl_req_id, 500, Vec::new());
    let (lane_timer_id, lane_delay) =
        find_scheduled_timer_effect(&failed_http).ok_or("expected lane backoff timer")?;
    // First lane retry backoff (2000ms) is strictly later than first WS reconnect (1000ms).
    assert_eq!(lane_delay, 2_000);

    // Closing the socket at the same tick reconciles the single timer to the earlier
    // 1000ms WS reconnect without losing the 2000ms lane backoff!
    let ws_closed = sync_on_ws_close_proto(&host, &mut state, Some(1006));
    assert!(ws_closed.effects.iter().any(|e| matches!(
        &e.effect,
        Some(pb::host_effect::Effect::CancelTimer(t)) if t.timer_id == lane_timer_id
    )));
    let (ws_timer_id, ws_delay) =
        find_scheduled_timer_effect(&ws_closed).ok_or("expected 1000ms WS reconnect timer")?;
    assert_eq!(ws_delay, 1_000);

    let fire_timer_http = |state: &mut WasmEngineState,
                           delay: u64,
                           timer_id: u64,
                           suffix: &str|
     -> Result<(pb::SyncStatus, u64), Box<dyn std::error::Error>> {
        host.inner.advance_ms(delay);
        let status = sync_on_timer_proto(&host, state, timer_id);
        let req_id = status
            .pending_http_request_id
            .ok_or_else(|| format!("expected HTTP for {suffix} on timer wakeup"))?;
        let url = &require_send_http_effect(&status).url;
        assert!(
            url.ends_with(suffix),
            "expected URL ending with {suffix}, got {url}"
        );
        Ok((status, req_id))
    };

    // Fire 1000ms WS reconnect timer -> starts WS ticket mint AND re-arms the remaining 1000ms lane wakeup!
    let (ws_fired, ticket_req) =
        fire_timer_http(&mut state, ws_delay, ws_timer_id, "/auth/ws-ticket")?;
    let (rearmed_lane_timer, remaining_lane_delay) =
        find_scheduled_timer_effect(&ws_fired).ok_or("expected re-armed lane backoff timer")?;
    assert_eq!(remaining_lane_delay, 1_000);

    let after_ticket = deliver_http_json_proto(
        &host,
        &mut state,
        ticket_req,
        200,
        &json!({ "ticket": "t-recovered-2" }),
    );
    let connecting = i32::from(pb::RealtimeState::Connecting);
    assert_eq!(after_ticket.realtime_state, connecting);

    // Advance remaining 1000ms -> re-armed lane timer MUST fire and complete the root crawl!
    let (_, crawl_retry_req) = fire_timer_http(
        &mut state,
        remaining_lane_delay,
        rearmed_lane_timer,
        "/containers/parent-lanes/query",
    )?;
    let done = deliver_http_json_proto(
        &host,
        &mut state,
        crawl_retry_req,
        200,
        &empty_root_page_body(),
    );
    assert!(done.tree_ready && done.realtime_state == connecting);
    Ok(())
}
