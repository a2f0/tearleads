//! End-to-end tests for step-driven local-intent replay lanes
//! (`container.create` foreign-signer refusal, `container.move` structural-refusal
//! reversion + notice), remote tape-driven `deleteContainer`, and
//! `syncRefreshRootLane`. Local seeding is in `tests_seed_local.rs`.
//! Companion destructive/replay tests (`slot_taken`, `path_too_deep`,
//! `document.placement`, remote `purgeContainer`/`emptyTrash`, and root-refresh
//! logout/error resets) live in `tests_intent_replay_extra.rs`.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::containers::{get_container, get_container_tombstone};
use tearleads_client::repos::intents::{
    LocalIntentLane, LocalIntentSyncStatus, list_all_local_intents, list_local_sync_notices,
};

#[path = "tests_rebuild_policy_caches.rs"]
pub(crate) mod rebuild_policy_caches;

use crate::containers::tests_remote_purge_placement::failing;
use crate::documents::tests_child_projection_fixtures::{
    build_container_fixture, build_container_fixture_impl, projection_batch,
};
use crate::host_bridge::{HostRng, HostStoragePort};
use crate::remote::tests_mutations::{ROOT_ID, upsert_root};
use crate::sync::tests_live_sync::{ORG_ID, RUNTIME_SEED, setup_authed_engine};
use crate::sync::tests_live_sync_fixtures::{
    LiveActor, build_doc_projection_fixture, call_ok, deliver_http_json, find_http_effect,
    install_credentials_with_foreign_signer,
};

#[test]
fn sync_refresh_root_lane_confirms_root_listing_generation() {
    let (host, mut state, _actor) = setup_authed_engine(false);
    let initial = call_ok(&host, &mut state, "syncStatus", &json!({}));
    assert_eq!(initial["rootListingConfirmed"], false);
    assert_eq!(initial["rootListingConfirmedGeneration"], 0);
    assert!(initial["rootListingConfirmedAt"].is_null());

    let started = call_ok(
        &host,
        &mut state,
        "syncRefreshRootLane",
        &json!({ "confirmRootChildListing": true }),
    );
    assert_eq!(started["rootRefreshInProgress"], true);
    let (req_id, method, url, req_body) = find_http_effect(&started).expect("root crawl HTTP");
    assert_eq!(method, "POST");
    assert!(
        url.contains("/containers/parent-lanes/query"),
        "unexpected url {url}"
    );
    let lane_id = req_body["lanes"][0]["laneId"].as_str().unwrap().to_owned();

    let settled = deliver_http_json(
        &host,
        &mut state,
        req_id,
        200,
        &json!({
            "results": [{
                "laneId": lane_id,
                "page": {
                    "items": [],
                    "tombstones": [],
                    "hasMore": false,
                    "nextWatermark": null
                }
            }]
        }),
    );
    assert_eq!(settled["rootListingConfirmed"], true);
    assert_eq!(settled["rootListingConfirmedGeneration"], 1);
    assert_eq!(settled["rootRefreshInProgress"], false);
    assert!(settled["rootListingConfirmedAt"].as_str().is_some());
}

