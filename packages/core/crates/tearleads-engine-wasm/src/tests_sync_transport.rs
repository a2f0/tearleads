//! Transport failures versus refusals: losing the network mid-request must not
//! raise a sync error, and a lane's failure must be forgotten once it recovers.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_proto::engine::v1::{SyncDeliverHttpErrorRequest, SyncDeliverHttpErrorResponse};

use crate::host_bridge::EngineHostCallbacks;
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests_intent_replay_extra::{empty_parent_pages_for_request, upsert_synced_ctr};
use crate::tests_live_sync::{
    CTR_ID, DOC_ID, ORG_ID, RUNTIME_SEED, seed_synced_note, setup_authed_engine,
};
use crate::tests_live_sync_fixtures::{
    build_doc_projection_fixture, call_ok, deliver_http_json, find_http_effect,
};
use crate::tests_mutations::{ROOT_ID, upsert_root};
use crate::tests_proto_dispatch::ProtoHarness;

/// Starts a root-lane crawl and returns its status with the request in flight.
fn start_root_crawl() -> (NativeCallbackHost, WasmEngineState, Value) {
    let (host, mut state, _actor) = setup_authed_engine(false);
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    let crawl = call_ok(
        &host,
        &mut state,
        "syncRefreshRootLane",
        &json!({ "confirmRootChildListing": false }),
    );
    (host, state, crawl)
}

fn fail_transport(host: &NativeCallbackHost, state: &mut WasmEngineState, status: &Value) -> Value {
    let (request_id, _, _, _) = find_http_effect(status).expect("request in flight");
    call_ok(
        host,
        state,
        "syncDeliverHttpError",
        &json!({ "requestId": request_id, "message": "Failed to fetch" }),
    )
}

fn set_online(host: &NativeCallbackHost, state: &mut WasmEngineState, online: bool) -> Value {
    call_ok(host, state, "syncSetOnline", &json!({ "online": online }))
}

/// Drops and restores the network, answers the realtime ticket request, and
/// returns the status whose request is the lane retry.
fn reconnect_to_lane_retry(host: &NativeCallbackHost, state: &mut WasmEngineState) -> Value {
    let _ = set_online(host, state, false);
    let online = set_online(host, state, true);
    let (ticket_id, _, ticket_url, _) = find_http_effect(&online).expect("realtime ticket");
    assert!(ticket_url.ends_with("/auth/ws-ticket"), "{ticket_url}");
    let retry = deliver_http_json(host, state, ticket_id, 200, &json!({ "ticket": "ws-2" }));
    let (_, _, url, _) = find_http_effect(&retry).expect("immediate lane retry");
    assert!(url.contains("/containers/parent-lanes/query"), "{url}");
    retry
}

/// The page reports the end of a socket when the browser does, which can be after
/// the network is back and the next connection has asked for its ticket.
#[test]
fn a_late_close_of_the_old_socket_does_not_cost_the_new_connection() {
    let (host, mut state, _actor) = setup_authed_engine(false);
    let _ = set_online(&host, &mut state, false);
    let online = set_online(&host, &mut state, true);
    let (ticket_id, _, url, _) = find_http_effect(&online).expect("realtime ticket");
    assert!(url.ends_with("/auth/ws-ticket"), "{url}");

    let _ = call_ok(&host, &mut state, "syncOnWsClose", &json!({ "code": 1000 }));
    let answered = deliver_http_json(
        &host,
        &mut state,
        ticket_id,
        200,
        &json!({ "ticket": "ws-2" }),
    );
    assert_eq!(answered["realtimeState"], "connecting", "{answered}");
    let effects = answered["effects"].as_array().unwrap();
    assert!(
        effects
            .iter()
            .any(|effect| effect["type"] == "connectWebSocket"),
        "{answered}"
    );

    // The new socket's own close still counts.
    let closed = call_ok(&host, &mut state, "syncOnWsClose", &json!({ "code": 1006 }));
    assert_eq!(closed["realtimeState"], "disconnected", "{closed}");
}

/// A refused folder may be one that is not shown any more.
#[test]
fn a_refused_live_sync_makes_the_page_read_its_folders_again() {
    let (host, mut state, actor) = setup_authed_engine(true);
    let mut served = build_doc_projection_fixture(&host, ORG_ID, CTR_ID, DOC_ID, &actor).projection;
    seed_synced_note(&host, &mut state, "local-doc-1", "Hello from Alice");
    let step = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (request_id, _, url, _) = find_http_effect(&step).expect("projection query");
    assert!(
        url.ends_with("/documents/writer-projections/query"),
        "{url}"
    );

    let key = &mut served["results"][0]["projection"]["contentKeyBundle"];
    key["signedBundle"]["contentKeyCommitment"] = json!("a".repeat(64));
    key["contentKeyCommitment"] = json!("a".repeat(64));
    let refused = deliver_http_json(&host, &mut state, request_id, 200, &served);
    let incidents = call_ok(&host, &mut state, "listSecurityIncidents", &json!({}));
    assert_eq!(
        incidents["incidents"].as_array().unwrap().len(),
        1,
        "{refused}"
    );
    let effects = refused["effects"].as_array().unwrap();
    let read_again = json!({ "type": "invalidateSlices", "sliceKeys": ["containers"] });
    assert!(effects.contains(&read_again), "{refused}");
}

