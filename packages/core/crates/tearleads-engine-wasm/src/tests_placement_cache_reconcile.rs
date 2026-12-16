//! Tests for `document.placement` projection-cache snapshotting, stale-cache
//! eviction before 403 reconciliation, unreconciled parked-intent preservation
//! on no-op relink, and waking owed document-lane revalidations on move cancel.

use serde_json::json;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::document_runtime::list_intent_link_targets;
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentSyncStatus};
use tearleads_client::repos::watermarks::{
    DocumentLaneRevalidation, request_document_lane_revalidations,
};

use crate::WasmEngineState;
use crate::host_bridge::HostStoragePort;
use crate::test_host::NativeCallbackHost;
use crate::tests_intent_replay_and_seed::wrap_container_projection_batch;
use crate::tests_intent_replay_extra::first_http_body_utf8;
use crate::tests_intent_replay_holds::{
    MOVE_DOC_ID, MOVE_F1, MOVE_F2, MOVE_F3, assert_doc_placed_in, setup_placement_doc_and_folders,
};
use crate::tests_live_sync_fixtures::{
    DocProjectionFixture, call_ok, deliver_http_json, find_http_effect,
};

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

/// Runs a cold-cache move to F3 that is refused on F3's container projection
/// so the executor naturally caches the verified hydrated projection for
/// `MOVE_DOC_ID` (at F1), then queues a fresh F1 -> F2 move.
fn setup_warm_cache_move_f1_to_f2(
    target_meta_doc_id: &str,
) -> (
    NativeCallbackHost,
    WasmEngineState,
    DocProjectionFixture,
    DocProjectionFixture,
) {
    let (host, mut state, doc_fix, f2_fix) = setup_placement_doc_and_folders(
        &[(MOVE_F1, "F1"), (MOVE_F2, "F2"), (MOVE_F3, "F3")],
        MOVE_DOC_ID,
        MOVE_F1,
        &json!({ "localId": "doc-pl", "targetContainerId": MOVE_F3, "addContainerIds": [MOVE_F3], "removeContainerIds": [MOVE_F1] }),
        MOVE_F2,
        target_meta_doc_id,
    );
    let (r1, _, _, _) =
        find_http_effect(&call_ok(&host, &mut state, "syncStep", &json!({}))).expect("doc proj");
    let (r2, _, _, _) = find_http_effect(&deliver_http_json(
        &host,
        &mut state,
        r1,
        200,
        &doc_fix.projection,
    ))
    .expect("f3 ctr proj");
    let _ = deliver_http_json(&host, &mut state, r2, 403, &json!({ "error": "denied" }));
    assert_doc_placed_in(&host, MOVE_DOC_ID, MOVE_F1, LocalIntentSyncStatus::Denied);

    let moved = call_ok(
        &host,
        &mut state,
        "relinkDocument",
        &json!({ "localId": "doc-pl", "targetContainerId": MOVE_F2, "addContainerIds": [MOVE_F2], "removeContainerIds": [MOVE_F1] }),
    );
    assert_eq!(moved["intentEnqueued"], json!(true));
    (host, state, doc_fix, f2_fix)
}

#[test]
fn warm_cache_move_does_not_diverge_when_doc_hash_updates_mid_flight() {
    let (host, mut state, doc_fix, f2_fix) =
        setup_warm_cache_move_f1_to_f2("30000000-0000-4000-8000-000000000071");

    // Warm, fresh cache skips POST /documents/writer-projections/query and asks for F2's projection.
    let s1 = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (r1, _, url1, _) = find_http_effect(&s1).expect("f2 ctr proj");
    assert!(
        url1.contains("/containers/writer-projections/query"),
        "expected container projection query with fresh doc cache, got {url1}"
    );
    let s2 = deliver_http_json(
        &host,
        &mut state,
        r1,
        200,
        &wrap_container_projection_batch(&f2_fix.projection, MOVE_F2),
    );
    let (r2, _, url2, _) = find_http_effect(&s2).expect("POST /link");
    assert!(url2.contains("/link"), "url={url2}");

    // Simulate a listing updating documents.access_state_hash while POST /link is in flight.
    set_doc_access_hash(&host, MOVE_DOC_ID, "newer-hash-landed-mid-flight");

    // Tape replay must NOT diverge; it uses the start-of-replay cache snapshot, fetches F1's
    // container projection, and proceeds cleanly to POST /unlink.
    let s3 = deliver_http_json(&host, &mut state, r2, 200, &json!({ "ok": true }));
    let (r3, _, url3, _) = find_http_effect(&s3)
        .unwrap_or_else(|| panic!("expected F1 projection without tape divergence, got {s3}"));
    assert!(
        url3.contains("/containers/writer-projections/query"),
        "url={url3}"
    );
    let s4 = deliver_http_json(
        &host,
        &mut state,
        r3,
        200,
        &wrap_container_projection_batch(&doc_fix.projection, MOVE_F1),
    );
    let (r4, _, url4, _) = find_http_effect(&s4).expect("POST /unlink");
    assert!(url4.contains("/unlink"), "url={url4}");
    let s5 = deliver_http_json(&host, &mut state, r4, 200, &json!({ "ok": true }));
    assert!(s5["pendingHttpRequestId"].is_null());

    let mut storage = HostStoragePort::new(&host);
    assert_eq!(
        get_local_intent(
            &mut storage,
            LocalIntentLane::DocumentPlacement,
            MOVE_DOC_ID
        )
        .unwrap(),
        None
    );
}

#[test]
fn stale_cache_evicts_before_403_and_unreconciled_park_survives_noop_relink() {
    let (host, mut state, _, _) =
        setup_warm_cache_move_f1_to_f2("30000000-0000-4000-8000-000000000072");

    // Advance SQLite access_state_hash so the warm cached projection at F1 is stale.
    set_doc_access_hash(&host, MOVE_DOC_ID, "newer-peer-move-hash");

    // Stale cache must be evicted before dispatch so replay queries POST /documents/writer-projections/query.
    let s1 = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (r1, _, url1, _) = find_http_effect(&s1).expect("doc proj refetch");
    assert!(
        url1.contains("/documents/writer-projections/query"),
        "expected stale cache eviction and doc projection fetch, got {url1}"
    );

    // 403 on document projection means the document is unreadable: park Denied WITHOUT
    // reconciling local placement to the evicted stale F1 cache, and preserve intent targets.
    let s2 = deliver_http_json(&host, &mut state, r1, 403, &json!({ "error": "denied" }));
    assert!(s2["pendingHttpRequestId"].is_null());
    assert_doc_placed_in(&host, MOVE_DOC_ID, MOVE_F2, LocalIntentSyncStatus::Denied);
    {
        let mut storage = HostStoragePort::new(&host);
        let intent = get_local_intent(
            &mut storage,
            LocalIntentLane::DocumentPlacement,
            MOVE_DOC_ID,
        )
        .unwrap()
        .unwrap();
        let targets = list_intent_link_targets(&mut storage, std::slice::from_ref(&intent.id))
            .unwrap()
            .remove(&intent.id)
            .unwrap_or_default();
        assert!(
            !targets.is_empty(),
            "unreconciled parked intent must keep its targets"
        );
    }

    // Re-selecting the same optimistic folder (no-op relink) must NOT delete an unreconciled
    // parked intent whose local links still diverge from the server.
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
    let cancel = call_ok(
        &host,
        &mut state,
        "relinkDocument",
        &json!({ "localId": "doc-pl", "targetContainerId": MOVE_F1, "addContainerIds": [MOVE_F1], "removeContainerIds": [MOVE_F2] }),
    );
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
