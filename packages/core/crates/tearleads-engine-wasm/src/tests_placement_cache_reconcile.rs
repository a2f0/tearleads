//! Tests for `document.placement` projection-cache snapshotting, eviction,
//! parked-intent reconciliation, and owed document-lane recovery.

use serde_json::json;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::documents::record_document_create_target;
use tearleads_client::repos::intents::LocalIntentSyncStatus;
use tearleads_client::repos::watermarks::{
    ContainerSyncLane, ContainerSyncWatermark, DocumentLaneRevalidation,
    request_document_lane_revalidations, save_container_sync_watermark,
};
use tearleads_engine::auth::derive_stable_document_id;

use crate::WasmEngineState;
use crate::host_bridge::HostStoragePort;
use crate::test_host::NativeCallbackHost;
use crate::tests_intent_replay_extra::{first_http_body_utf8, upsert_synced_ctr};
use crate::tests_intent_replay_holds::{
    MOVE_DOC_ID, MOVE_F1, MOVE_F2, MOVE_F3, assert_doc_placed_in, assert_no_placement_intent,
    deliver_container_batch, placement_intent_targets, relink_move,
    setup_placement_doc_and_folders, start_move_f1_to,
};
use crate::tests_live_sync::{ORG_ID, RUNTIME_SEED, setup_authed_engine};
use crate::tests_live_sync_fixtures::{
    DocProjectionFixture, call_ok, deliver_http_json, find_http_effect,
};
use crate::tests_mutations::ROOT_ID;
use crate::tests_root_membership_sweep::has_slice;

fn set_doc_access_hash(host: &NativeCallbackHost, doc_id: &str, hash: &str) {
    let mut storage = HostStoragePort::new(host);
    let _ = storage
        .exec(&SqlQuery {
            sql: r#"UPDATE "documents" SET access_state_hash = ?1, access_epoch = 1 WHERE document_id = ?2"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(hash.to_owned()),
                SqlValue::Text(doc_id.to_owned()),
            ],
        })
        .unwrap();
}

/// Warms the verified doc projection cache for `MOVE_DOC_ID` at F1, then queues F1 -> F2.
fn setup_warm_cache_move_f1_to_f2(
    target_meta_doc_id: &str,
) -> (
    NativeCallbackHost,
    WasmEngineState,
    DocProjectionFixture,
    DocProjectionFixture,
) {
    let (host, mut state, doc_fix, f2_fix, r2) =
        start_move_f1_to(MOVE_F3, MOVE_F2, target_meta_doc_id);
    let _ = deliver_http_json(&host, &mut state, r2, 403, &json!({ "error": "denied" }));
    assert_doc_placed_in(&host, MOVE_DOC_ID, MOVE_F1, LocalIntentSyncStatus::Denied);

    let moved = relink_move(&host, &mut state, MOVE_F1, MOVE_F2);
    assert_eq!(moved["intentEnqueued"], json!(true));
    (host, state, doc_fix, f2_fix)
}

#[test]
fn warm_cache_move_does_not_diverge_when_doc_hash_updates_mid_flight() {
    let (host, mut state, doc_fix, f2_fix) =
        setup_warm_cache_move_f1_to_f2("30000000-0000-4000-8000-000000000071");

    // Warm, fresh cache goes straight to F2's container projection.
    let s1 = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (r1, _, url1, _) = find_http_effect(&s1).expect("f2 ctr proj");
    assert!(url1.contains("/containers/writer-projections/query"));
    let s2 = deliver_container_batch(&host, &mut state, r1, &f2_fix, MOVE_F2);
    let (r2, _, url2, _) = find_http_effect(&s2).expect("POST /link");
    assert!(url2.contains("/link"));

    // Update access_state_hash mid-flight; tape replay must not diverge.
    set_doc_access_hash(&host, MOVE_DOC_ID, "newer-hash-landed-mid-flight");
    let s3 = deliver_http_json(&host, &mut state, r2, 200, &json!({ "ok": true }));
    let (r3, _, url3, _) = find_http_effect(&s3).expect("F1 proj without divergence");
    assert!(url3.contains("/containers/writer-projections/query"));
    let s4 = deliver_container_batch(&host, &mut state, r3, &doc_fix, MOVE_F1);
    let (r4, _, url4, _) = find_http_effect(&s4).expect("POST /unlink");
    assert!(url4.contains("/unlink"));
    let s5 = deliver_http_json(&host, &mut state, r4, 200, &json!({ "ok": true }));
    assert!(s5["pendingHttpRequestId"].is_null());
    assert_no_placement_intent(&host, MOVE_DOC_ID);
}