#[test]
fn transport_failure_is_retried_without_attention_and_clears_on_reconnect() {
    let (host, mut state, crawl) = start_root_crawl();

    let failed = fail_transport(&host, &mut state, &crawl);
    assert!(failed["primaryAttention"].is_null(), "{failed}");
    let errors = failed["lastLaneErrors"].as_object().unwrap();
    assert!(!errors.is_empty(), "the retrying lane stays visible");
    assert!(
        errors
            .values()
            .all(|e| e.as_str().unwrap().contains("Failed to fetch"))
    );

    // The lane is backing off; the network returning retries it at once.
    let resumed = reconnect_to_lane_retry(&host, &mut state);
    let (retry_id, _, _, _) = find_http_effect(&resumed).unwrap();
    let recovered = deliver_http_json(
        &host,
        &mut state,
        retry_id,
        200,
        &empty_parent_pages_for_request(&resumed),
    );
    assert!(recovered["primaryAttention"].is_null());
    assert_eq!(recovered["lastLaneErrors"], json!({}));
}

#[test]
fn refusal_outlives_a_later_transport_failure_until_the_lane_succeeds() {
    let (host, mut state, crawl) = start_root_crawl();
    let (request_id, _, _, _) = find_http_effect(&crawl).unwrap();
    let refused = deliver_http_json(
        &host,
        &mut state,
        request_id,
        400,
        &json!({ "error": "bad request" }),
    );
    assert_eq!(refused["primaryAttention"], "server_rejected");

    let retry = reconnect_to_lane_retry(&host, &mut state);
    let dropped = fail_transport(&host, &mut state, &retry);
    assert_eq!(
        dropped["primaryAttention"], "server_rejected",
        "no answer arrived to replace the refusal"
    );
}

#[test]
fn response_the_host_rejected_still_needs_attention() {
    let (host, mut state, crawl) = start_root_crawl();
    let (request_id, _, _, _) = find_http_effect(&crawl).unwrap();
    let rejected = call_ok(
        &host,
        &mut state,
        "syncDeliverHttpError",
        &json!({
            "requestId": request_id,
            "message": "response body exceeds size limit",
            "responseRejected": true,
        }),
    );
    assert_eq!(rejected["primaryAttention"], "server_rejected");
}

/// The app delivers over the protobuf service, so it must type the failure the
/// same way as the JSON command.
#[test]
fn protobuf_delivery_separates_transport_failures_from_rejected_responses() {
    for (response_rejected, attention) in [(false, None), (true, Some("server_rejected"))] {
        let (host, state, crawl) = start_root_crawl();
        let (request_id, _, _, _) = find_http_effect(&crawl).unwrap();
        let mut harness = ProtoHarness { host, state };
        let response: SyncDeliverHttpErrorResponse = harness
            .call(
                "tearleads.engine.v1.EngineSyncService/SyncDeliverHttpError",
                &SyncDeliverHttpErrorRequest {
                    request_id,
                    message: "Failed to fetch".to_owned(),
                    response_rejected,
                },
            )
            .unwrap();
        let status = response.status.unwrap();
        assert_eq!(status.primary_attention.as_deref(), attention);
        assert!(!status.last_lane_errors.is_empty());
    }
}

#[test]
fn intent_replay_transport_failure_raises_no_attention() {
    let (host, mut state, _actor) = setup_authed_engine(true);
    upsert_root(&host, &mut state);
    let _ = call_ok(
        &host,
        &mut state,
        "createChildContainer",
        &json!({
            "parentId": ROOT_ID, "organizationId": ORG_ID, "name": "Offline",
            "systemSlot": Value::Null, "runtimePeerSeed": RUNTIME_SEED,
        }),
    );
    let replay = call_ok(&host, &mut state, "syncStep", &json!({}));
    let failed = fail_transport(&host, &mut state, &replay);
    assert!(failed["primaryAttention"].is_null(), "{failed}");
    assert!(
        failed["lastLaneErrors"]
            .as_object()
            .unwrap()
            .keys()
            .any(|key| key.contains("intent")),
        "{failed}"
    );
}

