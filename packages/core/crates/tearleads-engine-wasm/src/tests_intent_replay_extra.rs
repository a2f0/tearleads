//! Companion tests for local-intent replay and root-refresh paths:
//! - `RootListingRefreshState` logout reset, failure exit, and `confirmRootChildListing`
//! - `container.create` `slot_taken` and `path_too_deep` holds without tight-looping
//! - `document.placement` link/unlink replay + 4xx parking.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentSyncStatus, list_all_local_intents,
};
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_engine::seed::deterministic::derive_organization_system_slot;

use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests_intent_replay_and_seed::wrap_container_projection_batch;
use crate::tests_live_sync::{ORG_ID, RUNTIME_SEED, setup_authed_engine};
use crate::tests_live_sync_fixtures::{
    build_doc_projection_fixture, call_cmd, call_ok, deliver_http_json, find_http_effect,
};
use crate::tests_mutations::{ROOT_ID, upsert_root};

pub(crate) fn upsert_synced_ctr(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    id: &str,
    parent_id: Option<&str>,
    name: &str,
    slot: Option<&str>,
) {
    let _ = call_ok(
        host,
        state,
        "upsertContainer",
        &json!({
            "id": id, "organizationId": ORG_ID, "parentId": parent_id, "displayName": name,
            "systemSlot": slot, "effectiveAccessLevel": "admin", "serverCreatedAt": "2026-04-07T00:00:00.000Z"
        }),
    );
}

fn empty_parent_page(lane: &str) -> Value {
    json!({ "results": [{ "laneId": lane, "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": null } }] })
}

fn first_http_body_utf8(status: &Value) -> String {
    let b64 = status["effects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["type"] == "sendHttp")
        .and_then(|e| e["bodyBase64"].as_str())
        .unwrap();
    String::from_utf8(decode_canonical_base64(b64).unwrap()).unwrap()
}

#[test]
fn root_refresh_waits_for_child_listing_clears_on_error_and_resets_on_logout() {
    let (host, mut state, _actor) = setup_authed_engine(false);
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);

    let s1 = call_ok(
        &host,
        &mut state,
        "syncRefreshRootLane",
        &json!({ "confirmRootChildListing": true, "organizationId": ORG_ID }),
    );
    assert_eq!(s1["rootRefreshInProgress"], true);
    let (req1, _, _, _) = find_http_effect(&s1).expect("root lane crawl");
    let s2 = deliver_http_json(&host, &mut state, req1, 200, &empty_parent_page("root"));
    assert_eq!(s2["rootListingConfirmed"], false);
    assert_eq!(s2["rootRefreshInProgress"], true);
    let (req2, _, _, _) = find_http_effect(&s2).expect("active root child lane crawl");
    let s3 = deliver_http_json(
        &host,
        &mut state,
        req2,
        200,
        &empty_parent_page(&format!("parent:{ROOT_ID}")),
    );
    assert_eq!(s3["rootListingConfirmed"], true);
    assert_eq!(s3["rootListingConfirmedGeneration"], 1);
    assert_eq!(s3["rootRefreshInProgress"], false);

    let s4 = call_ok(
        &host,
        &mut state,
        "syncRefreshRootLane",
        &json!({ "confirmRootChildListing": false }),
    );
    assert_eq!(s4["rootRefreshInProgress"], true);
    let (req3, _, _, _) = find_http_effect(&s4).expect("failing root lane");
    let s5 = deliver_http_json(&host, &mut state, req3, 500, &json!({ "error": "boom" }));
    assert_eq!(s5["rootRefreshInProgress"], false);
    assert_eq!(s5["rootListingConfirmedGeneration"], 1);

    let logged_out = call_ok(&host, &mut state, "syncLogout", &json!({}));
    assert_eq!(logged_out["rootListingConfirmed"], false);
    assert_eq!(logged_out["rootListingConfirmedGeneration"], 0);
    assert!(logged_out["rootListingConfirmedAt"].is_null());
    assert_eq!(logged_out["rootRefreshInProgress"], false);
}

