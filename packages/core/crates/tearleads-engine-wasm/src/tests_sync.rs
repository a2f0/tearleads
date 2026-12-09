use std::cell::Cell;

use serde_json::{Value, json};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};

use crate::commands::dispatch_engine_command_with_state;
use crate::host_bridge::EngineHostCallbacks;
use crate::session_state::WasmEngineState;
use crate::test_host::{FaultySqlHost, NativeCallbackHost};
use crate::tests::test_blob_key_b64;

fn call_stateful<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    method: &str,
    params: &Value,
) -> Result<Value, String> {
    let req = serde_json::to_vec(&json!({ "method": method, "params": params }))
        .map_err(|e| e.to_string())?;
    let resp_bytes = dispatch_engine_command_with_state(host, state, &req);
    let parsed: Value = serde_json::from_slice(&resp_bytes).map_err(|e| e.to_string())?;
    if parsed["ok"] == true {
        Ok(parsed["result"].clone())
    } else {
        Err(format!(
            "[{}] {}",
            parsed["code"].as_str().unwrap_or("unknown"),
            parsed["message"].as_str().unwrap_or("failed")
        ))
    }
}

fn json_http_ok(body: &Value) -> Value {
    let bytes = serde_json::to_vec(body).unwrap_or_default();
    json!({
        "status": 200,
        "headers": [{ "name": "content-type", "value": "application/json" }],
        "bodyBase64": encode_canonical_base64(&bytes),
    })
}

#[test]
fn installed_blob_key_avoids_per_call_key_params_and_clears_on_clear_session()
-> Result<(), Box<dyn std::error::Error>> {
    let host = NativeCallbackHost::open_memory()?;
    let mut state = WasmEngineState::new();
    let _ = call_stateful(&host, &mut state, "migrateSchema", &json!({}))?;
    let _ = call_stateful(
        &host,
        &mut state,
        "installBlobKey",
        &json!({
            "blobKeyBase64": test_blob_key_b64(),
            "blobNamespace": "ns-installed",
        }),
    )?;

    let secret = b"installed-session-key-secret-blob";
    let _ = call_stateful(
        &host,
        &mut state,
        "writeBlob",
        &json!({
            "storageKey": "k-installed",
            "dataBase64": encode_canonical_base64(secret),
        }),
    )?;
    let read = call_stateful(
        &host,
        &mut state,
        "readBlob",
        &json!({ "storageKey": "k-installed" }),
    )?;
    assert_eq!(
        decode_canonical_base64(read["dataBase64"].as_str().unwrap_or("")).as_deref(),
        Some(secret.as_slice())
    );

    let _ = call_stateful(&host, &mut state, "clearSession", &json!({}))?;
    assert!(
        call_stateful(
            &host,
            &mut state,
            "readBlob",
            &json!({ "storageKey": "k-installed" }),
        )
        .is_err()
    );
    Ok(())
}

fn setup_connected_sync_host()
-> Result<(NativeCallbackHost, WasmEngineState, u64), Box<dyn std::error::Error>> {
    let host = NativeCallbackHost::open_memory()?;
    let mut state = WasmEngineState::new();
    let _ = call_stateful(&host, &mut state, "migrateSchema", &json!({}))?;

    let init = call_stateful(
        &host,
        &mut state,
        "syncInit",
        &json!({
            "apiOrigin": "https://api.tearleads.com",
            "appKind": "documents",
            "userId": "user-1",
            "deviceId": "dev-1",
        }),
    )?;
    assert_eq!(init["lifecycle"], "active");
    assert_eq!(init["authenticated"], false);

    // Install session with no loginWsTicket so syncStep emits POST /auth/ws-ticket.
    let _ = call_stateful(
        &host,
        &mut state,
        "syncSetSession",
        &json!({
            "userId": "user-1",
            "token": "bearer-tok-1",
            "issuedAtMs": host.now_ms(),
        }),
    )?;
    let _ = call_stateful(&host, &mut state, "syncRequestCrawl", &json!({}))?;

    let step1 = call_stateful(&host, &mut state, "syncStep", &json!({}))?;
    let ticket_req = &step1["effects"][0];
    assert_eq!(ticket_req["type"], "sendHttp");
    assert_eq!(
        ticket_req["url"],
        "https://api.tearleads.com/auth/ws-ticket"
    );
    let ticket_req_id = ticket_req["requestId"].as_u64().unwrap_or(0);
    assert!(ticket_req_id > 0);

    // Stale HTTP response ID is ignored cleanly without clearing pending request.
    let stale_ignored = call_stateful(
        &host,
        &mut state,
        "syncDeliverHttpResponse",
        &json!({ "requestId": 9999, "status": 500, "headers": [], "bodyBase64": "" }),
    )?;
    assert_eq!(stale_ignored["pendingHttpRequestId"], ticket_req_id);

    // Deliver ticket -> emits ConnectWebSocket AND starts queued root parent-lane crawl.
    let mut ticket_resp = json_http_ok(&json!({ "ticket": "ws-ticket-abc" }));
    ticket_resp["requestId"] = json!(ticket_req_id);
    let step2 = call_stateful(&host, &mut state, "syncDeliverHttpResponse", &ticket_resp)?;
    assert_eq!(step2["realtimeState"], "connecting");
    let effects2 = step2["effects"]
        .as_array()
        .ok_or("expected effects array")?;
    assert!(effects2.iter().any(|e| {
        e["type"] == "connectWebSocket"
            && e["url"] == "wss://api.tearleads.com/events?ticket=ws-ticket-abc"
    }));
    let crawl_req = effects2
        .iter()
        .find(|e| e["type"] == "sendHttp")
        .ok_or("expected parent-lane crawl sendHttp")?;
    assert_eq!(
        crawl_req["url"],
        "https://api.tearleads.com/containers/parent-lanes/query"
    );
    let crawl_req_id = crawl_req["requestId"].as_u64().unwrap_or(0);

    // Socket opens before tree hydration -> enters awaiting_tree without declaring yet.
    let ws_open = call_stateful(&host, &mut state, "syncOnWsOpen", &json!({}))?;
    assert_eq!(ws_open["realtimeState"], "awaiting_tree");
    Ok((host, state, crawl_req_id))
}