#[test]
fn deleting_a_document_forgets_its_failed_lane() {
    let (host, mut state, _actor) = setup_authed_engine(false);
    let runtime = state.sync.as_mut().unwrap();
    runtime
        .engine
        .request_document_sync("loc-1".to_owned(), "doc-1".to_owned());
    let err = tearleads_engine::sync::SyncError::protocol("refused");
    runtime.engine.record_lane_failure("doc:doc-1", &err);
    runtime.engine.record_lane_failure("realtime:connect", &err);
    runtime.engine.drop_document_lanes("loc-1", Some("doc-1"));
    let status = call_ok(&host, &mut state, "syncStatus", &json!({}));
    let keys: Vec<&String> = status["lastLaneErrors"]
        .as_object()
        .unwrap()
        .keys()
        .collect();
    assert_eq!(keys, ["realtime:connect"]);
}

#[test]
fn adoption_cooldown_does_not_block_document_or_attachment_sync_lanes() {
    use tearleads_engine::sync::coordinator_lanes::SyncLaneKind;

    use crate::host_bridge::EngineHostCallbacks;
    use crate::tests_intent_replay_extra::{hydrated_child, upsert_synced_ctr};
    use crate::tests_live_sync_fixtures::{deliver_http_json, find_http_effect};
    use crate::tests_mutations::ROOT_ID;

    let (host, mut state, _actor) = setup_authed_engine(true);
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    let _folder_f = hydrated_child(&host, &mut state, "CooldownDocBarrier");

    let step = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (req, _, _, _) = find_http_effect(&step).expect("adoption query");
    let _ = deliver_http_json(
        &host,
        &mut state,
        req,
        403,
        &json!({ "code": "organization_two_factor_required", "error": "2fa required" }),
    );

    let now_ms = host.now_ms();
    let rt = state.sync.as_mut().unwrap();
    let retry_at = rt
        .earliest_adoption_retry_after()
        .expect("cooldown scheduled");
    assert!(retry_at > now_ms);

    rt.engine
        .request_document_sync("loc-doc-1".to_owned(), "srv-doc-1".to_owned());
    rt.engine
        .request_attachment_sync("loc-att-1".to_owned(), "srv-att-1".to_owned());

    // Before retry_at, BOTH DocumentSync and AttachmentSync MUST be admitted despite Delayed LocalIntents.
    let first = rt
        .engine
        .scheduler_mut()
        .admit_next(now_ms)
        .expect("document/attachment lane must admit during adoption cooldown");
    let second = rt
        .engine
        .scheduler_mut()
        .admit_next(now_ms)
        .expect("second document/attachment lane must admit during adoption cooldown");
    let kinds = [&first.kind, &second.kind];
    assert!(
        kinds
            .iter()
            .any(|k| matches!(k, SyncLaneKind::DocumentSync { .. }))
    );
    assert!(
        kinds
            .iter()
            .any(|k| matches!(k, SyncLaneKind::AttachmentSync { .. }))
    );

    rt.engine.settle_lane(&first.key, first.token);
    rt.engine.settle_lane(&second.key, second.token);
    let at_due = rt
        .engine
        .scheduler_mut()
        .admit_next(retry_at)
        .expect("LocalIntents must admit once cooldown elapses");
    assert_eq!(at_due.kind, SyncLaneKind::LocalIntents);
}

#[test]
fn transient_http_statuses_and_captive_portal_html_raise_no_attention() {
    for status in [408_u16, 429, 500, 502, 503, 504, 522] {
        let (host, mut state, crawl) = start_root_crawl();
        let (request_id, _, _, _) = find_http_effect(&crawl).unwrap();
        let failed = deliver_http_json(
            &host,
            &mut state,
            request_id,
            status,
            &json!({ "error": format!("HTTP {status}") }),
        );
        assert!(
            failed["primaryAttention"].is_null(),
            "status {status} should retry quietly: {failed}"
        );
        assert!(
            !failed["lastLaneErrors"].as_object().unwrap().is_empty(),
            "status {status} should stay recorded for retrying state"
        );
    }

    // Captive portal returning 200 text/html is treated as transient network failure.
    let (host, mut state, crawl) = start_root_crawl();
    let (request_id, _, _, _) = find_http_effect(&crawl).unwrap();
    let portal = call_ok(
        &host,
        &mut state,
        "syncDeliverHttpResponse",
        &json!({
            "requestId": request_id,
            "status": 200,
            "headers": [{ "name": "Content-Type", "value": "text/html; charset=utf-8" }],
            "bodyBase64": tearleads_core::keying::base64::encode_canonical_base64(
                b"<html><body>Captive Portal</body></html>"
            ),
        }),
    );
    assert!(portal["primaryAttention"].is_null(), "{portal}");
    assert!(!portal["lastLaneErrors"].as_object().unwrap().is_empty());
}