#[test]
fn container_create_slot_taken_and_path_too_deep_holds_without_tight_loop() {
    let run_create_409 = |slot: Option<&str>, body: serde_json::Value| {
        let (host, mut state, actor) = setup_authed_engine(true);
        upsert_root(&host, &mut state);
        let root_fix = build_doc_projection_fixture(
            &host,
            ORG_ID,
            ROOT_ID,
            "30000000-0000-4000-8000-000000000010",
            &actor,
        );
        let cid = call_ok(
            &host,
            &mut state,
            "createChildContainer",
            &json!({ "parentId": ROOT_ID, "organizationId": ORG_ID, "name": "Test", "systemSlot": slot, "runtimePeerSeed": RUNTIME_SEED }),
        )["container"]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let st1 = call_ok(&host, &mut state, "syncStep", &json!({}));
        let (r1, _, _, _) = find_http_effect(&st1).expect("parent proj");
        let st2 = deliver_http_json(
            &host,
            &mut state,
            r1,
            200,
            &wrap_container_projection_batch(&root_fix.projection, ROOT_ID),
        );
        let (r2, _, url2, _) = find_http_effect(&st2)
            .unwrap_or_else(|| panic!("expected create post after parent proj, got: {st2}"));
        assert!(url2.contains("/containers/with-metadata-document"));
        let st3 = deliver_http_json(&host, &mut state, r2, 409, &body);
        let mut storage = HostStoragePort::new(&host);
        let intent = list_all_local_intents(&mut storage, 50)
            .unwrap()
            .into_iter()
            .find(|i| i.subject_id == cid)
            .unwrap();
        (st3, intent)
    };

    let contacts_slot = derive_organization_system_slot("contacts", ORG_ID);
    let (st_slot, slot_intent) = run_create_409(
        Some(&contacts_slot),
        json!({ "error": "Container system slot is already taken", "systemSlotTaken": true }),
    );
    if let Some((_, _, next_url, _)) = find_http_effect(&st_slot) {
        assert!(next_url.contains("/containers/parent-lanes/query"));
    }
    assert!(matches!(
        slot_intent.hold,
        LocalIntentHold::Held { ref kind, .. } if kind == "slot_taken"
    ));

    let (st_deep, deep_intent) = run_create_409(
        None,
        json!({ "code": "container_path_too_deep", "error": "max depth" }),
    );
    assert!(st_deep["pendingHttpRequestId"].is_null());
    assert_eq!(deep_intent.sync_status, LocalIntentSyncStatus::Blocked);
    assert_eq!(deep_intent.failure_code.as_deref(), Some("path_too_deep"));
    assert!(matches!(
        deep_intent.hold,
        LocalIntentHold::Held { ref kind, .. } if kind == "path_too_deep"
    ));
}

#[test]
fn document_placement_replay_links_and_parks_4xx_without_tight_loop() {
    let (host, mut state, actor) = setup_authed_engine(true);
    let f1 = "20000000-0000-4000-8000-000000000041";
    let f2 = "20000000-0000-4000-8000-000000000042";
    let doc_id = "30000000-0000-4000-8000-000000000041";
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    upsert_synced_ctr(&host, &mut state, f1, Some(ROOT_ID), "F1", None);
    upsert_synced_ctr(&host, &mut state, f2, Some(ROOT_ID), "F2", None);
    let saved_sync = state.sync.take();
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({ "localId": "doc-pl", "documentId": doc_id, "containerId": f1, "organizationId": ORG_ID, "runtimePeerSeed": RUNTIME_SEED, "text": "Placement" }),
    );
    state.sync = saved_sync;
    let _ = call_ok(
        &host,
        &mut state,
        "relinkDocument",
        &json!({ "localId": "doc-pl", "addContainerIds": [f2] }),
    );

    let doc_fix = build_doc_projection_fixture(&host, ORG_ID, f1, doc_id, &actor);
    let f2_fix = build_doc_projection_fixture(
        &host,
        ORG_ID,
        f2,
        "30000000-0000-4000-8000-000000000049",
        &actor,
    );
    let s1 = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (r1, _, _, _) = find_http_effect(&s1).expect("doc proj");
    let s2 = deliver_http_json(&host, &mut state, r1, 200, &doc_fix.projection);
    let (r2, _, _, _) = find_http_effect(&s2).expect("target ctr proj");
    let s3 = deliver_http_json(
        &host,
        &mut state,
        r2,
        200,
        &wrap_container_projection_batch(&f2_fix.projection, f2),
    );
    let (r3, _, _, _) = find_http_effect(&s3).expect("attachments");
    let s4 = deliver_http_json(&host, &mut state, r3, 200, &json!([]));
    let (r4, m4, url4, _) = find_http_effect(&s4).expect("POST /link");
    assert_eq!(m4, "POST");
    assert!(url4.contains(&format!("/documents/{doc_id}/link")));
    let s5 = deliver_http_json(&host, &mut state, r4, 200, &json!({ "ok": true }));
    if let Some((_, _, next_url, _)) = find_http_effect(&s5) {
        assert!(
            !next_url.contains("/link") && !next_url.contains("/unlink"),
            "settled placement intent must not re-fire: {next_url}"
        );
    }

    {
        let mut storage = HostStoragePort::new(&host);
        let left: Vec<_> = list_all_local_intents(&mut storage, 50)
            .unwrap()
            .into_iter()
            .filter(|i| i.lane == LocalIntentLane::DocumentPlacement)
            .collect();
        assert_eq!(left.len(), 0);
    }

    let _ = call_ok(
        &host,
        &mut state,
        "relinkDocument",
        &json!({ "localId": "doc-pl", "removeContainerIds": [f1] }),
    );
    let p1 = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (pr1, _, _, _) = find_http_effect(&p1).expect("doc proj for unlink");
    let p2 = deliver_http_json(
        &host,
        &mut state,
        pr1,
        403,
        &json!({ "code": "forbidden", "error": "denied" }),
    );
    assert!(p2["pendingHttpRequestId"].is_null());
    let mut storage = HostStoragePort::new(&host);
    let parked: Vec<_> = list_all_local_intents(&mut storage, 50)
        .unwrap()
        .into_iter()
        .filter(|i| i.lane == LocalIntentLane::DocumentPlacement)
        .collect();
    assert_eq!(parked.len(), 1);
    assert_eq!(parked[0].sync_status, LocalIntentSyncStatus::Denied);
    assert_eq!(
        parked[0].failure_code.as_deref(),
        Some("write_access_denied")
    );
}

