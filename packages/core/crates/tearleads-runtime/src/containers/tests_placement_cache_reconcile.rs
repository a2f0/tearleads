//! Tests for `document.placement` projection-cache snapshotting, eviction,
//! parked-intent reconciliation, and owed document-lane recovery.

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::documents::record_document_create_target;
use tearleads_client::repos::intents::LocalIntentSyncStatus;
use tearleads_client::repos::watermarks::{
    ContainerSyncLane, ContainerSyncWatermark, DocumentLaneRevalidation,
    request_document_lane_revalidations, save_container_sync_watermark,
};
use tearleads_engine::auth::derive_stable_document_id;
use tearleads_engine::sync::projections_wire::complete_served_access_manifest_bundle;

use crate::WasmEngineState;
use crate::host_bridge::HostStoragePort;
use crate::remote::tests_mutations::ROOT_ID;
use crate::sync::intents::tests_intent_replay_extra::{first_http_body_utf8, upsert_synced_ctr};
use crate::sync::intents::tests_intent_replay_holds::{
    MOVE_DOC_ID, MOVE_F1, MOVE_F2, MOVE_F3, assert_doc_placed_in, assert_no_placement_intent,
    deliver_container_batch, placement_intent_targets, relink_move,
    setup_placement_doc_and_folders, start_move_f1_to,
};
use crate::sync::recovery::tests_root_membership_sweep::has_slice;
use crate::sync::tests_live_sync::{
    ORG_ID, RUNTIME_SEED, empty_sync_ok_response, setup_authed_engine,
};
use crate::sync::tests_live_sync_fixtures::{
    DocProjectionFixture, deliver_http_json, expect_post, find_http_effect, sync_step_json,
};
use crate::test_host::NativeCallbackHost;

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
pub(crate) fn setup_warm_cache_move_f1_to_f2(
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
    assert!(moved.intent_enqueued);
    (host, state, doc_fix, f2_fix)
}

#[test]
fn warm_cache_move_does_not_diverge_when_doc_hash_updates_mid_flight() {
    let (host, mut state, doc_fix, f2_fix) =
        setup_warm_cache_move_f1_to_f2("30000000-0000-4000-8000-000000000071");

    // Warm, fresh cache goes straight to F2's container projection.
    let s1 = sync_step_json(&host, &mut state);
    let r1 = expect_post(&s1, "/containers/writer-projections/query");
    let s2 = deliver_container_batch(&host, &mut state, r1, &f2_fix, MOVE_F2);
    let r2 = expect_post(&s2, "/link");

    // Update access_state_hash mid-flight; tape replay must not diverge.
    set_doc_access_hash(&host, MOVE_DOC_ID, "newer-hash-landed-mid-flight");
    let s3 = deliver_http_json(&host, &mut state, r2, 200, &json!({ "ok": true }));
    let r3 = expect_post(&s3, "/containers/writer-projections/query");
    let s4 = deliver_container_batch(&host, &mut state, r3, &doc_fix, MOVE_F1);
    let r4 = expect_post(&s4, "/unlink");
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
    let s1 = sync_step_json(&host, &mut state);
    let r1 = expect_post(&s1, "/documents/writer-projections/query");

    // 403 parks unreconciled, keeps targets, and requests recovery revalidation.
    let s2 = deliver_http_json(&host, &mut state, r1, 403, &json!({ "error": "denied" }));
    let _ = expect_post(&s2, "/containers/documents/query");
    assert_doc_placed_in(&host, MOVE_DOC_ID, MOVE_F2, LocalIntentSyncStatus::Denied);
    assert!(
        !placement_intent_targets(&host, MOVE_DOC_ID).is_empty(),
        "unreconciled parked intent keeps targets"
    );

    // No-op relink to optimistic folder preserves unreconciled parked intent.
    let mut noop_req = crate::test_host::relink_links_req("doc-pl", &[MOVE_F2], &[]);
    noop_req.target_container_id = Some(MOVE_F2.to_owned());
    let noop = crate::test_host::relink_document_proto(&host, &mut state, &noop_req).unwrap();
    assert!(!noop.changed);
    assert!(!noop.intent_enqueued);
    assert_doc_placed_in(&host, MOVE_DOC_ID, MOVE_F2, LocalIntentSyncStatus::Denied);
}