#[test]
fn stale_cache_evicts_before_403_and_unreconciled_park_survives_noop_relink() {
    let (host, mut state, _, _) =
        setup_warm_cache_move_f1_to_f2("30000000-0000-4000-8000-000000000072");

    // Stale access_state_hash evicts warm cache before dispatch.
    set_doc_access_hash(&host, MOVE_DOC_ID, "newer-peer-move-hash");
    let s1 = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (r1, _, url1, _) = find_http_effect(&s1).expect("doc proj refetch");
    assert!(url1.contains("/documents/writer-projections/query"));

    // 403 parks unreconciled, keeps targets, and requests recovery revalidation.
    let s2 = deliver_http_json(&host, &mut state, r1, 403, &json!({ "error": "denied" }));
    let (_, _, reval_url, _) = find_http_effect(&s2).expect("recovery revalidation crawl");
    assert!(reval_url.contains("/containers/documents/query"));
    assert_doc_placed_in(&host, MOVE_DOC_ID, MOVE_F2, LocalIntentSyncStatus::Denied);
    assert!(
        !placement_intent_targets(&host, MOVE_DOC_ID).is_empty(),
        "unreconciled parked intent keeps targets"
    );

    // No-op relink to optimistic folder preserves unreconciled parked intent.
    let noop = call_ok(
        &host,
        &mut state,
        "relinkDocument",
        &json!({ "localId": "doc-pl", "targetContainerId": MOVE_F2, "addContainerIds": [MOVE_F2] }),
    );
    assert_eq!(noop["changed"], json!(false));
    assert_eq!(noop["intentEnqueued"], json!(false));
    assert_doc_placed_in(&host, MOVE_DOC_ID, MOVE_F2, LocalIntentSyncStatus::Denied);
}

#[test]
fn canceling_pending_placement_move_wakes_owed_document_lane_revalidation() {
    let (host, mut state, _, _) = setup_placement_doc_and_folders(
        &[(MOVE_F1, "F1"), (MOVE_F2, "F2"), (MOVE_F3, "F3")],
        MOVE_DOC_ID,
        MOVE_F1,
        &json!({ "localId": "doc-pl", "targetContainerId": MOVE_F2, "addContainerIds": [MOVE_F2], "removeContainerIds": [MOVE_F1] }),
        MOVE_F2,
        "30000000-0000-4000-8000-000000000073",
    );
    {
        let mut storage = HostStoragePort::new(&host);
        request_document_lane_revalidations(
            &mut storage,
            &[DocumentLaneRevalidation {
                container_id: MOVE_F3.to_owned(),
                revision: "placement-skip:test".to_owned(),
                requested_at: "2026-06-01T00:00:05.000Z".to_owned(),
            }],
        )
        .unwrap();
    }

    // Cancel the pending F1 -> F2 move before replay; no intent remains, and the owed
    // document-lane revalidation for F3 must be queued immediately.
    let cancel = relink_move(&host, &mut state, MOVE_F2, MOVE_F1);
    assert_eq!(cancel["changed"], json!(true));
    assert_eq!(cancel["intentEnqueued"], json!(false));

    let s1 = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (_, _, url1, _) = find_http_effect(&s1).expect("owed document lane crawl");
    assert!(
        url1.contains("/containers/documents/query"),
        "expected owed document lane crawl after move cancel, got {url1}"
    );
    let body = first_http_body_utf8(&s1);
    assert!(
        body.contains(MOVE_F3),
        "expected owed container {MOVE_F3} in query body, got {body}"
    );
}

