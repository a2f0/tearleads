//! Companion tests for local-intent replay holds (`slot_taken`, `path_too_deep`),
//! `document.placement` link/unlink replay + 4xx parking, and move cycle-guard
//! refusal / structural revert.

use serde_json::json;
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::document_runtime::{IntentLinkOperation, list_intent_link_targets};
use tearleads_client::repos::documents::{get_document_projection, list_document_container_links};
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentSyncStatus, list_all_local_intents,
};
use tearleads_engine::seed::deterministic::derive_organization_system_slot;

use crate::WasmEngineState;
use crate::host_bridge::HostStoragePort;
use crate::remote::tests_mutations::{ROOT_ID, upsert_root};
use crate::sync::intents::tests_intent_replay_and_seed::wrap_container_projection_batch;
use crate::sync::intents::tests_intent_replay_extra::{first_http_body_utf8, upsert_synced_ctr};
use crate::sync::tests_live_sync::{ORG_ID, RUNTIME_SEED, setup_authed_engine};
use crate::sync::tests_live_sync_fixtures::{
    build_doc_projection_fixture, call_cmd, call_ok, deliver_http_json, find_http_effect,
};
use crate::test_host::NativeCallbackHost;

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

pub(crate) fn setup_placement_doc_and_folders(
    folders: &[(&str, &str)],
    doc_id: &str,
    initial_cid: &str,
    relink_params: &serde_json::Value,
    target_cid: &str,
    target_meta_doc_id: &str,
) -> (
    NativeCallbackHost,
    WasmEngineState,
    crate::sync::tests_live_sync_fixtures::DocProjectionFixture,
    crate::sync::tests_live_sync_fixtures::DocProjectionFixture,
) {
    let (host, mut state, actor) = crate::sync::tests_live_sync::setup_acknowledged_engine();
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    for &(cid, name) in folders {
        upsert_synced_ctr(&host, &mut state, cid, Some(ROOT_ID), name, None);
    }
    let saved_sync = state.sync.take();
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({ "localId": "doc-pl", "documentId": doc_id, "containerId": initial_cid, "organizationId": ORG_ID, "runtimePeerSeed": RUNTIME_SEED, "text": "Placement" }),
    );
    state.sync = saved_sync;
    let _ = call_ok(&host, &mut state, "relinkDocument", relink_params);
    let doc_fix = build_doc_projection_fixture(&host, ORG_ID, initial_cid, doc_id, &actor);
    let target_fix =
        build_doc_projection_fixture(&host, ORG_ID, target_cid, target_meta_doc_id, &actor);
    (host, state, doc_fix, target_fix)
}

pub(crate) fn relink_move(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    from_cid: &str,
    to_cid: &str,
) -> serde_json::Value {
    call_ok(
        host,
        state,
        "relinkDocument",
        &json!({ "localId": "doc-pl", "targetContainerId": to_cid, "addContainerIds": [to_cid], "removeContainerIds": [from_cid] }),
    )
}

pub(crate) fn assert_no_placement_intent(host: &NativeCallbackHost, doc_id: &str) {
    let mut storage = HostStoragePort::new(host);
    assert_eq!(
        get_local_intent(&mut storage, LocalIntentLane::DocumentPlacement, doc_id).unwrap(),
        None
    );
}

pub(crate) fn placement_intent_targets(
    host: &NativeCallbackHost,
    doc_id: &str,
) -> Vec<(IntentLinkOperation, String)> {
    let mut storage = HostStoragePort::new(host);
    let intent = get_local_intent(&mut storage, LocalIntentLane::DocumentPlacement, doc_id)
        .unwrap()
        .unwrap();
    let mut pairs: Vec<(IntentLinkOperation, String)> =
        list_intent_link_targets(&mut storage, std::slice::from_ref(&intent.id))
            .unwrap()
            .remove(&intent.id)
            .unwrap_or_default()
            .into_iter()
            .map(|t| (t.operation, t.container_id))
            .collect();
    pairs.sort_by(|a, b| a.1.cmp(&b.1));
    pairs
}

pub(crate) fn deliver_container_batch(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    req_id: u64,
    fixture: &crate::sync::tests_live_sync_fixtures::DocProjectionFixture,
    cid: &str,
) -> serde_json::Value {
    deliver_http_json(
        host,
        state,
        req_id,
        200,
        &wrap_container_projection_batch(&fixture.projection, cid),
    )
}

pub(crate) fn assert_doc_placed_in(
    host: &NativeCallbackHost,
    doc_id: &str,
    expected_cid: &str,
    expected_status: LocalIntentSyncStatus,
) {
    let mut storage = HostStoragePort::new(host);
    assert_eq!(
        list_document_container_links(&mut storage, doc_id).unwrap(),
        vec![expected_cid]
    );
    assert_eq!(
        get_document_projection(&mut storage, "doc-pl")
            .unwrap()
            .and_then(|p| p.container_id)
            .as_deref(),
        Some(expected_cid)
    );
    let intent = get_local_intent(&mut storage, LocalIntentLane::DocumentPlacement, doc_id)
        .unwrap()
        .unwrap();
    assert_eq!(intent.sync_status, expected_status);
}

