#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::documents::{get_document, replace_document_container_links};
use tearleads_client::repos::watermarks::{
    ContainerSyncLane, ContainerSyncWatermark, get_container_sync_watermark,
    save_container_sync_watermark,
};
use tearleads_engine::sync::containers::{ROOT_MEMBERSHIP_FULL_LANE_ID, ROOT_MEMBERSHIP_LANE_ID};

use crate::host_bridge::HostStoragePort;
use crate::test_host::NativeCallbackHost;
use crate::tests_remote_auth_ops::{call_ok, deliver_json, first_http, setup_sync};
use crate::tests_root_membership::{
    T0, T1, assert_roster_doc_crawl_drains, root_upgrade_batch_response, seed_roster_hierarchy,
    seed_synced_ctr, seed_synced_doc, step_until_parent_lanes_request,
};

fn save_root_wm(host: &NativeCallbackHost, id: &str, ts: &str) {
    let mut storage = HostStoragePort::new(host);
    let wm = ContainerSyncWatermark {
        watermark_updated_at: ts.to_owned(),
        watermark_id: id.to_owned(),
        updated_at: ts.to_owned(),
    };
    let _ = save_container_sync_watermark(
        &mut storage,
        &ContainerSyncLane::Parent(None),
        &wm,
        Some(ts),
    )
    .unwrap();
}

fn paired_batch_resp(root_body: &Value, ids_items: &[Value]) -> Value {
    let results: Vec<Value> = root_body["lanes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|lane| {
            let lid = lane["laneId"].as_str().unwrap();
            if lane["idsOnly"].as_bool().unwrap_or(false) {
                json!({
                    "laneId": lid,
                    "idsPage": { "items": ids_items, "hasMore": false, "nextWatermark": Value::Null }
                })
            } else {
                json!({
                    "laneId": lid,
                    "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": Value::Null }
                })
            }
        })
        .collect();
    json!({ "results": results })
}

fn ids_row(id: &str, parent_id: Option<&str>, level: &str) -> Value {
    json!({
        "id": id,
        "organizationId": "org-1",
        "parentId": parent_id,
        "effectiveAccessLevel": level,
        "systemSlot": Value::Null,
    })
}

fn has_slice(step: &Value, key: &str) -> bool {
    step["effects"].as_array().unwrap().iter().any(|e| {
        e["type"] == "invalidateSlices"
            && e["sliceKeys"]
                .as_array()
                .is_some_and(|ks| ks.iter().any(|k| k == key))
    })
}

fn ctr_lvl(host: &NativeCallbackHost, id: &str) -> String {
    let mut s = HostStoragePort::new(host);
    get_container(&mut s, id)
        .unwrap()
        .unwrap()
        .effective_access_level
}

fn fallback_full_resp() -> Value {
    json!({
        "results": [{
            "laneId": ROOT_MEMBERSHIP_FULL_LANE_ID,
            "page": {
                "items": [
                    {
                        "id": "root-f", "organizationId": "org-1", "parentId": Value::Null,
                        "systemSlot": Value::Null, "metadataDocumentId": "meta-root-f",
                        "effectiveAccessLevel": "read", "restorationId": Value::Null,
                        "hasChildContainers": false, "createdAt": T0, "updatedAt": T0
                    },
                    {
                        "id": "new-root", "organizationId": "org-1", "parentId": Value::Null,
                        "systemSlot": Value::Null, "metadataDocumentId": "meta-new-root",
                        "effectiveAccessLevel": "write", "restorationId": Value::Null,
                        "hasChildContainers": false, "createdAt": T0, "updatedAt": T1
                    }
                ],
                "tombstones": [],
                "hasMore": false,
                "nextWatermark": { "id": "new-root", "updatedAt": T1 }
            }
        }]
    })
}