fn assert_mid_flight_document_link_eviction_skips_reconcile(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    pending_rid: u64,
) {
    let ws_res = call_ok(
        host,
        state,
        "syncOnWsFrame",
        &json!({
            "text": serde_json::to_string(&json!({
                "type": "document_mutation_created",
                "documentId": MOVE_DOC_ID,
                "containerIds": [MOVE_F3],
                "eventType": "document.link",
            }))
            .unwrap()
        }),
    );
    let (_, _, ws_url, _) =
        find_http_effect(&ws_res).expect("F3 reconcile crawl from document.link");
    assert!(
        ws_url.contains("/containers/documents/query"),
        "url={ws_url}"
    );

    // F2 returns 403 -> parks Denied WITHOUT reconciling to the pre-eviction projection,
    // and MUST NOT leave either verified or prefetched caches populated on commit.
    let _ = deliver_http_json(host, state, pending_rid, 403, &json!({ "error": "denied" }));
    assert_doc_placed_in(host, MOVE_DOC_ID, MOVE_F2, LocalIntentSyncStatus::Denied);
    let exec = state.sync.as_ref().unwrap().executor.as_ref().unwrap();
    assert_eq!(exec.cached_verified_doc_projection(MOVE_DOC_ID), None);
    assert!(!exec.has_prefetched_doc_projection(MOVE_DOC_ID));
}

#[test]
fn realtime_eviction_during_move_replay_is_not_re_primed_on_park() {
    let (host, mut state, _, _) =
        setup_warm_cache_move_f1_to_f2("30000000-0000-4000-8000-000000000074");

    // Warm cache starts replay directly at F2's container projection query.
    let s1 = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (r1, _, url1, _) = find_http_effect(&s1).expect("f2 ctr proj");
    assert!(url1.contains("/containers/writer-projections/query"));
    assert_mid_flight_document_link_eviction_skips_reconcile(&host, &mut state, r1);
}

#[test]
fn cold_cache_realtime_eviction_during_move_replay_does_not_reconcile_or_reprime() {
    let (host, mut state, _, _, r2) =
        start_move_f1_to(MOVE_F2, MOVE_F2, "30000000-0000-4000-8000-000000000075");
    assert_mid_flight_document_link_eviction_skips_reconcile(&host, &mut state, r2);
}

fn make_f1_doc_lane_page(
    doc_id: &str,
    hash: &str,
    update_count: u64,
    has_more: bool,
) -> serde_json::Value {
    json!({
        "results": [{
            "laneId": format!("docs:{MOVE_F1}"),
            "page": {
                "items": [{
                    "id": doc_id,
                    "linkedContainerIds": [MOVE_F1],
                    "currentAccessEpoch": 1,
                    "currentAccessStateHash": hash,
                    "effectiveAccessLevel": "admin",
                    "updateCount": update_count,
                    "createdAt": "2026-06-01T00:00:01.000Z",
                    "updatedAt": "2026-06-01T00:00:02.000Z"
                }],
                "tombstones": [],
                "hasMore": has_more,
                "nextWatermark": { "updatedAt": "2026-06-01T00:00:02.000Z", "id": doc_id }
            }
        }]
    })
}

fn start_pending_doc_crawl_page(
    local_id: &str,
    save_container: &str,
    text: &str,
    create_targets: &[&str],
    hash: &str,
    update_count: u64,
    has_more: bool,
) -> (
    NativeCallbackHost,
    WasmEngineState,
    String,
    serde_json::Value,
) {
    let (host, mut state, _) = setup_authed_engine(true);
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    for (cid, name) in [(MOVE_F1, "F1"), (MOVE_F2, "F2"), (MOVE_F3, "F3")] {
        upsert_synced_ctr(&host, &mut state, cid, Some(ROOT_ID), name, None);
    }
    let saved_sync = state.sync.take();
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({ "localId": local_id, "containerId": save_container, "organizationId": ORG_ID, "runtimePeerSeed": RUNTIME_SEED, "text": text }),
    );
    state.sync = saved_sync;
    {
        let mut storage = HostStoragePort::new(&host);
        for target in create_targets {
            record_document_create_target(&mut storage, "documents", local_id, target).unwrap();
        }
    }
    let srv_id = derive_stable_document_id(local_id);
    state
        .sync
        .as_mut()
        .unwrap()
        .engine
        .request_document_lane_crawl(MOVE_F1.to_owned());
    let s1 = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (r1, _, url1, _) = find_http_effect(&s1).expect("doc lane page 1");
    assert!(url1.contains("/containers/documents/query"), "url={url1}");
    let page = make_f1_doc_lane_page(&srv_id, hash, update_count, has_more);
    let s2 = deliver_http_json(&host, &mut state, r1, 200, &page);
    assert!(has_slice(&s2, "contacts"));
    (host, state, srv_id, s2)
}

