//! Companion tests for local-intent replay and root-refresh paths:
//! - `RootListingRefreshState` logout reset, failure exit, and `confirmRootChildListing`
//! - `container.create` `slot_taken` and `path_too_deep` holds without tight-looping
//! - `document.placement` link/unlink replay + 4xx parking.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_core::keying::base64::decode_canonical_base64;

use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests_live_sync::{ORG_ID, setup_authed_engine};
use crate::tests_live_sync_fixtures::{call_ok, deliver_http_json, find_http_effect};
use crate::tests_mutations::ROOT_ID;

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

pub(crate) fn empty_parent_pages_for_request(status: &Value) -> Value {
    let body: Value = serde_json::from_str(&first_http_body_utf8(status)).unwrap();
    let results: Vec<Value> = body["lanes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|lane| {
            let lane_id = lane["laneId"].as_str().unwrap();
            if lane["idsOnly"].as_bool().unwrap_or(false) {
                json!({
                    "laneId": lane_id,
                    "idsPage": { "items": [], "hasMore": false, "nextWatermark": null }
                })
            } else {
                json!({
                    "laneId": lane_id,
                    "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": null }
                })
            }
        })
        .collect();
    json!({ "results": results })
}

pub(crate) fn first_http_body_utf8(status: &Value) -> String {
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

    // 1. Known root + root lane batch together into one request when already in SQLite,
    //    and a newly discovered root from `root` still waits for its follow-up child crawl.
    let s1 = call_ok(
        &host,
        &mut state,
        "syncRefreshRootLane",
        &json!({ "confirmRootChildListing": true, "organizationId": ORG_ID }),
    );
    assert_eq!(s1["rootRefreshInProgress"], true);
    let (req1, _, _, _) = find_http_effect(&s1).expect("batched root + known root child crawl");
    let new_root_id = "10000000-0000-4000-8000-000000000099";
    let body1: Value = serde_json::from_str(&first_http_body_utf8(&s1)).unwrap();
    let lane_ids: Vec<&str> = body1["lanes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|l| l["laneId"].as_str().unwrap())
        .collect();
    assert!(lane_ids.contains(&"root"));
    assert!(lane_ids.contains(&format!("parent:{ROOT_ID}").as_str()));
    let s2 = deliver_http_json(
        &host,
        &mut state,
        req1,
        200,
        &json!({
            "results": [
                {
                    "laneId": "root",
                    "page": {
                        "items": [{
                            "id": new_root_id,
                            "organizationId": ORG_ID,
                            "parentId": Value::Null,
                            "metadataDocumentId": new_root_id,
                            "systemSlot": Value::Null,
                            "accessEpoch": 1,
                            "accessStateHash": "a".repeat(64),
                            "hasChildContainers": false,
                            "effectiveAccessLevel": "admin",
                            "createdAt": "2026-04-07T00:00:00.000Z",
                            "updatedAt": "2026-04-07T00:00:00.000Z"
                        }],
                        "tombstones": [],
                        "hasMore": false,
                        "nextWatermark": null
                    }
                },
                {
                    "laneId": format!("parent:{ROOT_ID}"),
                    "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": null }
                }
            ]
        }),
    );
    assert_eq!(s2["rootListingConfirmed"], false);
    assert_eq!(s2["rootRefreshInProgress"], true);
    let (req2, _, _, _) = find_http_effect(&s2).expect("newly discovered root child lane crawl");
    let s3 = deliver_http_json(
        &host,
        &mut state,
        req2,
        200,
        &empty_parent_page(&format!("parent:{new_root_id}")),
    );
    assert_eq!(s3["rootListingConfirmed"], true);
    assert_eq!(s3["rootListingConfirmedGeneration"], 1);
    assert_eq!(s3["rootRefreshInProgress"], false);
    if let Some((doc_req, _, _, _)) = find_http_effect(&s3) {
        let _ = deliver_http_json(
            &host,
            &mut state,
            doc_req,
            200,
            &json!({
                "results": [{
                    "laneId": format!("docs:{new_root_id}"),
                    "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": null }
                }]
            }),
        );
    }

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
fn stale_inflight_root_crawl_ignored_by_refresh_epoch() {
    for (stale_fails, confirm_child) in [(true, true), (false, false)] {
        let (host, mut state, _actor) = setup_authed_engine(false);
        upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
        let _ = call_ok(&host, &mut state, "syncRequestCrawl", &json!({}));
        let stale_step = call_ok(&host, &mut state, "syncStep", &json!({}));
        let (stale_req, _, _, _) = find_http_effect(&stale_step).expect("epoch-0 root crawl");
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
            (200, empty_parent_pages_for_request(&stale_step))
        };
        let mut cur = deliver_http_json(&host, &mut state, stale_req, code, &body);
        assert_eq!(cur["rootRefreshInProgress"], true);
        assert_eq!(cur["rootListingConfirmed"], false);
        for _ in 0..4 {
            let Some((rid, _, _, _)) = find_http_effect(&cur) else {
                break;
            };
            let resp = empty_parent_pages_for_request(&cur);
            cur = deliver_http_json(&host, &mut state, rid, 200, &resp);
        }
        assert_eq!(cur["rootListingConfirmed"], true);
        assert_eq!(cur["rootRefreshInProgress"], false);
    }
}