#[test]
fn step_driven_sync_drives_ws_ticket_paginated_crawl_ack_reconnect_and_logout()
-> Result<(), Box<dyn std::error::Error>> {
    let (host, mut state, crawl_req_id) = setup_connected_sync_host()?;

    // Deliver page 1 (hasMore: true) -> emits page 2 sendHttp + InvalidateSlices.
    let mut page1 = json_http_ok(&json!({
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
    }));
    page1["requestId"] = json!(crawl_req_id);
    let step3 = call_stateful(&host, &mut state, "syncDeliverHttpResponse", &page1)?;
    let effects3 = step3["effects"].as_array().ok_or("expected effects3")?;
    assert!(effects3.iter().any(|e| e["type"] == "invalidateSlices"));
    let page2_req_id = effects3
        .iter()
        .find(|e| e["type"] == "sendHttp")
        .and_then(|e| e["requestId"].as_u64())
        .ok_or("expected page 2 sendHttp")?;

    // Deliver page 2 (hasMore: false) -> marks treeReady, emits known_containers WS frame!
    let mut page2 = json_http_ok(&json!({
        "results": [{
            "laneId": "root",
            "page": {
                "items": [],
                "tombstones": [],
                "hasMore": false,
                "nextWatermark": { "id": "ctr-1", "updatedAt": "2026-04-01T00:00:01.000Z" }
            }
        }]
    }));
    page2["requestId"] = json!(page2_req_id);
    let step4 = call_stateful(&host, &mut state, "syncDeliverHttpResponse", &page2)?;
    assert_eq!(step4["treeReady"], true);
    assert_eq!(step4["realtimeState"], "declaring_initial");
    let effects4 = step4["effects"].as_array().ok_or("expected effects4")?;
    let decl_text = effects4
        .iter()
        .find(|e| e["type"] == "sendWebSocket")
        .and_then(|e| e["text"].as_str())
        .ok_or("expected known_containers sendWebSocket")?;
    let decl_json: Value = serde_json::from_str(decl_text)?;
    assert_eq!(decl_json["type"], "known_containers");
    let decl_id = decl_json["declarationId"].as_str().unwrap_or("");

    // Acknowledge declaration -> realtimeState transitions to acknowledged!
    let ack = call_stateful(
        &host,
        &mut state,
        "syncOnWsFrame",
        &json!({
            "text": serde_json::to_string(&json!({
                "type": "known_containers_ack",
                "declarationId": decl_id,
                "containerIds": ["ctr-1"],
            }))?
        }),
    )?;
    assert_eq!(ack["realtimeState"], "acknowledged");

    // Socket closes -> schedules reconnect backoff timer; stale timer is ignored.
    let closed = call_stateful(&host, &mut state, "syncOnWsClose", &json!({ "code": 1006 }))?;
    assert_eq!(closed["realtimeState"], "disconnected");
    let timer_id = closed["effects"]
        .as_array()
        .and_then(|a| a.iter().find(|e| e["type"] == "scheduleTimer"))
        .and_then(|e| e["timerId"].as_u64())
        .ok_or("expected reconnect scheduleTimer")?;
    let stale_timer = call_stateful(
        &host,
        &mut state,
        "syncOnTimer",
        &json!({ "timerId": 9999 }),
    )?;
    assert_eq!(stale_timer["effects"].as_array().map(Vec::len), Some(0));
    assert!(timer_id > 0);

    // Logout cancels timer, closes WS, emits POST /auth/logout, and enters logged_out permanently.
    let logged_out = call_stateful(&host, &mut state, "syncLogout", &json!({}))?;
    assert_eq!(logged_out["lifecycle"], "logged_out");
    let out_effects = logged_out["effects"]
        .as_array()
        .ok_or("expected logout effects")?;
    assert!(
        out_effects
            .iter()
            .any(|e| e["type"] == "cancelTimer" && e["timerId"] == timer_id)
    );
    assert!(out_effects.iter().any(|e| e["type"] == "closeWebSocket"));
    assert!(out_effects.iter().any(|e| {
        e["type"] == "sendHttp" && e["url"] == "https://api.tearleads.com/auth/logout"
    }));
    Ok(())
}