#[test]
fn page_one_deferred_create_retry_still_wakes_replay_when_page_two_fails() {
    // Page 1 lists the multi-target doc with hasMore=true -> defers create retry and wakes replay.
    let (host, mut state, _, s2) = start_pending_doc_crawl_page(
        "local-deferred-p1",
        MOVE_F3,
        "Deferred",
        &[MOVE_F1, MOVE_F2],
        "mh-p1",
        1,
        true,
    );
    let (r2, _, url2, _) = find_http_effect(&s2).expect("doc lane page 2");
    assert!(url2.contains("/containers/documents/query"), "url={url2}");

    // Page 2 fails with 500; LocalIntents replay requested on page 1 MUST still run next!
    let s3 = deliver_http_json(&host, &mut state, r2, 500, &json!({ "error": "boom" }));
    let (_, _, url3, _) = find_http_effect(&s3)
        .unwrap_or_else(|| panic!("expected LocalIntents create retry after page-2 failure: {s3}"));
    assert!(
        url3.contains("/containers/writer-projections/query"),
        "expected container projection fetch for create retry, got {url3}"
    );
    let body3 = first_http_body_utf8(&s3);
    assert!(
        body3.contains(MOVE_F3),
        "expected retry to target {MOVE_F3}, got {body3}"
    );
}

#[test]
fn seedless_discovery_adoption_move_wakes_local_intents_replay() {
    // Seedless document (updateCount = 0) is adopted on discovery and queues a move F1 -> F2;
    // even with updateCount == 0, wake_local_intents must wake LocalIntents immediately.
    let (_, _, _, s2) = start_pending_doc_crawl_page(
        "local-seedless-adopt",
        MOVE_F2,
        "",
        &[MOVE_F1],
        "mh-seedless",
        0,
        false,
    );
    let (_, _, url2, _) = find_http_effect(&s2).unwrap_or_else(|| {
        panic!("expected LocalIntents move replay after seedless adoption: {s2}")
    });
    assert!(
        url2.contains("/documents/writer-projections/query"),
        "expected placement move replay doc projection fetch, got {url2}"
    );
}

fn deliver_ws_during_move_403(
    meta_id: &str,
    ws_event: &serde_json::Value,
    expected_container: &str,
) -> (NativeCallbackHost, WasmEngineState, serde_json::Value) {
    let (host, mut state, _, _, r2) = start_move_f1_to(MOVE_F2, MOVE_F2, meta_id);
    let _ = call_ok(
        &host,
        &mut state,
        "syncOnWsFrame",
        &json!({ "text": serde_json::to_string(ws_event).unwrap() }),
    );
    let park_res = deliver_http_json(&host, &mut state, r2, 403, &json!({ "error": "denied" }));
    assert_doc_placed_in(
        &host,
        MOVE_DOC_ID,
        expected_container,
        LocalIntentSyncStatus::Denied,
    );
    (host, state, park_res)
}

#[test]
fn unrelated_doc_and_target_revoke_events_mid_replay_still_reconcile_immediately() {
    // 1. Target-folder revoke (`container_mutation_created` on F2) mid-replay with NO
    //    prior skipped listing must NOT suppress immediate head reconciliation to F1.
    let _ = deliver_ws_during_move_403(
        "30000000-0000-4000-8000-000000000076",
        &json!({
            "type": "container_mutation_created",
            "containerId": MOVE_F2,
            "eventType": "container.access.revoke",
            "parentId": ROOT_ID,
            "updatedAt": "2026-06-01T00:00:02.000Z",
        }),
        MOVE_F1,
    );

    // 2. Unrelated `document_update_created` mid-replay with NO prior skipped listing
    //    must likewise allow immediate head reconciliation to F1.
    let _ = deliver_ws_during_move_403(
        "30000000-0000-4000-8000-000000000077",
        &json!({
            "type": "document_update_created",
            "documentId": "unrelated-doc-id",
            "containerIds": [MOVE_F3],
        }),
        MOVE_F1,
    );
}