fn step_and_refuse_create(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    child_id: &str,
    status: u16,
    code: &str,
    expected: &str,
) -> Value {
    use crate::host_bridge::HostStoragePort;
    use tearleads_client::repos::intent_ops::get_local_intent;
    use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentSyncStatus};
    let step = call_ok(host, state, "syncStep", &json!({}));
    let (req, _, url, _) = find_http_effect(&step).expect("child projection query");
    assert!(
        url.contains("/containers/writer-projections/query")
            && first_http_body_utf8(&step).contains(child_id)
    );
    // Simulate a slow >1s round trip so cooldown must be measured from completion time.
    host.advance_ms(1_500);
    let delivered = deliver_http_json(
        host,
        state,
        req,
        status,
        &json!({ "code": code, "error": code }),
    );
    let mut storage = HostStoragePort::new(host);
    let intent = get_local_intent(&mut storage, LocalIntentLane::ContainerCreate, child_id)
        .unwrap()
        .unwrap();
    assert_eq!(intent.sync_status, LocalIntentSyncStatus::Pending);
    assert_eq!(intent.failure_code.as_deref(), Some(expected));
    delivered
}

fn hydrated_child(host: &NativeCallbackHost, state: &mut WasmEngineState, name: &str) -> String {
    let cid = crate::tests_create_adoption_recovery::create_child_id(host, state, ROOT_ID, name);
    upsert_synced_ctr(host, state, &cid, Some(ROOT_ID), name, None);
    cid
}

#[test]
fn hydrated_create_adoption_retries_after_403_2fa_and_409_and_rearms_after_backoff() {
    use crate::host_bridge::HostStoragePort;
    use tearleads_client::repos::intent_ops::get_local_intent;
    use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentSyncStatus};

    const OTHER_ROOT: &str = "20000000-0000-4000-8000-000000000088";
    let (host, mut state, _actor) = setup_authed_engine(true);
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    let _ = call_ok(
        &host,
        &mut state,
        "upsertContainer",
        &json!({ "id": OTHER_ROOT, "organizationId": "org-other", "parentId": null, "displayName": "OtherRoot", "effectiveAccessLevel": "admin", "serverCreatedAt": "2026-04-07T00:00:00.000Z" }),
    );
    let child_id = hydrated_child(&host, &mut state, "Hydrated2faRecover");
    host.advance_ms(10);
    let sibling_id = call_ok(
        &host,
        &mut state,
        "createChildContainer",
        &json!({ "parentId": OTHER_ROOT, "organizationId": "org-other", "name": "SiblingOrgFolder", "runtimePeerSeed": "peer-sibling" }),
    )["container"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    // 1. Slow 1.5s 403 2FA enters completion-time cooldown; sibling_id runs immediately.
    let after_403 = step_and_refuse_create(
        &host,
        &mut state,
        &child_id,
        403,
        "organization_two_factor_required",
        "two_factor_required",
    );
    let (sib_req, _, sib_url, _) = find_http_effect(&after_403)
        .expect("sibling create must not be head-of-line blocked by cooling-down adoption");
    let sib_body = first_http_body_utf8(&after_403);
    assert!(
        sib_url.contains("/containers/writer-projections/query")
            && sib_body.contains(OTHER_ROOT)
            && !sib_body.contains(&child_id)
    );
    let after_sib = deliver_http_json(
        &host,
        &mut state,
        sib_req,
        403,
        &json!({ "code": "container_write_forbidden", "error": "forbidden" }),
    );
    assert!(after_sib["pendingHttpRequestId"].is_null());
    let mut storage = HostStoragePort::new(&host);
    assert_eq!(
        get_local_intent(&mut storage, LocalIntentLane::ContainerCreate, &sibling_id)
            .unwrap()
            .unwrap()
            .sync_status,
        LocalIntentSyncStatus::Denied
    );

    // 2. Slow 1.5s 409 backs off cleanly without hot-looping.
    host.advance_ms(60_000);
    let after_409 = step_and_refuse_create(
        &host,
        &mut state,
        &child_id,
        409,
        "container_projection_state_invalid",
        "server_rejected",
    );
    assert!(after_409["pendingHttpRequestId"].is_null());

    // 3. Two slow refused creates must back off even when 2nd pass outlasts 1st cooldown.
    let child_b = hydrated_child(&host, &mut state, "Hydrated2faSecond");
    host.advance_ms(60_000);
    let after_a2 = step_and_refuse_create(
        &host,
        &mut state,
        &child_id,
        403,
        "organization_two_factor_required",
        "two_factor_required",
    );
    let (req_b, _, url_b, _) = find_http_effect(&after_a2).expect("second create runs immediately");
    assert!(
        url_b.contains("/containers/writer-projections/query")
            && first_http_body_utf8(&after_a2).contains(&child_b)
    );
    host.advance_ms(10_000);
    let after_b = deliver_http_json(
        &host,
        &mut state,
        req_b,
        403,
        &json!({ "code": "organization_two_factor_required", "error": "2fa" }),
    );
    assert!(
        after_b["pendingHttpRequestId"].is_null(),
        "two slow refused creates must back off"
    );

    host.advance_ms(60_000);
    let s3 = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (_, _, url3, _) = find_http_effect(&s3).expect("projection query 3 after recovery");
    assert!(url3.contains("/containers/writer-projections/query"));
}