#[test]
fn unauthorized_sync_response_stays_quiet_without_raising_attention() {
    let (host, mut state, crawl) = start_root_crawl();
    let (request_id, _, _, _) = find_http_effect(&crawl).unwrap();
    let unauthorized = deliver_http_json(
        &host,
        &mut state,
        request_id,
        401,
        &json!({ "code": "unauthorized", "error": "session expired" }),
    );
    assert!(
        unauthorized["primaryAttention"].is_null(),
        "401 should retry quietly instead of flashing write_access_denied: {unauthorized}"
    );
    assert!(
        !unauthorized["lastLaneErrors"]
            .as_object()
            .unwrap()
            .is_empty()
    );

    // `401 session_refresh_required` hands off to SessionRenewal quietly without
    // raising `primaryAttention` (`sign_in_required` here because no device
    // enrollment is installed in `start_root_crawl`).
    let (host2, mut state2, crawl2) = start_root_crawl();
    let (req2, _, _, _) = find_http_effect(&crawl2).unwrap();
    let refresh = deliver_http_json(
        &host2,
        &mut state2,
        req2,
        401,
        &json!({ "code": "session_refresh_required", "error": "session expired" }),
    );
    assert!(refresh["primaryAttention"].is_null(), "{refresh}");
    assert_eq!(refresh["sessionStanding"], "sign_in_required");
}

#[test]
fn global_sync_now_clears_all_lane_and_ws_backoffs() {
    let (host, mut state, _actor) = setup_authed_engine(true);
    upsert_root(&host, &mut state);
    let _ = call_ok(
        &host,
        &mut state,
        "createChildContainer",
        &json!({
            "parentId": ROOT_ID, "organizationId": ORG_ID, "name": "Offline",
            "systemSlot": Value::Null, "runtimePeerSeed": RUNTIME_SEED,
        }),
    );
    // Drop and restore online to start ws-ticket + queued lanes, then fail all
    // of them so both WS reconnect and every lane (including struct:intents) are
    // in backoff.
    let _ = set_online(&host, &mut state, false);
    let mut status = set_online(&host, &mut state, true);
    let mut failed_urls = Vec::new();
    while let Some((_, _, url, _)) = find_http_effect(&status) {
        failed_urls.push(url);
        status = fail_transport(&host, &mut state, &status);
    }
    assert!(
        failed_urls.iter().any(|u| u.ends_with("/auth/ws-ticket")),
        "expected ws-ticket failure, got {failed_urls:?}"
    );
    assert!(
        failed_urls
            .iter()
            .any(|u| u.contains("/containers/writer-projections/query")),
        "expected struct:intents failure, got {failed_urls:?}"
    );
    let idle = call_ok(&host, &mut state, "syncStep", &json!({}));
    assert!(
        find_http_effect(&idle).is_none(),
        "both ws and failed lanes should remain in backoff before syncNow: {idle}"
    );

    // Automated syncRequestCrawl (resetBackoff omitted / false) must NOT defeat
    // WS reconnect or unrelated failed-lane backoffs (such as struct:intents).
    let _ = call_ok(&host, &mut state, "syncRequestCrawl", &json!({}));
    let after_auto = call_ok(&host, &mut state, "syncStep", &json!({}));
    if let Some((_, _, url, _)) = find_http_effect(&after_auto) {
        assert!(
            !url.ends_with("/auth/ws-ticket")
                && !url.contains("/containers/writer-projections/query"),
            "default syncRequestCrawl should not clear WS or intent backoff, got {url}"
        );
        let _ = fail_transport(&host, &mut state, &after_auto);
    }

    // Calling syncRequestCrawl with resetBackoff: true (explicit user retry)
    // must clear WS reconnect backoff and all failed lane backoffs immediately.
    let crawl = call_ok(
        &host,
        &mut state,
        "syncRequestCrawl",
        &json!({ "resetBackoff": true }),
    );
    let woken = if find_http_effect(&crawl).is_some() {
        crawl
    } else {
        call_ok(&host, &mut state, "syncStep", &json!({}))
    };
    let (ticket_id, _, woken_url, _) =
        find_http_effect(&woken).expect("WS ticket retried immediately");
    assert!(woken_url.ends_with("/auth/ws-ticket"), "{woken_url}");
    let after_ticket = deliver_http_json(
        &host,
        &mut state,
        ticket_id,
        200,
        &json!({ "ticket": "ws-recovered" }),
    );
    let (_, _, lane_url, _) =
        find_http_effect(&after_ticket).expect("backed-off lane retried immediately");
    assert!(
        lane_url.contains("/containers/"),
        "expected backed-off lane retried immediately, got {lane_url}"
    );
    // Confirm every failed lane's backoff was cleared (no future backoff deadline).
    assert!(
        state
            .sync
            .as_ref()
            .unwrap()
            .engine
            .scheduler()
            .next_wakeup_ms()
            .unwrap_or(0)
            <= host.now_ms(),
        "syncNow should have cleared every lane backoff"
    );
}