#[test]
fn document_placement_replay_links_and_parks_4xx_without_tight_loop() {
    let f1 = "20000000-0000-4000-8000-000000000041";
    let f2 = "20000000-0000-4000-8000-000000000042";
    let doc_id = "30000000-0000-4000-8000-000000000041";
    let (host, mut state, doc_fix, f2_fix) = setup_placement_doc_and_folders(
        &[(f1, "F1"), (f2, "F2")],
        doc_id,
        f1,
        &json!({ "localId": "doc-pl", "addContainerIds": [f2] }),
        f2,
        "30000000-0000-4000-8000-000000000049",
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
    let (r3, m3, url3, _) = find_http_effect(&s3).expect("POST /link");
    assert_eq!(m3, "POST");
    assert!(url3.contains(&format!("/documents/{doc_id}/link")));
    let s5 = deliver_http_json(&host, &mut state, r3, 200, &json!({ "ok": true }));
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

pub(crate) const MOVE_F1: &str = "20000000-0000-4000-8000-000000000061";
pub(crate) const MOVE_F2: &str = "20000000-0000-4000-8000-000000000062";
pub(crate) const MOVE_F3: &str = "20000000-0000-4000-8000-000000000063";
pub(crate) const MOVE_DOC_ID: &str = "30000000-0000-4000-8000-000000000061";

pub(crate) fn start_move_f1_to(
    target_cid: &str,
    fixture_cid: &str,
    meta_doc_id: &str,
) -> (
    NativeCallbackHost,
    WasmEngineState,
    crate::sync::tests_live_sync_fixtures::DocProjectionFixture,
    crate::sync::tests_live_sync_fixtures::DocProjectionFixture,
    u64,
) {
    let (host, mut state, doc_fix, target_fix) = setup_placement_doc_and_folders(
        &[(MOVE_F1, "F1"), (MOVE_F2, "F2"), (MOVE_F3, "F3")],
        MOVE_DOC_ID,
        MOVE_F1,
        &json!({ "localId": "doc-pl", "targetContainerId": target_cid, "addContainerIds": [target_cid], "removeContainerIds": [MOVE_F1] }),
        fixture_cid,
        meta_doc_id,
    );
    let (r1, _, _, _) =
        find_http_effect(&call_ok(&host, &mut state, "syncStep", &json!({}))).expect("doc");
    let (r2, _, _, _) = find_http_effect(&deliver_http_json(
        &host,
        &mut state,
        r1,
        200,
        &doc_fix.projection,
    ))
    .expect("target ctr");
    (host, state, doc_fix, target_fix, r2)
}

fn start_move_f1_to_f2() -> (
    NativeCallbackHost,
    WasmEngineState,
    crate::sync::tests_live_sync_fixtures::DocProjectionFixture,
    crate::sync::tests_live_sync_fixtures::DocProjectionFixture,
    u64,
) {
    start_move_f1_to(MOVE_F2, MOVE_F2, "30000000-0000-4000-8000-000000000069")
}

#[test]
fn cold_cache_refused_move_reconciles_cancels_and_respects_supersede() {
    // 1. Cold cache: verified doc projection fetched during replay reconciles f2 -> f1 on 403,
    //    and canceling the refused move deletes the parked intent with changed=true.
    {
        let (host, mut state, _, _, r2) = start_move_f1_to_f2();
        let s3 = deliver_http_json(&host, &mut state, r2, 403, &json!({ "error": "denied" }));
        assert!(s3["pendingHttpRequestId"].is_null());
        assert_doc_placed_in(&host, MOVE_DOC_ID, MOVE_F1, LocalIntentSyncStatus::Denied);
        let cancel = relink_move(&host, &mut state, MOVE_F2, MOVE_F1);
        assert_eq!(cancel["changed"], json!(true));
        assert_eq!(cancel["intentEnqueued"], json!(false));
        assert_no_placement_intent(&host, MOVE_DOC_ID);
    }

    // 2. Mid-flight superseded move (f2 -> f3) is not overwritten by stale f2 403 refusal.
    {
        let (host, mut state, _, _, r2) = start_move_f1_to_f2();
        // Bypass the runtime in-flight guard to exercise the SQLite CAS directly.
        let saved_sync = state.sync.take();
        let _ = relink_move(&host, &mut state, MOVE_F2, MOVE_F3);
        state.sync = saved_sync;
        let _ = deliver_http_json(&host, &mut state, r2, 403, &json!({ "error": "denied" }));
        assert_doc_placed_in(&host, MOVE_DOC_ID, MOVE_F3, LocalIntentSyncStatus::Pending);
    }
}

#[test]
fn retried_409_refused_move_reconciles_and_allows_subsequent_move() {
    let (host, mut state, doc_fix, f2_fix, r2) = start_move_f1_to_f2();
    let (r3, _, _, _) = find_http_effect(&deliver_container_batch(
        &host, &mut state, r2, &f2_fix, MOVE_F2,
    ))
    .expect("POST /link");
    let (r4, _, _, _) = find_http_effect(&deliver_http_json(
        &host,
        &mut state,
        r3,
        409,
        &json!({ "error": "stale" }),
    ))
    .expect("refetched doc");
    let (r5, _, _, _) = find_http_effect(&deliver_http_json(
        &host,
        &mut state,
        r4,
        200,
        &doc_fix.projection,
    ))
    .expect("f2 ctr 2");
    let s6 = deliver_http_json(&host, &mut state, r5, 403, &json!({ "error": "denied" }));
    assert!(s6["pendingHttpRequestId"].is_null());
    assert_doc_placed_in(&host, MOVE_DOC_ID, MOVE_F1, LocalIntentSyncStatus::Denied);

    let moved = relink_move(&host, &mut state, MOVE_F1, MOVE_F3);
    assert_eq!(moved["changed"], json!(true));
    assert_eq!(moved["intentEnqueued"], json!(true));
    assert_doc_placed_in(&host, MOVE_DOC_ID, MOVE_F3, LocalIntentSyncStatus::Pending);
    assert_eq!(
        placement_intent_targets(&host, MOVE_DOC_ID),
        vec![
            (IntentLinkOperation::Unlink, MOVE_F1.to_owned()),
            (IntentLinkOperation::Link, MOVE_F3.to_owned()),
        ]
    );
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