#[test]
fn wasm_warm_ids_only_sweep_propagates_upgrade_downgrade_and_fallback_preserving_watermark() {
    let (host, mut state) = setup_sync(true);
    seed_synced_ctr(&host, &mut state, "root-f", None, "read", true, None);
    seed_synced_ctr(
        &host,
        &mut state,
        "sub-g",
        Some("root-f"),
        "read",
        false,
        None,
    );
    seed_synced_doc(&host, "loc-n", "srv-n", "read");
    {
        let mut s = HostStoragePort::new(&host);
        replace_document_container_links(&mut s, "srv-n", &["sub-g"], T0).unwrap();
    }
    save_root_wm(&host, "root-f", T0);

    // 1. Warm upgrade via paired `root` + `root:membership` (0 fallback).
    let _ = call_ok(&host, &mut state, "syncRequestCrawl", &json!({}));
    let (req1, url1, body1) = step_until_parent_lanes_request(&host, &mut state);
    assert!(url1.ends_with("/containers/parent-lanes/query"));
    assert!(
        body1["lanes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|l| l["laneId"] == ROOT_MEMBERSHIP_LANE_ID && l["idsOnly"] == true)
    );
    let done1 = deliver_json(
        &host,
        &mut state,
        req1,
        200,
        &paired_batch_resp(&body1, &[ids_row("root-f", None, "write")]),
    );
    assert!(has_slice(&done1, "documents"));
    assert!(done1["pendingHttpRequestId"].is_null());
    assert_eq!(ctr_lvl(&host, "sub-g"), "write");
    assert_eq!(
        get_document(&mut HostStoragePort::new(&host), "documents", "loc-n")
            .unwrap()
            .unwrap()
            .effective_access_level,
        "write"
    );

    // 2. Missing newly-shared root triggers ONE `root:membership-full` fallback while
    //    deferring `root` completion and preserving `root`'s saved watermark.
    let _ = call_ok(&host, &mut state, "syncRequestCrawl", &json!({}));
    let (req2, _, body2) = step_until_parent_lanes_request(&host, &mut state);
    let fb_step = deliver_json(
        &host,
        &mut state,
        req2,
        200,
        &paired_batch_resp(
            &body2,
            &[
                ids_row("root-f", None, "read"),
                ids_row("new-root", None, "write"),
            ],
        ),
    );
    let (fb_req, _, _, fb_body) = first_http(&fb_step);
    assert_eq!(fb_body["lanes"][0]["laneId"], ROOT_MEMBERSHIP_FULL_LANE_ID);
    let done2 = deliver_json(&host, &mut state, fb_req, 200, &fallback_full_resp());
    assert!(has_slice(&done2, "documents"));
    assert_eq!(ctr_lvl(&host, "new-root"), "write");
    assert_eq!(ctr_lvl(&host, "sub-g"), "read");
    let wm = get_container_sync_watermark(
        &mut HostStoragePort::new(&host),
        &ContainerSyncLane::Parent(None),
    )
    .unwrap()
    .unwrap();
    assert_eq!(
        (wm.watermark_id.as_str(), wm.watermark_updated_at.as_str()),
        ("root-f", T0)
    );
}

#[test]
fn wasm_paused_org_recovers_on_resume_and_direct_child_reconciles_after_parent_downgrade() {
    let (host, mut state) = setup_sync(true);
    seed_roster_hierarchy(&host, &mut state);
    seed_synced_ctr(
        &host,
        &mut state,
        "sub-direct",
        Some("org-root"),
        "write",
        true,
        None,
    );
    let _ = call_ok(
        &host,
        &mut state,
        "setOrgSyncPause",
        &json!({ "organizationId": "org-1", "paused": true }),
    );

    // 1. While org-1 is paused, root listing defers `org-root = admin` write.
    let _ = call_ok(&host, &mut state, "syncRequestCrawl", &json!({}));
    let (req1, _, body1) = step_until_parent_lanes_request(&host, &mut state);
    let _ = deliver_json(
        &host,
        &mut state,
        req1,
        200,
        &root_upgrade_batch_response(&body1),
    );
    assert_eq!(ctr_lvl(&host, "org-root"), "read");

    // 2. Unpause -> warm paired sweep upgrades `org-root = admin`, raises `sub-direct`,
    //    and promotes `roster-ctr`.
    let _ = call_ok(
        &host,
        &mut state,
        "setOrgSyncPause",
        &json!({ "organizationId": "org-1", "paused": false }),
    );
    let _ = call_ok(&host, &mut state, "syncRequestCrawl", &json!({}));
    let (req2, _, body2) = step_until_parent_lanes_request(&host, &mut state);
    let done2 = deliver_json(
        &host,
        &mut state,
        req2,
        200,
        &paired_batch_resp(
            &body2,
            &[
                ids_row("org-root", None, "admin"),
                ids_row("sub-direct", Some("org-root"), "write"),
            ],
        ),
    );
    assert_eq!(ctr_lvl(&host, "sub-direct"), "admin");
    assert!(
        get_container_sync_watermark(
            &mut HostStoragePort::new(&host),
            &ContainerSyncLane::Documents("roster-ctr".to_owned())
        )
        .unwrap()
        .is_none()
    );
    assert_roster_doc_crawl_drains(&host, &mut state, done2);

    // 3. Parent downgrades back to `read` -> paired sweep reconciles `sub-direct` back to `write`.
    let _ = call_ok(&host, &mut state, "syncRequestCrawl", &json!({}));
    let (req3, _, body3) = step_until_parent_lanes_request(&host, &mut state);
    let _ = deliver_json(
        &host,
        &mut state,
        req3,
        200,
        &paired_batch_resp(
            &body3,
            &[
                ids_row("org-root", None, "read"),
                ids_row("sub-direct", Some("org-root"), "write"),
            ],
        ),
    );
    assert_eq!(ctr_lvl(&host, "sub-g"), "read");
    assert_eq!(ctr_lvl(&host, "sub-direct"), "write");
}

#[test]
fn wasm_partial_multipage_failure_evicts_citations_and_drains_roster_revalidation() {
    let (host, mut state) = setup_sync(true);
    seed_roster_hierarchy(&host, &mut state);
    let _ = state
        .sync
        .as_mut()
        .unwrap()
        .engine
        .held_citations_mut()
        .bundles
        .insert("c".repeat(64), json!({ "manifestHash": "c".repeat(64) }));

    let _ = call_ok(&host, &mut state, "syncRequestCrawl", &json!({}));
    let (req1, _, body1) = step_until_parent_lanes_request(&host, &mut state);
    let mut p1 = root_upgrade_batch_response(&body1);
    for r in p1["results"].as_array_mut().unwrap() {
        if r["laneId"] == "root" {
            r["page"]["hasMore"] = json!(true);
        }
    }
    let page2_step = deliver_json(&host, &mut state, req1, 200, &p1);
    let (req2, _, _, _) = first_http(&page2_step);
    let after_fail = deliver_json(
        &host,
        &mut state,
        req2,
        500,
        &json!({ "error": "transient_outage" }),
    );
    assert!(
        state
            .sync
            .as_ref()
            .unwrap()
            .engine
            .held_citations()
            .bundles
            .is_empty()
    );
    assert_roster_doc_crawl_drains(&host, &mut state, after_fail);
}

fn delta_with_child_and_fallback_resp(body: &Value, new_id: &str) -> Value {
    let mut results = Vec::new();
    for lane in body["lanes"].as_array().unwrap() {
        let lid = lane["laneId"].as_str().unwrap();
        if lane["idsOnly"].as_bool().unwrap_or(false) {
            results.push(json!({
                "laneId": lid,
                "idsPage": {
                    "items": [
                        ids_row("root-f", None, "read"),
                        ids_row("missing-other", None, "read")
                    ],
                    "hasMore": false,
                    "nextWatermark": Value::Null
                }
            }));
        } else if lid == "root" {
            results.push(json!({
                "laneId": "root",
                "page": {
                    "items": [{
                        "id": new_id, "organizationId": "org-1", "parentId": Value::Null,
                        "systemSlot": Value::Null, "metadataDocumentId": format!("meta-{new_id}"),
                        "effectiveAccessLevel": "write", "restorationId": Value::Null,
                        "hasChildContainers": true, "createdAt": T0, "updatedAt": T1
                    }],
                    "tombstones": [],
                    "hasMore": false,
                    "nextWatermark": { "id": new_id, "updatedAt": T1 }
                }
            }));
        } else {
            results.push(json!({
                "laneId": lid,
                "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": Value::Null }
            }));
        }
    }
    json!({ "results": results })
}

