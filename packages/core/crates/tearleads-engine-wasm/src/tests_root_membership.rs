#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::documents::{get_document, replace_document_container_links};
use tearleads_client::repos::watermarks::{
    ContainerSyncLane, ContainerSyncWatermark, get_container_sync_watermark,
    get_document_lane_revalidation, save_container_sync_watermark,
};
use tearleads_core::keying::container::derive_organization_roster_profile_container_system_slot;

use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests_remote_auth_ops::{call_ok, deliver_json, first_http, setup_sync};
use crate::tests_root_membership_sweep::{has_slice, ids_row, paired_batch_resp, save_root_wm};

pub(crate) const T0: &str = "2026-04-01T00:00:00.000Z";
pub(crate) const T1: &str = "2026-04-01T00:01:00.000Z";

pub(crate) fn seed_synced_ctr(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    id: &str,
    parent_id: Option<&str>,
    level: &str,
    root_member: bool,
    system_slot: Option<&str>,
) {
    let _ = call_ok(
        host,
        state,
        "upsertContainer",
        &json!({
            "id": id,
            "organizationId": "org-1",
            "parentId": parent_id,
            "metadataDocumentId": format!("meta-{id}"),
            "systemSlot": system_slot,
            "displayName": id,
            "effectiveAccessLevel": level,
            "rootLaneMember": root_member,
            "serverCreatedAt": T0,
            "serverUpdatedAt": T0,
        }),
    );
}

pub(crate) fn seed_synced_doc(
    host: &NativeCallbackHost,
    local_id: &str,
    server_id: &str,
    level: &str,
) {
    let mut storage = HostStoragePort::new(host);
    let _ = storage
        .exec(&SqlQuery {
            sql: r#"INSERT INTO "documents" (
                      app_kind, local_id, document_id, access_epoch, access_state_hash,
                      effective_access_level, snapshot_end_version, restored_from_backup, updated_at
                    ) VALUES ('documents', ?1, ?2, 1, ?3, ?4, '', 0, ?5)"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(local_id.to_owned()),
                SqlValue::Text(server_id.to_owned()),
                SqlValue::Text("a".repeat(64)),
                SqlValue::Text(level.to_owned()),
                SqlValue::Text(T0.to_owned()),
            ],
        })
        .unwrap();
}

pub(crate) fn step_until_parent_lanes_request(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
) -> (u64, String, Value) {
    let mut step = call_ok(host, state, "syncStep", &json!({}));
    let (req_id, _m, url, body) = first_http(&step);
    if !url.contains("/organization-memberships") {
        return (req_id, url, body);
    }
    step = deliver_json(
        host,
        state,
        req_id,
        200,
        &json!({ "memberships": [], "revision": "rev-0" }),
    );
    if step["pendingHttpRequestId"].is_null() {
        step = call_ok(host, state, "syncStep", &json!({}));
    }
    let (next_id, _m2, next_url, next_body) = first_http(&step);
    (next_id, next_url, next_body)
}

pub(crate) fn assert_roster_doc_crawl_drains(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    mut step: Value,
) {
    for _ in 0..6 {
        let has_http = step["effects"]
            .as_array()
            .is_some_and(|arr| arr.iter().any(|e| e["type"] == "sendHttp"));
        if !has_http {
            step = call_ok(host, state, "syncStep", &json!({}));
            if !step["effects"]
                .as_array()
                .is_some_and(|arr| arr.iter().any(|e| e["type"] == "sendHttp"))
            {
                break;
            }
        }
        let (rid, _m, u, b) = first_http(&step);
        if u.ends_with("/containers/documents/query")
            && let Some(lane) = b["lanes"]
                .as_array()
                .and_then(|ls| ls.iter().find(|l| l["laneId"] == "docs:roster-ctr"))
        {
            assert!(lane["watermark"].is_null());
            let done = deliver_json(
                host,
                state,
                rid,
                200,
                &json!({
                    "results": [{
                        "laneId": "docs:roster-ctr",
                        "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": Value::Null }
                    }]
                }),
            );
            // A discovered link can change what a contact allows.
            assert!(has_slice(&done, "explorer") && has_slice(&done, "contacts"));
            return;
        }
        step = deliver_json(host, state, rid, 200, &json!({ "results": [] }));
    }
    panic!("expected WasmSyncRuntime to queue and execute docs:roster-ctr crawl");
}

