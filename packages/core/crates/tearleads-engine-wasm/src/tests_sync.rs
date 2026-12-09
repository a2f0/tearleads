use serde_json::{Value, json};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};

use crate::commands::dispatch_engine_command_with_state;
use crate::host_bridge::EngineHostCallbacks;
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests::test_blob_key_b64;

fn call_stateful(
    host: &NativeCallbackHost,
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