fn empty_lane_batch_response(
    req: &serde_json::Value,
    next_wm: &serde_json::Value,
) -> serde_json::Value {
    let results: Vec<_> = req["lanes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|l| json!({ "laneId": l["laneId"], "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": next_wm } }))
        .collect();
    json!({ "results": results })
}

#[test]
fn own_doc_eviction_mid_replay_resets_watermark_and_recovers_placement() {
    let cases = [
        (
            "30000000-0000-4000-8000-000000000078",
            json!({ "type": "document_update_created", "documentId": MOVE_DOC_ID, "containerIds": [MOVE_F1] }),
        ),
        (
            "30000000-0000-4000-8000-000000000079",
            json!({ "type": "container_mutation_created", "containerId": MOVE_F1, "eventType": "container.access.grant", "parentId": ROOT_ID, "updatedAt": "2026-06-01T00:00:02.000Z" }),
        ),
    ];
    for (meta_id, ws_event) in cases {
        let (host, mut state, _, _, r2) = start_move_f1_to(MOVE_F2, MOVE_F2, meta_id);
        let past_wm = ContainerSyncWatermark {
            watermark_updated_at: "2026-06-01T00:05:00.000Z".to_owned(),
            watermark_id: "zzzz-past-doc".to_owned(),
            updated_at: "2026-06-01T00:05:00.000Z".to_owned(),
        };
        let _ = save_container_sync_watermark(
            &mut HostStoragePort::new(&host),
            &ContainerSyncLane::Documents(MOVE_F1.to_owned()),
            &past_wm,
            Some("2026-06-01T00:05:00.000Z"),
        )
        .unwrap();
        let ws_res = call_ok(
            &host,
            &mut state,
            "syncOnWsFrame",
            &json!({ "text": serde_json::to_string(&ws_event).unwrap() }),
        );
        let park_res = deliver_http_json(&host, &mut state, r2, 403, &json!({ "error": "denied" }));
        assert_doc_placed_in(&host, MOVE_DOC_ID, MOVE_F2, LocalIntentSyncStatus::Denied);

        // Simulate a parent listing or placement-skip overwriting F1's revalidation row
        // right after park; ON CONFLICT must preserve the `parked-move:` full-rescan prefix.
        request_document_lane_revalidations(
            &mut HostStoragePort::new(&host),
            &[DocumentLaneRevalidation {
                container_id: MOVE_F1.to_owned(),
                revision: "parent-hydrated:2026-06-01T00:06:01.000Z".to_owned(),
                requested_at: "2026-06-01T00:06:01.000Z".to_owned(),
            }],
        )
        .unwrap();

        // Complete any pre-403 WS discovery query with a newer watermark past MOVE_DOC_ID;
        // the queued post-403 recovery crawl must STILL start from watermark=null.
        let mut cur = if let Some((ws_rid, _, _, _)) = find_http_effect(&ws_res) {
            let ws_body: serde_json::Value =
                serde_json::from_str(&first_http_body_utf8(&ws_res)).unwrap();
            let newer = json!({ "updatedAt": "2026-06-01T00:06:00.000Z", "id": "zzzz-newer" });
            let resp = empty_lane_batch_response(&ws_body, &newer);
            deliver_http_json(&host, &mut state, ws_rid, 200, &resp)
        } else {
            park_res
        };
        let (reval_rid, req_json) = loop {
            let (rid, _, url, _) = find_http_effect(&cur).expect("recovery http");
            let body: serde_json::Value =
                serde_json::from_str(&first_http_body_utf8(&cur)).unwrap();
            if url.contains("/containers/documents/query") {
                break (rid, body);
            }
            let resp = empty_lane_batch_response(&body, &json!(null));
            cur = deliver_http_json(&host, &mut state, rid, 200, &resp);
        };
        let req_lanes = req_json["lanes"].as_array().unwrap();
        assert_eq!(req_lanes.len(), 1, "omit refused F2: {req_json}");
        assert_eq!(req_lanes[0]["containerId"], json!(MOVE_F1));
        assert!(req_lanes[0]["watermark"].is_null(), "reset wm: {req_json}");

        let page = make_f1_doc_lane_page(MOVE_DOC_ID, "mh-recovered", 1, false);
        let _ = deliver_http_json(&host, &mut state, reval_rid, 200, &page);
        assert_doc_placed_in(&host, MOVE_DOC_ID, MOVE_F1, LocalIntentSyncStatus::Denied);
    }
}