#[test]
fn remote_delete_container_records_tombstone_and_404_maximal_fence() {
    let (host, mut state, _actor) = setup_authed_engine(true);
    upsert_root(&host, &mut state);
    let synced_child = "20000000-0000-4000-8000-000000000010";
    let _ = call_ok(
        &host,
        &mut state,
        "upsertContainer",
        &json!({
            "id": synced_child,
            "organizationId": ORG_ID,
            "parentId": ROOT_ID,
            "displayName": "RemoteFolder",
            "effectiveAccessLevel": "admin",
            "serverCreatedAt": "2026-04-07T00:00:01.000Z"
        }),
    );

    let start = crate::test_host::start_purge_rpc_proto(
        &host,
        &mut state,
        &crate::test_host::PurgeRpc::delete_container_under(synced_child, ROOT_ID),
    );
    // The signature names the folder's place, so that is read first.
    let req = crate::test_host::find_send_http_effect(&start)
        .expect("folder read")
        .clone();
    assert!(req.url.ends_with("/containers/writer-projections/query"));
    let body: Value = serde_json::from_slice(req.body.as_deref().unwrap()).unwrap();
    assert_eq!(body["containerIds"], json!([synced_child]));

    // 404 container_not_found still deletes locally and records tombstone fence.
    let gone = json!({ "status": 404, "code": "container_not_found", "error": "not found" });
    let gone = failing("containerId", synced_child, &gone);
    let done =
        crate::test_host::deliver_http_json_proto(&host, &mut state, req.request_id, 200, &gone);
    let wf = crate::test_host::last_remote_workflow_result(&done);
    assert_eq!(
        wf.kind(),
        tearleads_proto::engine::v1::RemoteWorkflowKind::ContainerDeletePurge
    );
    assert!(wf.ok);
    let mut storage = HostStoragePort::new(&host);
    assert!(get_container(&mut storage, synced_child).unwrap().is_none());
    let tomb = get_container_tombstone(&mut storage, synced_child).unwrap();
    assert!(tomb.is_some());
}

pub(crate) fn wrap_container_projection_batch(fixture: &Value, cid: &str) -> Value {
    let ctr_wire = &fixture["results"][0]["projection"]["authorizingContainerPaths"][0];
    let ctr_mh = ctr_wire["path"][0].as_str().unwrap().to_owned();
    let mut bundles = serde_json::Map::new();
    bundles.insert(ctr_mh.clone(), fixture["bundles"][&ctr_mh].clone());
    json!({
        "bundles": Value::Object(bundles),
        "omittedBundles": [],
        "policyEvidenceByOrganization": fixture["policyEvidenceByOrganization"],
        "results": [{
            "containerId": cid,
            "projection": ctr_wire,
            "metadataDocument": null
        }]
    })
}

#[test]
fn container_create_adoption_refuses_foreign_signer() {
    let (host, mut state, actor) = setup_authed_engine(false);
    let foreign = LiveActor::new(99, ORG_ID, "foreign-user-1", "foreign-dev-1");
    install_credentials_with_foreign_signer(&host, &mut state, &actor, &foreign, RUNTIME_SEED);
    upsert_root(&host, &mut state);
    let root_proj_fixture = build_doc_projection_fixture(
        &host,
        ORG_ID,
        ROOT_ID,
        "30000000-0000-4000-8000-000000000001",
        &actor,
    );

    let created = call_ok(
        &host,
        &mut state,
        "createChildContainer",
        &json!({
            "parentId": ROOT_ID,
            "organizationId": ORG_ID,
            "name": "Collisions",
            "runtimePeerSeed": RUNTIME_SEED,
        }),
    );
    let child_id = created["container"]["id"].as_str().unwrap().to_owned();

    let step1 = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (req1, method1, url1, _) = find_http_effect(&step1).expect("parent projection fetch");
    assert_eq!(method1, "POST");
    assert!(
        url1.contains("/containers/writer-projections/query"),
        "got {url1}"
    );

    let step2 = deliver_http_json(
        &host,
        &mut state,
        req1,
        200,
        &wrap_container_projection_batch(&root_proj_fixture.projection, ROOT_ID),
    );
    let (req2, method2, url2, _) =
        find_http_effect(&step2).expect("POST /containers/with-metadata-document");
    assert_eq!(method2, "POST");
    assert!(
        url2.contains("/containers/with-metadata-document"),
        "got {url2}"
    );

    let step3 = deliver_http_json(
        &host,
        &mut state,
        req2,
        409,
        &json!({ "code": "container_already_exists", "error": "already exists" }),
    );
    let (req3, method3, url3, _) = find_http_effect(&step3).expect("adoption projection fetch");
    assert_eq!(method3, "POST");
    assert!(
        url3.contains("/containers/writer-projections/query"),
        "got {url3}"
    );

    let foreign_fixture = build_doc_projection_fixture(
        &host,
        ORG_ID,
        &child_id,
        "30000000-0000-4000-8000-000000000002",
        &foreign,
    );
    let step4 = deliver_http_json(
        &host,
        &mut state,
        req3,
        200,
        &wrap_container_projection_batch(&foreign_fixture.projection, &child_id),
    );
    assert!(step4["pendingHttpRequestId"].is_null());
    let mut storage = HostStoragePort::new(&host);
    let intents: Vec<_> = list_all_local_intents(&mut storage, 100)
        .unwrap()
        .into_iter()
        .filter(|i| i.lane == LocalIntentLane::ContainerCreate)
        .collect();
    assert_eq!(intents.len(), 1);
    assert_eq!(intents[0].sync_status, LocalIntentSyncStatus::Blocked);
    assert_eq!(
        intents[0].failure_code.as_deref(),
        Some("foreign_container_create")
    );
}

