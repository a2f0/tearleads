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

#[test]
fn hydrated_create_adoption_retries_after_403_2fa_and_409_and_rearms_after_backoff() {
    use crate::host_bridge::HostStoragePort;
    use crate::tests_create_adoption_recovery::create_child_id;
    use tearleads_client::repos::intent_ops::get_local_intent;
    use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentSyncStatus};

    let (host, mut state, _actor) = setup_authed_engine(true);
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    let child_id = create_child_id(&host, &mut state, ROOT_ID, "Hydrated2faRecover");
    upsert_synced_ctr(
        &host,
        &mut state,
        &child_id,
        Some(ROOT_ID),
        "Hydrated2faRecover",
        None,
    );

    let mut storage = HostStoragePort::new(&host);
    for (status, api_code, expected_code) in [
        (
            403,
            "organization_two_factor_required",
            "two_factor_required",
        ),
        (409, "container_projection_state_invalid", "server_rejected"),
    ] {
        let step = call_ok(&host, &mut state, "syncStep", &json!({}));
        let (req, _, url, _) = find_http_effect(&step).expect("projection query");
        assert!(url.contains("/containers/writer-projections/query"));
        let delivered = deliver_http_json(
            &host,
            &mut state,
            req,
            status,
            &json!({ "code": api_code, "error": api_code }),
        );
        assert!(
            delivered["pendingHttpRequestId"].is_null(),
            "must back off instead of hot-looping"
        );
        let intent = get_local_intent(&mut storage, LocalIntentLane::ContainerCreate, &child_id)
            .unwrap()
            .unwrap();
        assert_eq!(intent.sync_status, LocalIntentSyncStatus::Pending);
        assert_eq!(intent.failure_code.as_deref(), Some(expected_code));
        host.advance_ms(60_000);
    }

    let s3 = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (_, _, url3, _) = find_http_effect(&s3).expect("projection query 3 after recovery");
    assert!(url3.contains("/containers/writer-projections/query"));
}