fn drain_until_child_parent_lane_requested(
    host: &NativeCallbackHost,
    state: &mut crate::WasmEngineState,
    mut step: Value,
    expected_lane_id: &str,
) -> bool {
    for _ in 0..8 {
        if !step["effects"]
            .as_array()
            .is_some_and(|es| es.iter().any(|e| e["type"] == "sendHttp"))
        {
            return false;
        }
        let (req_id, _, url, body) = first_http(&step);
        if url.ends_with("/containers/parent-lanes/query") {
            let lanes = body["lanes"].as_array().unwrap();
            if lanes.iter().any(|l| l["laneId"] == expected_lane_id) {
                return true;
            }
            step = deliver_json(host, state, req_id, 200, &paired_batch_resp(&body, &[]));
        } else {
            step = deliver_json(host, state, req_id, 200, &json!({ "results": [] }));
        }
    }
    false
}

fn start_drained_delta_into_fallback(
    new_id: &str,
) -> (NativeCallbackHost, crate::WasmEngineState, u64) {
    let (host, mut state) = setup_sync(true);
    seed_synced_ctr(&host, &mut state, "root-f", None, "read", true, None);
    save_root_wm(&host, "root-f", T0);
    let _ = call_ok(&host, &mut state, "syncRequestCrawl", &json!({}));
    let (req1, _, body1) = step_until_parent_lanes_request(&host, &mut state);
    let fb_step = deliver_json(
        &host,
        &mut state,
        req1,
        200,
        &delta_with_child_and_fallback_resp(&body1, new_id),
    );
    assert!(has_slice(&fb_step, "containers"));
    assert!(has_slice(&fb_step, "explorer"));
    let (fb_req, _, _, fb_body) = first_http(&fb_step);
    assert_eq!(fb_body["lanes"][0]["laneId"], ROOT_MEMBERSHIP_FULL_LANE_ID);
    (host, state, fb_req)
}