#[test]
fn fresh_device_root_refresh_discovers_root_and_crawls_child_listing() {
    let (host, mut state, _actor) = setup_authed_engine(false);
    let fresh_root = "20000000-0000-4000-8000-000000000077";

    let s1 = call_ok(
        &host,
        &mut state,
        "syncRefreshRootLane",
        &json!({ "confirmRootChildListing": true, "organizationId": ORG_ID }),
    );
    assert_eq!(s1["rootRefreshInProgress"], true);
    assert_eq!(s1["rootListingConfirmed"], false);
    let (req1, _, _, _) = find_http_effect(&s1).expect("fresh-device root lane crawl");

    let s2 = deliver_http_json(
        &host,
        &mut state,
        req1,
        200,
        &json!({
            "results": [{
                "laneId": "root",
                "page": {
                    "items": [{
                        "id": fresh_root,
                        "organizationId": ORG_ID,
                        "parentId": null,
                        "effectiveAccessLevel": "admin",
                        "metadataDocumentId": "meta-doc-fresh",
                        "createdAt": "2026-04-07T00:00:00.000Z",
                        "updatedAt": "2026-04-07T00:00:00.000Z"
                    }],
                    "tombstones": [],
                    "hasMore": false,
                    "nextWatermark": null
                }
            }]
        }),
    );
    assert_eq!(s2["rootListingConfirmed"], false);
    assert_eq!(s2["rootRefreshInProgress"], true);

    let (req2, _, url2, _) = find_http_effect(&s2)
        .unwrap_or_else(|| panic!("expected auto-queued child crawl for fresh root, got: {s2}"));
    assert!(
        url2.contains("/containers/parent-lanes/query"),
        "url={url2}"
    );
    let req2_body = first_http_body_utf8(&s2);
    assert!(
        req2_body.contains(&format!("parent:{fresh_root}")),
        "expected parent:{fresh_root} in {req2_body}"
    );

    let s3 = deliver_http_json(
        &host,
        &mut state,
        req2,
        200,
        &empty_parent_page(&format!("parent:{fresh_root}")),
    );
    assert_eq!(s3["rootListingConfirmed"], true);
    assert_eq!(s3["rootListingConfirmedGeneration"], 1);
    assert_eq!(s3["rootRefreshInProgress"], false);
}