#[test]
fn moving_back_pending_placement_wakes_owed_doc_revalidation() {
    let (host, mut state, doc, _) = setup_placement_doc_and_folders(
        &[(MOVE_F1, "F1"), (MOVE_F2, "F2"), (MOVE_F3, "F3")],
        MOVE_DOC_ID,
        MOVE_F1,
        &crate::test_host::relink_move_req("doc-pl", MOVE_F1, MOVE_F2),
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

    // Take back F1 -> F2; one read settles it and wakes owed F3 revalidation.
    let back = relink_move(&host, &mut state, MOVE_F2, MOVE_F1);
    assert!(back.changed);
    assert!(back.intent_enqueued);

    let read = sync_step_json(&host, &mut state);
    let head = expect_post(&read, "/documents/writer-projections/query");
    let s1 = deliver_http_json(&host, &mut state, head, 200, &doc.projection);
    assert_no_placement_intent(&host, MOVE_DOC_ID);
    let _ = expect_post(&s1, "/containers/documents/query");
    let body = first_http_body_utf8(&s1);
    assert!(body.contains(MOVE_F3), "{body}");
}

fn assert_mid_flight_document_link_eviction_skips_reconcile(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    pending_rid: u64,
) {
    let ws_res = crate::test_host::sync_on_ws_frame_proto(
        host,
        state,
        &serde_json::to_string(&json!({
            "type": "document_mutation_created",
            "documentId": MOVE_DOC_ID,
            "containerIds": [MOVE_F3],
            "eventType": "document.link",
        }))
        .unwrap(),
    );
    let (_, _, ws_url, _) =
        crate::test_host::find_proto_http(&ws_res).expect("F3 reconcile crawl from document.link");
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

/// The folder of `fixture` as a device holds it after reading it.
fn held_folder(fixture: &DocProjectionFixture) -> Value {
    let answer = &fixture.projection;
    let mut folder = answer["results"][0]["projection"]["authorizingContainerPaths"][0].clone();
    for level in folder["path"].as_array_mut().unwrap() {
        let served = &answer["bundles"][level.as_str().unwrap()];
        *level = complete_served_access_manifest_bundle(served).unwrap();
    }
    folder["policyEvidence"] = json!({ "organizationPayloads": [] });
    folder
}

#[test]
fn a_move_goes_on_when_the_folder_it_goes_to_changes_while_the_server_answers() {
    let (host, mut state, doc_fix, f2_fix) =
        setup_warm_cache_move_f1_to_f2("30000000-0000-4000-8000-00000000007e");
    let exec = state.sync.as_mut().unwrap().executor.as_mut().unwrap();
    exec.prime_verified_container_projection(MOVE_F2.to_owned(), held_folder(&f2_fix));

    // The device holds the note and the folder, so it asks for neither.
    let s1 = sync_step_json(&host, &mut state);
    let r1 = expect_post(&s1, "/link");
    let _ = crate::test_host::sync_on_ws_frame_proto(
        &host,
        &mut state,
        &serde_json::to_string(&json!({
            "type": "container_mutation_created",
            "containerId": MOVE_F2,
            "eventType": "container.rekey",
            "parentId": ROOT_ID,
            "updatedAt": "2026-06-01T00:00:02.000Z",
        }))
        .unwrap(),
    );
    let held = |state: &WasmEngineState| {
        let exec = state.sync.as_ref().unwrap().executor.as_ref().unwrap();
        exec.cached_verified_container_projection(MOVE_F2).cloned()
    };
    assert_eq!(held(&state), None);

    let s2 = deliver_http_json(&host, &mut state, r1, 200, &json!({ "ok": true }));
    let r2 = expect_post(&s2, "/containers/writer-projections/query");
    let s3 = deliver_container_batch(&host, &mut state, r2, &doc_fix, MOVE_F1);
    let r3 = expect_post(&s3, "/unlink");
    let _ = deliver_http_json(&host, &mut state, r3, 200, &json!({ "ok": true }));
    assert_no_placement_intent(&host, MOVE_DOC_ID);
    // The next change reads the folder that the server has announced.
    assert_eq!(held(&state), None);
}

#[test]
fn realtime_eviction_during_move_replay_is_not_re_primed_on_park() {
    let (host, mut state, _, _) =
        setup_warm_cache_move_f1_to_f2("30000000-0000-4000-8000-000000000074");

    // Warm cache starts replay directly at F2's container projection query.
    let s1 = sync_step_json(&host, &mut state);
    let r1 = expect_post(&s1, "/containers/writer-projections/query");
    assert_mid_flight_document_link_eviction_skips_reconcile(&host, &mut state, r1);
}

#[test]
fn cold_cache_realtime_eviction_during_move_replay_does_not_reconcile_or_reprime() {
    let (host, mut state, _, _, r2) =
        start_move_f1_to(MOVE_F2, MOVE_F2, "30000000-0000-4000-8000-000000000075");
    assert_mid_flight_document_link_eviction_skips_reconcile(&host, &mut state, r2);
}

fn make_f1_doc_lane_page(doc_id: &str, hash: &str, update_count: u64, has_more: bool) -> Value {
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
) -> (NativeCallbackHost, WasmEngineState, String, Value) {
    let (host, mut state, _) = setup_authed_engine(true);
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    for (cid, name) in [(MOVE_F1, "F1"), (MOVE_F2, "F2"), (MOVE_F3, "F3")] {
        upsert_synced_ctr(&host, &mut state, cid, Some(ROOT_ID), name, None);
    }
    let saved_sync = state.sync.take();
    crate::test_host::save_doc_proto(
        &host,
        &mut state,
        local_id,
        (None, Some(save_container), Some(ORG_ID)),
        (RUNTIME_SEED, text),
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
    let s1 = sync_step_json(&host, &mut state);
    let r1 = expect_post(&s1, "/containers/documents/query");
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
    let r2 = expect_post(&s2, "/containers/documents/query");

    // Page 2 fails with 500; LocalIntents replay requested on page 1 MUST still run next!
    let s3 = deliver_http_json(&host, &mut state, r2, 500, &json!({ "error": "boom" }));
    let _ = expect_post(&s3, "/containers/writer-projections/query");
    let body3 = first_http_body_utf8(&s3);
    assert!(
        body3.contains(MOVE_F3),
        "expected retry to target {MOVE_F3}, got {body3}"
    );
}

#[test]
fn a_listing_of_a_seedless_create_wakes_its_retry() {
    // No updates are listed, and the create moved F1 -> F2: its retry still starts at once.
    let (_, _, _, s2) = start_pending_doc_crawl_page(
        "local-seedless",
        MOVE_F2,
        "",
        &[MOVE_F1],
        "mh-seedless",
        0,
        false,
    );
    let _ = expect_post(&s2, "/containers/writer-projections/query");
}

fn deliver_ws_during_move_403(
    meta_id: &str,
    ws_event: &Value,
    expected_container: &str,
) -> (NativeCallbackHost, WasmEngineState, Value) {
    let (host, mut state, _, _, r2) = start_move_f1_to(MOVE_F2, MOVE_F2, meta_id);
    let _ = crate::test_host::sync_on_ws_frame_proto(
        &host,
        &mut state,
        &serde_json::to_string(ws_event).unwrap(),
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
    // Without a skipped listing before, the head puts the note back at once: after a
    // revoke of the target folder in mid-replay, and after an event about another note.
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

fn empty_lane_batch_response(req: &Value, next_wm: &Value) -> Value {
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
        let (host, mut state, in_f1, _, r2) = start_move_f1_to(MOVE_F2, MOVE_F2, meta_id);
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
        let ws_res = crate::test_host::sync_on_ws_frame_proto(
            &host,
            &mut state,
            &serde_json::to_string(&ws_event).unwrap(),
        );
        let park_res = deliver_http_json(&host, &mut state, r2, 403, &json!({ "error": "denied" }));
        assert_doc_placed_in(&host, MOVE_DOC_ID, MOVE_F2, LocalIntentSyncStatus::Denied);

        // A parent listing overwrites F1's revalidation row right after the park; the
        // `parked-move:` full-rescan prefix must stay.
        request_document_lane_revalidations(
            &mut HostStoragePort::new(&host),
            &[DocumentLaneRevalidation {
                container_id: MOVE_F1.to_owned(),
                revision: "parent-hydrated:2026-06-01T00:06:01.000Z".to_owned(),
                requested_at: "2026-06-01T00:06:01.000Z".to_owned(),
            }],
        )
        .unwrap();

        // A listing from before the 403 ends with a newer watermark; the recovery crawl
        // must still start from none.
        let mut cur =
            if let Some((ws_rid, _, _, ws_body)) = crate::test_host::find_proto_http(&ws_res) {
                let newer = json!({ "updatedAt": "2026-06-01T00:06:00.000Z", "id": "zzzz-newer" });
                let resp = empty_lane_batch_response(&ws_body, &newer);
                deliver_http_json(&host, &mut state, ws_rid, 200, &resp)
            } else {
                park_res
            };
        let (reval_rid, req_json) = loop {
            let (rid, _, url, body) = find_http_effect(&cur).expect("recovery http");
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

        // The listing makes the note owe a read, and its signed head puts it back.
        let page = make_f1_doc_lane_page(MOVE_DOC_ID, "mh-recovered", 1, false);
        let listed = deliver_http_json(&host, &mut state, reval_rid, 200, &page);
        assert_doc_placed_in(&host, MOVE_DOC_ID, MOVE_F2, LocalIntentSyncStatus::Denied);
        let head = expect_post(&listed, "/documents/writer-projections/query");
        let read = deliver_http_json(&host, &mut state, head, 200, &in_f1.projection);
        let sync = expect_post(&read, "/sync");
        let mut unchanged = empty_sync_ok_response(&[]);
        unchanged["documentId"] = json!(MOVE_DOC_ID);
        let _ = deliver_http_json(&host, &mut state, sync, 200, &unchanged);
        assert_doc_placed_in(&host, MOVE_DOC_ID, MOVE_F1, LocalIntentSyncStatus::Denied);
    }
}