fn setup_faulty_sync_host() -> Result<(FaultySqlHost, WasmEngineState), Box<dyn std::error::Error>>
{
    let host = FaultySqlHost {
        inner: NativeCallbackHost::open_memory()?,
        fail_matching: Cell::new(None),
    };
    let mut state = WasmEngineState::new();
    let _ = call_stateful(&host, &mut state, "migrateSchema", &json!({}))?;
    let _ = call_stateful(
        &host,
        &mut state,
        "syncInit",
        &json!({
            "apiOrigin": "https://api.tearleads.com",
            "userId": "user-fault",
            "deviceId": "dev-fault",
        }),
    )?;
    let _ = call_stateful(
        &host,
        &mut state,
        "syncSetSession",
        &json!({
            "userId": "user-fault",
            "token": "tok-fault",
            "issuedAtMs": host.now_ms(),
            "loginWsTicket": { "ticket": "t-fault", "issuedAtMs": host.now_ms() },
        }),
    )?;
    Ok((host, state))
}

fn find_scheduled_timer(status: &Value) -> Option<(u64, u64)> {
    status["effects"]
        .as_array()?
        .iter()
        .find(|e| e["type"] == "scheduleTimer")
        .and_then(|e| Some((e["timerId"].as_u64()?, e["delayMs"].as_u64()?)))
}

fn empty_root_page() -> Value {
    json_http_ok(&json!({
        "results": [{
            "laneId": "root",
            "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": null }
        }]
    }))
}

#[test]
fn admitted_lane_settles_and_retries_after_storage_error() -> Result<(), Box<dyn std::error::Error>>
{
    let (host, mut state) = setup_faulty_sync_host()?;
    host.fail_matching.set(Some("container_sync_watermarks"));
    let _ = call_stateful(&host, &mut state, "syncRequestCrawl", &json!({}))?;
    let faulted = call_stateful(&host, &mut state, "syncStep", &json!({}))?;
    assert!(faulted["pendingHttpRequestId"].is_null());
    assert!(faulted["primaryAttention"].is_string());
    let (fault_timer_id, _) =
        find_scheduled_timer(&faulted).ok_or("expected backoff timer after storage fault")?;

    let _ = call_stateful(&host, &mut state, "syncOnWsOpen", &json!({}))?;
    host.fail_matching.set(None);
    host.inner.advance_ms(60_000);
    let retried = call_stateful(
        &host,
        &mut state,
        "syncOnTimer",
        &json!({ "timerId": fault_timer_id }),
    )?;
    let crawl_id = retried["pendingHttpRequestId"]
        .as_u64()
        .ok_or("expected retried root crawl HTTP request")?;
    let mut ok_crawl = empty_root_page();
    ok_crawl["requestId"] = json!(crawl_id);
    let finished = call_stateful(&host, &mut state, "syncDeliverHttpResponse", &ok_crawl)?;
    assert_eq!(finished["treeReady"], true);

    // syncRequestCrawl must refuse specifying both parentId and containerId.
    assert!(
        call_stateful(
            &host,
            &mut state,
            "syncRequestCrawl",
            &json!({ "parentId": "p1", "containerId": "c1" }),
        )
        .is_err()
    );
    // Malformed HTTP response decode still releases the pending HTTP slot instead of wedging sync.
    let _ = call_stateful(
        &host,
        &mut state,
        "syncRequestCrawl",
        &json!({ "containerId": "c1" }),
    )?;
    let doc_step = call_stateful(&host, &mut state, "syncStep", &json!({}))?;
    let doc_req = doc_step["pendingHttpRequestId"]
        .as_u64()
        .ok_or("expected doc HTTP")?;
    let bad_decode = call_stateful(
        &host,
        &mut state,
        "syncDeliverHttpResponse",
        &json!({ "requestId": doc_req, "status": 200, "headers": [], "bodyBase64": "%%%invalid%%%" }),
    )?;
    assert!(bad_decode["pendingHttpRequestId"].is_null());
    Ok(())
}