#[test]
fn wasm_drained_root_delta_preserves_child_crawl_on_fallback_500_and_offline() {
    // Part A: fallback returns HTTP 500 after `"root"` delta drained with a new root
    // that has children (`hasChildContainers: true`).
    let (host, mut state, fb_req) = start_drained_delta_into_fallback("shared-with-kids");
    let after_500 = deliver_json(
        &host,
        &mut state,
        fb_req,
        500,
        &json!({ "error": "fallback_outage" }),
    );
    assert!(
        drain_until_child_parent_lane_requested(
            &host,
            &mut state,
            after_500,
            "parent:shared-with-kids"
        ),
        "child crawl for drained root delta must survive fallback 500"
    );

    // Part B: device goes offline while fallback is in-flight after `"root"` drained.
    let (host2, mut state2, _) = start_drained_delta_into_fallback("shared-offline");
    let _ = call_ok(
        &host2,
        &mut state2,
        "syncSetOnline",
        &json!({ "online": false }),
    );
    let back_online = call_ok(
        &host2,
        &mut state2,
        "syncSetOnline",
        &json!({ "online": true }),
    );
    assert!(
        drain_until_child_parent_lane_requested(
            &host2,
            &mut state2,
            back_online,
            "parent:shared-offline"
        ),
        "child crawl for drained root delta must survive offline during fallback"
    );
}

#[test]
fn wasm_sweep_protocol_error_fails_root_lane_instead_of_completing() {
    let (host, mut state) = setup_sync(true);
    seed_synced_ctr(&host, &mut state, "root-f", None, "read", true, None);
    save_root_wm(&host, "root-f", T0);

    let _ = call_ok(&host, &mut state, "syncRequestCrawl", &json!({}));
    let (req1, _, body1) = step_until_parent_lanes_request(&host, &mut state);
    // Omit `ROOT_MEMBERSHIP_LANE_ID` from response -> protocol error on sweep lane.
    let results: Vec<Value> = body1["lanes"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|l| !l["idsOnly"].as_bool().unwrap_or(false))
        .map(|l| {
            json!({
                "laneId": l["laneId"],
                "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": Value::Null }
            })
        })
        .collect();
    let _ = deliver_json(&host, &mut state, req1, 200, &json!({ "results": results }));
    let status = call_ok(&host, &mut state, "syncStatus", &json!({}));
    assert_eq!(
        status["primaryAttention"].as_str(),
        Some("server_rejected"),
        "expected server_rejected attention on sweep protocol error, got {status}"
    );
    assert_eq!(status["treeReady"], json!(false));
}
