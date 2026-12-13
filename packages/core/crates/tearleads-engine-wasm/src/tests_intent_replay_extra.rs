//! Companion tests for Wave 7A replay and root-refresh paths:
//! - `RootListingRefreshState` logout reset, failure exit, and `confirmRootChildListing`
//! - `container.create` `slot_taken` and `path_too_deep` holds without tight-looping
//! - `document.placement` link/unlink replay + 4xx parking.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentSyncStatus, list_all_local_intents,
};
use tearleads_engine::seed::deterministic::derive_organization_system_slot;

use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests_intent_replay_and_seed::wrap_container_projection_batch;
use crate::tests_live_sync::{ORG_ID, RUNTIME_SEED, setup_authed_engine};
use crate::tests_live_sync_fixtures::{
    build_doc_projection_fixture, call_ok, deliver_http_json, find_http_effect,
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
    let s2 = deliver_http_json(
        &host,
        &mut state,
        req1,
        200,
        &json!({ "results": [{ "laneId": "root", "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": null } }] }),
    );
    assert_eq!(s2["rootListingConfirmed"], false);
    assert_eq!(s2["rootRefreshInProgress"], true);
    let (req2, _, _, _) = find_http_effect(&s2).expect("active root child lane crawl");
    let s3 = deliver_http_json(
        &host,
        &mut state,
        req2,
        200,
        &json!({ "results": [{ "laneId": format!("parent:{ROOT_ID}"), "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": null } }] }),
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