#[test]
fn deleted_create_widens_to_remaining_org_parents_once_per_parked_revision() {
    use std::collections::BTreeSet;
    use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
    use tearleads_client::repos::intents::{LocalIntentSyncStatus, upsert_local_intent};

    use crate::host_bridge::HostStoragePort;
    use crate::sync_intent_reconcile::collect_widened_org_parents_for_deleted_creates;
    use crate::sync_intent_reconcile::tests::{make_ctr, seed_create_intent_only};

    let (host, _state) = crate::tests_mutations::setup_local_root();
    let mut storage = HostStoragePort::new(&host);
    let now = "2026-04-07T00:03:00.000Z";
    for (id, synced) in [
        ("folder-a", true),
        ("folder-b", true),
        ("archive", true),
        ("trash", true),
        ("local-only", false),
    ] {
        upsert_container(&mut storage, &make_ctr(id, "root-1", None, synced, now)).unwrap();
    }
    let mut other_org = make_ctr("other-org-folder", "other-root", None, true, now);
    other_org.organization_id = "org-2".to_owned();
    upsert_container(&mut storage, &other_org).unwrap();
    let mut root_ctr = make_ctr("root-1", "root-1", None, true, now);
    root_ctr.parent_id = None;
    upsert_container(&mut storage, &ContainerRecord { ..root_ctr }).unwrap();

    let mut rec = seed_create_intent_only(
        &mut storage,
        "child-del",
        "folder-a",
        LocalIntentSyncStatus::Unavailable,
        Some("destination_deleted"),
        now,
    );
    rec.source_container_id = Some("folder-b".to_owned());
    upsert_local_intent(&mut storage, &rec).unwrap();

    let mut widened = BTreeSet::new();
    let first: Vec<String> =
        collect_widened_org_parents_for_deleted_creates(&mut storage, "folder-a", &mut widened)
            .into_iter()
            .collect();
    assert_eq!(first, vec!["archive", "root-1", "trash"]);
    assert!(
        collect_widened_org_parents_for_deleted_creates(&mut storage, "folder-b", &mut widened)
            .is_empty(),
        "must not re-widen the same parked revision"
    );
    rec.updated_at = "2026-04-07T00:04:00.000Z".to_owned();
    upsert_local_intent(&mut storage, &rec).unwrap();
    let second: Vec<String> =
        collect_widened_org_parents_for_deleted_creates(&mut storage, "folder-a", &mut widened)
            .into_iter()
            .collect();
    assert_eq!(second, vec!["archive", "root-1", "trash"]);
}