#[test]
fn ws_close_during_lane_backoff_preserves_both_wakeups() -> Result<(), Box<dyn std::error::Error>> {
    let (host, mut state) = setup_faulty_sync_host()?;
    let _ = call_stateful(&host, &mut state, "syncRequestCrawl", &json!({}))?;
    let started = call_stateful(&host, &mut state, "syncStep", &json!({}))?;
    let _ = call_stateful(&host, &mut state, "syncOnWsOpen", &json!({}))?;
    let crawl_req_id = started["pendingHttpRequestId"]
        .as_u64()
        .ok_or("expected initial root crawl HTTP")?;

    // Fail root crawl HTTP 500 -> arms lane backoff; close WS at same tick -> reconnect backoff.
    let failed_http = call_stateful(
        &host,
        &mut state,
        "syncDeliverHttpResponse",
        &json!({ "requestId": crawl_req_id, "status": 500, "headers": [], "bodyBase64": "" }),
    )?;
    let (lane_timer_id, lane_delay) =
        find_scheduled_timer(&failed_http).ok_or("expected lane backoff timer")?;
    // First lane retry backoff (2000ms) is strictly later than first WS reconnect (1000ms).
    assert_eq!(lane_delay, 2_000);

    // Closing the socket at the same tick reconciles the single timer to the earlier
    // 1000ms WS reconnect without losing the 2000ms lane backoff!
    let ws_closed = call_stateful(&host, &mut state, "syncOnWsClose", &json!({ "code": 1006 }))?;
    let ws_closed_effects = ws_closed["effects"].as_array().ok_or("expected effects")?;
    assert!(
        ws_closed_effects
            .iter()
            .any(|e| e["type"] == "cancelTimer" && e["timerId"] == lane_timer_id)
    );
    let (ws_timer_id, ws_delay) =
        find_scheduled_timer(&ws_closed).ok_or("expected 1000ms WS reconnect timer")?;
    assert_eq!(ws_delay, 1_000);

    // Fire 1000ms WS reconnect timer -> starts WS ticket mint AND re-arms the remaining 1000ms lane wakeup!
    host.inner.advance_ms(ws_delay);
    let ws_fired = call_stateful(
        &host,
        &mut state,
        "syncOnTimer",
        &json!({ "timerId": ws_timer_id }),
    )?;
    let ticket_req = ws_fired["pendingHttpRequestId"]
        .as_u64()
        .ok_or("expected WS ticket mint HTTP on first timer")?;
    assert!(ws_fired["effects"].to_string().contains("/auth/ws-ticket"));
    let (rearmed_lane_timer, remaining_lane_delay) =
        find_scheduled_timer(&ws_fired).ok_or("expected re-armed lane backoff timer")?;
    assert_eq!(remaining_lane_delay, 1_000);

    let mut ticket_resp = json_http_ok(&json!({ "ticket": "t-recovered-2" }));
    ticket_resp["requestId"] = json!(ticket_req);
    let after_ticket = call_stateful(&host, &mut state, "syncDeliverHttpResponse", &ticket_resp)?;
    assert_eq!(after_ticket["realtimeState"], "connecting");

    // Advance remaining 1000ms -> re-armed lane timer MUST fire and complete the root crawl!
    host.inner.advance_ms(remaining_lane_delay);
    let lane_fired = call_stateful(
        &host,
        &mut state,
        "syncOnTimer",
        &json!({ "timerId": rearmed_lane_timer }),
    )?;
    let crawl_retry_req = lane_fired["pendingHttpRequestId"]
        .as_u64()
        .ok_or("expected root lane retry HTTP on second timer")?;
    assert!(
        lane_fired["effects"]
            .to_string()
            .contains("/containers/parent-lanes/query")
    );
    let mut ok_crawl = empty_root_page();
    ok_crawl["requestId"] = json!(crawl_retry_req);
    let done = call_stateful(&host, &mut state, "syncDeliverHttpResponse", &ok_crawl)?;
    assert_eq!(done["treeReady"], true);
    assert_eq!(done["realtimeState"], "connecting");
    Ok(())
}