pub(crate) fn root_upgrade_batch_response(root_body: &Value) -> Value {
    let results: Vec<Value> = root_body["lanes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|lane| {
            let lid = lane["laneId"].as_str().unwrap();
            if lid == "root" {
                json!({
                    "laneId": "root",
                    "page": {
                        "items": [{
                            "id": "org-root",
                            "organizationId": "org-1",
                            "parentId": Value::Null,
                            "systemSlot": Value::Null,
                            "metadataDocumentId": "meta-org-root",
                            "effectiveAccessLevel": "admin",
                            "restorationId": Value::Null,
                            "hasChildContainers": false,
                            "createdAt": T0,
                            "updatedAt": T1,
                        }],
                        "tombstones": [],
                        "hasMore": false,
                        "nextWatermark": { "id": "org-root", "updatedAt": T1 },
                    }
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

pub(crate) fn seed_roster_hierarchy(host: &NativeCallbackHost, state: &mut WasmEngineState) {
    let roster_slot = derive_organization_roster_profile_container_system_slot("org-1").unwrap();
    seed_synced_ctr(host, state, "org-root", None, "read", true, None);
    seed_synced_ctr(
        host,
        state,
        "roster-ctr",
        Some("org-root"),
        "read",
        false,
        Some(&roster_slot),
    );
    seed_synced_ctr(host, state, "sub-g", Some("org-root"), "read", false, None);
    seed_synced_doc(host, "loc-n", "srv-n", "read");
    let mut storage = HostStoragePort::new(host);
    replace_document_container_links(&mut storage, "srv-n", &["sub-g"], T0).unwrap();
    let wm = ContainerSyncWatermark {
        watermark_updated_at: T0.to_owned(),
        watermark_id: "d0".to_owned(),
        updated_at: T0.to_owned(),
    };
    let _ = save_container_sync_watermark(
        &mut storage,
        &ContainerSyncLane::Documents("roster-ctr".to_owned()),
        &wm,
        Some(T0),
    )
    .unwrap();
}

#[test]
fn wasm_parent_lane_access_change_evicts_citations_enqueues_roster_crawl_and_invalidates_docs() {
    let (host, mut state) = setup_sync(true);
    seed_roster_hierarchy(&host, &mut state);
    let _ = state
        .sync
        .as_mut()
        .unwrap()
        .engine
        .held_citations_mut()
        .bundles
        .insert("b".repeat(64), json!({ "manifestHash": "b".repeat(64) }));

    let _ = call_ok(&host, &mut state, "syncRequestCrawl", &json!({}));
    let (root_req_id, root_url, root_body) = step_until_parent_lanes_request(&host, &mut state);
    assert!(root_url.ends_with("/containers/parent-lanes/query"));
    let completed = deliver_json(
        &host,
        &mut state,
        root_req_id,
        200,
        &root_upgrade_batch_response(&root_body),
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
    assert!(has_slice(&completed, "documents"));
    // Contacts show the access of their documents.
    assert!(has_slice(&completed, "contacts"));
    {
        let mut storage = HostStoragePort::new(&host);
        assert_eq!(
            get_container(&mut storage, "sub-g")
                .unwrap()
                .unwrap()
                .effective_access_level,
            "admin"
        );
        assert_eq!(
            get_document(&mut storage, "documents", "loc-n")
                .unwrap()
                .unwrap()
                .effective_access_level,
            "admin"
        );
        assert!(
            get_container_sync_watermark(
                &mut storage,
                &ContainerSyncLane::Documents("roster-ctr".to_owned())
            )
            .unwrap()
            .is_none()
        );
        assert!(
            get_document_lane_revalidation(&mut storage, "roster-ctr")
                .unwrap()
                .is_some()
        );
    }
    assert_roster_doc_crawl_drains(&host, &mut state, completed);
}

fn root_page2_fail_with_fallback_response() -> Value {
    use tearleads_engine::sync::containers::ROOT_MEMBERSHIP_FULL_LANE_ID;
    json!({
        "results": [
            { "laneId": "root", "failure": { "status": 409, "error": "root_page2_fail" } },
            {
                "laneId": ROOT_MEMBERSHIP_FULL_LANE_ID,
                "page": {
                    "items": [{
                        "id": "fb-child-root", "organizationId": "org-1", "parentId": Value::Null,
                        "systemSlot": Value::Null, "metadataDocumentId": "meta-fb-child-root",
                        "effectiveAccessLevel": "write", "restorationId": Value::Null,
                        "hasChildContainers": true, "createdAt": T0, "updatedAt": T1
                    }],
                    "tombstones": [],
                    "hasMore": false,
                    "nextWatermark": { "id": "fb-child-root", "updatedAt": T1 }
                }
            }
        ]
    })
}

fn has_pending_metadata_sync(state: &WasmEngineState, cid: &str, mid: &str) -> bool {
    state
        .sync
        .as_ref()
        .unwrap()
        .pending_metadata_syncs
        .values()
        .any(|(c, m)| c == cid && m == mid)
}

fn drain_fallback_followups(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    mut step: Value,
    child_lane_id: &str,
    cid: &str,
    mid: &str,
) -> (bool, bool) {
    let mut saw_child_crawl = false;
    for _ in 0..8 {
        if saw_child_crawl && has_pending_metadata_sync(state, cid, mid) {
            break;
        }
        if !step["effects"]
            .as_array()
            .is_some_and(|es| es.iter().any(|e| e["type"] == "sendHttp"))
        {
            step = call_ok(host, state, "syncStep", &json!({}));
            if !step["effects"]
                .as_array()
                .is_some_and(|es| es.iter().any(|e| e["type"] == "sendHttp"))
            {
                break;
            }
        }
        let (rid, _, url, body) = first_http(&step);
        if url.ends_with("/containers/parent-lanes/query") {
            let lanes = body["lanes"].as_array().unwrap();
            saw_child_crawl |= lanes.iter().any(|l| l["laneId"] == child_lane_id);
            step = deliver_json(host, state, rid, 200, &paired_batch_resp(&body, &[]));
        } else if url.ends_with("/containers/documents/query") {
            let res: Vec<Value> = body["lanes"]
                .as_array()
                .unwrap()
                .iter()
                .map(|l| {
                    json!({
                        "laneId": l["laneId"],
                        "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": Value::Null }
                    })
                })
                .collect();
            step = deliver_json(host, state, rid, 200, &json!({ "results": res }));
        } else {
            step = deliver_json(host, state, rid, 200, &json!({ "results": [] }));
        }
    }
    (saw_child_crawl, has_pending_metadata_sync(state, cid, mid))
}

#[test]
fn wasm_root_page2_failure_still_flushes_committed_fallback_metadata_and_child_crawl() {
    use tearleads_engine::sync::containers::{
        ROOT_MEMBERSHIP_FULL_LANE_ID, ROOT_MEMBERSHIP_LANE_ID,
    };

    let (host, mut state) = setup_sync(true);
    seed_synced_ctr(&host, &mut state, "org-root", None, "read", true, None);
    save_root_wm(&host, "org-root", T0);

    // Round 1: `"root"` returns page 1 (`hasMore: true`) while `"root:membership"`
    // discovers missing `"fb-child-root"` and starts `"root:membership-full"`.
    let _ = call_ok(&host, &mut state, "syncRequestCrawl", &json!({}));
    let (req1, _, body1) = step_until_parent_lanes_request(&host, &mut state);
    assert!(
        body1["lanes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|l| l["laneId"] == ROOT_MEMBERSHIP_LANE_ID)
    );
    let r1_results: Vec<Value> = body1["lanes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|lane| {
            let lid = lane["laneId"].as_str().unwrap();
            if lid == "root" {
                json!({
                    "laneId": "root",
                    "page": {
                        "items": [], "tombstones": [], "hasMore": true,
                        "nextWatermark": { "id": "org-root", "updatedAt": T1 }
                    }
                })
            } else if lid == ROOT_MEMBERSHIP_LANE_ID {
                json!({
                    "laneId": ROOT_MEMBERSHIP_LANE_ID,
                    "idsPage": {
                        "items": [
                            ids_row("org-root", None, "read"),
                            ids_row("fb-child-root", None, "write")
                        ],
                        "hasMore": false, "nextWatermark": Value::Null
                    }
                })
            } else {
                json!({
                    "laneId": lid,
                    "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": Value::Null }
                })
            }
        })
        .collect();
    let step2 = deliver_json(
        &host,
        &mut state,
        req1,
        200,
        &json!({ "results": r1_results }),
    );
    let (req2, _, _, body2) = first_http(&step2);
    let lanes2 = body2["lanes"].as_array().unwrap();
    assert!(lanes2.iter().any(|l| l["laneId"] == "root"));
    assert!(
        lanes2
            .iter()
            .any(|l| l["laneId"] == ROOT_MEMBERSHIP_FULL_LANE_ID)
    );

    // Round 2: `"root"` page 2 fails while `"root:membership-full"` commits `"fb-child-root"`.
    let after_r2 = deliver_json(
        &host,
        &mut state,
        req2,
        200,
        &root_page2_fail_with_fallback_response(),
    );
    assert!(has_slice(&after_r2, "containers") && has_slice(&after_r2, "explorer"));
    assert!(
        get_container(&mut HostStoragePort::new(&host), "fb-child-root")
            .unwrap()
            .is_some()
    );
    let (saw_child_crawl, saw_metadata_sync) = drain_fallback_followups(
        &host,
        &mut state,
        after_r2,
        "parent:fb-child-root",
        "fb-child-root",
        "meta-fb-child-root",
    );
    assert!(
        saw_child_crawl,
        "committed fallback child crawl must be requested even when root page 2 fails"
    );
    assert!(
        saw_metadata_sync,
        "committed fallback metadata sync must be requested even when root page 2 fails"
    );
}