#[test]
fn cancel_move_and_structural_revert_refuse_cycles() {
    let (host, mut state, actor) = setup_authed_engine(true);
    let a_id = "20000000-0000-4000-8000-000000000081";
    let p_id = "20000000-0000-4000-8000-000000000082";
    let c_id = "20000000-0000-4000-8000-000000000083";
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    upsert_synced_ctr(&host, &mut state, p_id, Some(ROOT_ID), "P", None);
    upsert_synced_ctr(&host, &mut state, a_id, Some(p_id), "A", None);
    upsert_synced_ctr(&host, &mut state, c_id, Some(ROOT_ID), "C", None);

    // Move A: P -> C, then move P: Root -> A (legal because A is under C).
    let _ = call_ok(
        &host,
        &mut state,
        "moveContainer",
        &json!({ "containerId": a_id, "targetParentId": c_id }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "moveContainer",
        &json!({ "containerId": p_id, "targetParentId": a_id }),
    );

    // Cancelling A's move would restore A.parent = P while P.parent = A -> cycle! Must refuse.
    let cancel_err = call_cmd(
        &host,
        &mut state,
        "cancelContainerMove",
        &json!({ "containerId": a_id }),
    );
    assert_eq!(
        cancel_err["ok"], false,
        "expected cycle refusal: {cancel_err}"
    );
    {
        let mut storage = HostStoragePort::new(&host);
        assert_eq!(
            get_container(&mut storage, a_id)
                .unwrap()
                .unwrap()
                .parent_id
                .as_deref(),
            Some(c_id)
        );
        assert_eq!(
            get_container(&mut storage, p_id)
                .unwrap()
                .unwrap()
                .parent_id
                .as_deref(),
            Some(a_id)
        );
    }

    // Also prove structural 409 container_path_too_deep revert parks instead of creating P->A->P.
    let _ = actor;
    let cur = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (rid, method, url, _) = find_http_effect(&cur).expect("move projection fetch");
    assert_eq!(method, "POST");
    assert!(
        url.contains("/containers/writer-projections/query"),
        "url={url}"
    );
    let req_body = first_http_body_utf8(&cur);
    assert!(
        req_body.contains(a_id),
        "expected A projection fetch, got {req_body}"
    );
    let _ = deliver_http_json(
        &host,
        &mut state,
        rid,
        409,
        &json!({ "code": "container_path_too_deep", "error": "too deep" }),
    );
    let mut storage = HostStoragePort::new(&host);
    assert_eq!(
        get_container(&mut storage, a_id)
            .unwrap()
            .unwrap()
            .parent_id
            .as_deref(),
        Some(c_id)
    );
    assert_eq!(
        get_container(&mut storage, p_id)
            .unwrap()
            .unwrap()
            .parent_id
            .as_deref(),
        Some(a_id)
    );
    let a_intent = list_all_local_intents(&mut storage, 50)
        .unwrap()
        .into_iter()
        .find(|i| i.lane == LocalIntentLane::ContainerMove && i.subject_id == a_id)
        .expect("A move intent must stay parked rather than creating cycle");
    assert_eq!(a_intent.sync_status, LocalIntentSyncStatus::Blocked);
    assert_eq!(a_intent.failure_code.as_deref(), Some("path_too_deep"));
}

#[test]
fn stale_inflight_root_crawl_ignored_by_refresh_epoch() {
    for (stale_fails, confirm_child) in [(true, true), (false, false)] {
        let (host, mut state, _actor) = setup_authed_engine(false);
        upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
        let _ = call_ok(&host, &mut state, "syncRequestCrawl", &json!({}));
        let (stale_req, _, _, _) =
            find_http_effect(&call_ok(&host, &mut state, "syncStep", &json!({})))
                .expect("epoch-0 root crawl");
        let started = call_ok(
            &host,
            &mut state,
            "syncRefreshRootLane",
            &json!({ "confirmRootChildListing": confirm_child, "organizationId": ORG_ID }),
        );
        assert_eq!(started["rootRefreshInProgress"], true);
        let (code, body) = if stale_fails {
            (500, json!({ "error": "stale" }))
        } else {
            (200, empty_parent_page("root"))
        };
        let mut cur = deliver_http_json(&host, &mut state, stale_req, code, &body);
        assert_eq!(cur["rootRefreshInProgress"], true);
        assert_eq!(cur["rootListingConfirmed"], false);
        for _ in 0..4 {
            let Some((rid, _, _, _)) = find_http_effect(&cur) else {
                break;
            };
            let lane = if first_http_body_utf8(&cur).contains(ROOT_ID) {
                format!("parent:{ROOT_ID}")
            } else {
                "root".to_owned()
            };
            cur = deliver_http_json(&host, &mut state, rid, 200, &empty_parent_page(&lane));
        }
        assert_eq!(cur["rootListingConfirmed"], true);
        assert_eq!(cur["rootRefreshInProgress"], false);
    }
}