#[test]
fn container_move_structural_refusal_reverts_and_records_sync_notice() {
    let (host, mut state, actor) = setup_authed_engine(true);
    let src_id = ROOT_ID;
    let dst_id = "20000000-0000-4000-8000-000000000020";
    let child_id = "20000000-0000-4000-8000-000000000021";
    for (id, parent, name) in [
        (src_id, Value::Null, "Root"),
        (dst_id, json!(src_id), "Dest"),
        (child_id, json!(src_id), "Movable"),
    ] {
        let _ = call_ok(
            &host,
            &mut state,
            "upsertContainer",
            &json!({
                "id": id,
                "organizationId": ORG_ID,
                "parentId": parent,
                "displayName": name,
                "effectiveAccessLevel": "admin",
                "serverCreatedAt": "2026-04-07T00:00:00.000Z"
            }),
        );
    }
    let _ = call_ok(
        &host,
        &mut state,
        "moveContainer",
        &json!({ "containerId": child_id, "targetParentId": dst_id }),
    );
    let step1 = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (req1, method1, url1, _) = find_http_effect(&step1).expect("move projection fetch");
    assert_eq!(method1, "POST");
    assert!(
        url1.contains("/containers/writer-projections/query"),
        "got {url1}"
    );

    let mut rng = HostRng::new(&host);
    let root_fix = build_container_fixture(&mut rng, ORG_ID, src_id, &actor);
    let parent = Some((src_id, &root_fix));
    let [child_fix, dst_fix] = [child_id, dst_id]
        .map(|id| build_container_fixture_impl(&mut rng, ORG_ID, id, parent, None, &actor, None));
    let mut both = projection_batch(ORG_ID, &[&root_fix, &child_fix]);
    let dst_batch = projection_batch(ORG_ID, &[&root_fix, &dst_fix]);
    for (hash, bundle) in dst_batch["bundles"].as_object().unwrap() {
        both["bundles"][hash] = bundle.clone();
    }
    both["results"]
        .as_array_mut()
        .unwrap()
        .push(dst_batch["results"][0].clone());
    let step_move = deliver_http_json(&host, &mut state, req1, 200, &both);
    let (req2, method2, url2, _) = find_http_effect(&step_move).expect("move submit");
    assert_eq!(method2, "POST");
    assert!(
        url2.ends_with(&format!("/containers/{child_id}/move")),
        "got {url2}"
    );

    // Serve 409 container_path_too_deep on POST /move after verifying source is still under src_id.
    let step2 = deliver_http_json(
        &host,
        &mut state,
        req2,
        409,
        &json!({ "code": "container_path_too_deep", "error": "too deep" }),
    );
    assert!(step2["pendingHttpRequestId"].is_null());

    // Parent must be reverted to src_id and a local_sync_notice recorded!
    let mut storage = HostStoragePort::new(&host);
    let ctr = get_container(&mut storage, child_id).unwrap().unwrap();
    assert_eq!(ctr.parent_id.as_deref(), Some(src_id));
    let intents: Vec<_> = list_all_local_intents(&mut storage, 100)
        .unwrap()
        .into_iter()
        .filter(|i| i.lane == LocalIntentLane::ContainerMove)
        .collect();
    assert_eq!(intents.len(), 0);
    let notices = list_local_sync_notices(&mut storage).unwrap();
    assert_eq!(notices.len(), 1);
    assert_eq!(notices[0].object_id, child_id);
    assert_eq!(notices[0].refusal_code, "path_too_deep");
}
