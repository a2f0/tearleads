//! A folder move whose answer was lost is taken back or checked on the server too.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus};

use tearleads_proto::engine::v1::CancelContainerMoveResponse;

use crate::documents::tests_child_projection_fixtures::{
    build_container_fixture, build_container_fixture_impl, projection_batch,
};
use crate::documents::tests_moved_note_place::nothing_listed;
use crate::host_bridge::{HostRng, HostStoragePort};
use crate::remote::tests_mutations::ROOT_ID;
use crate::session_state::WasmEngineState;
use crate::sync::intents::tests_intent_replay_extra::upsert_synced_ctr;
use crate::sync::intents::tests_intent_undo_after_send::{assert_next_is_a_read, lose_the_answer};
use crate::sync::tests_live_sync::{ORG_ID, setup_acknowledged_engine};
use crate::sync::tests_live_sync_fixtures::{call_ok, deliver_http_json, find_http_effect};
use crate::test_host::{NativeCallbackHost, cancel_container_move_proto};

const FOLDER_READ: &str = "/containers/writer-projections/query";
const MOVED: &str = "20000000-0000-4000-8000-0000000000a1";
const TEAM: &str = "20000000-0000-4000-8000-0000000000a2";
const TS: &str = "2026-04-07T00:00:00.000Z";

fn listed_under_root(id: &str, meta_doc_id: &str) -> Value {
    json!({
        "id": id, "organizationId": ORG_ID, "parentId": ROOT_ID,
        "effectiveAccessLevel": "admin", "metadataDocumentId": meta_doc_id,
        "systemSlot": null, "hasChildContainers": false, "metadataUpdateCount": 0,
        "createdAt": TS, "updatedAt": TS,
    })
}

fn move_to(host: &NativeCallbackHost, state: &mut WasmEngineState, target: &str) -> Value {
    call_ok(
        host,
        state,
        "moveContainer",
        &json!({ "containerId": MOVED, "targetParentId": target }),
    )
}

fn cancel_moved(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
) -> CancelContainerMoveResponse {
    cancel_container_move_proto(host, state, MOVED).unwrap()
}

fn seed_root_moved_team(host: &NativeCallbackHost, state: &mut WasmEngineState) {
    upsert_synced_ctr(host, state, ROOT_ID, None, "Root", None);
    upsert_synced_ctr(host, state, MOVED, Some(ROOT_ID), "Moved", None);
    upsert_synced_ctr(host, state, TEAM, Some(ROOT_ID), "Team", None);
}

fn merge_batches(mut first: Value, second: &Value) -> Value {
    for (hash, bundle) in second["bundles"].as_object().unwrap() {
        first["bundles"][hash] = bundle.clone();
    }
    first["results"]
        .as_array_mut()
        .unwrap()
        .push(second["results"][0].clone());
    first
}

fn assert_settled_under(host: &NativeCallbackHost, parent_id: &str) {
    use tearleads_client::repos::waiting_moves::container_waits_for_move;
    assert_eq!(move_intent(host), None);
    let mut storage = HostStoragePort::new(host);
    assert_eq!(
        get_container(&mut storage, MOVED)
            .unwrap()
            .unwrap()
            .parent_id
            .as_deref(),
        Some(parent_id)
    );
    assert!(!container_waits_for_move(&mut storage, MOVED).unwrap());
}

/// A folder that is moved from the root to `TEAM`, with the answer lost.
fn folder_move_without_an_answer() -> (NativeCallbackHost, WasmEngineState) {
    let (host, mut state, actor) = setup_acknowledged_engine();
    seed_root_moved_team(&host, &mut state);
    let mut rng = HostRng::new(&host);
    let root = build_container_fixture(&mut rng, ORG_ID, ROOT_ID, &actor);
    let parent = Some((ROOT_ID, &root));
    let [moved, team] = [MOVED, TEAM]
        .map(|id| build_container_fixture_impl(&mut rng, ORG_ID, id, parent, None, &actor, None));
    let both = merge_batches(
        projection_batch(ORG_ID, &[&root, &moved]),
        &projection_batch(ORG_ID, &[&root, &team]),
    );
    // Prime both pre-move folder projections as a prior create/move in the same session does.
    let primed =
        |leaf: &crate::sync::tests_live_sync_fixtures::ContainerFixture,
         path: &[&crate::sync::tests_live_sync_fixtures::ContainerFixture]| {
            json!({
                "containerId": leaf.proj_wire["containerId"],
                "organizationId": leaf.proj_wire["organizationId"],
                "parentContainerId": leaf.proj_wire["parentContainerId"],
                "metadataDocumentId": leaf.proj_wire["metadataDocumentId"],
                "path": path.iter().map(|c| c.bundle.clone()).collect::<Vec<_>>(),
                "containerKeks": leaf.proj_wire["containerKeks"].clone(),
            })
        };
    let exec = state.sync.as_mut().unwrap().executor.as_mut().unwrap();
    exec.prime_verified_container_projection(ROOT_ID.to_owned(), primed(&root, &[&root]));
    exec.prime_verified_container_projection(MOVED.to_owned(), primed(&moved, &[&root, &moved]));
    let _ = move_to(&host, &mut state, TEAM);
    let mut step = call_ok(&host, &mut state, "syncStep", &json!({}));
    for _ in 0..8 {
        let (request, _, url, _) =
            find_http_effect(&step).unwrap_or_else(|| panic!("a request of the move: {step}"));
        if url.ends_with(&format!("/containers/{MOVED}/move")) {
            lose_the_answer(&host, &mut state, request);
            return (host, state);
        }
        step = deliver_http_json(&host, &mut state, request, 200, &both);
    }
    panic!("the move was not sent: {step}");
}

fn move_intent(host: &NativeCallbackHost) -> Option<LocalIntentRecord> {
    let mut storage = HostStoragePort::new(host);
    get_local_intent(&mut storage, LocalIntentLane::ContainerMove, MOVED).unwrap()
}

#[test]
fn a_folder_move_without_an_answer_is_taken_back_on_the_server() {
    let (host, mut state) = folder_move_without_an_answer();
    let _ = move_to(&host, &mut state, ROOT_ID);
    let intent = move_intent(&host).expect("a move back to the root");
    assert_eq!(intent.target_container_id, ROOT_ID);
    // The shown access goes by where the server is known to have had it.
    assert_eq!(intent.source_container_id.as_deref(), Some(ROOT_ID));
    assert_next_is_a_read(&host, &mut state, FOLDER_READ);
}

#[test]
fn a_folder_move_without_an_answer_that_is_cancelled_is_checked_on_the_server() {
    let (host, mut state) = folder_move_without_an_answer();
    let cancelled = cancel_moved(&host, &mut state);
    assert_eq!(
        cancelled.container.unwrap().parent_id.as_deref(),
        Some(ROOT_ID)
    );
    let intent = move_intent(&host).expect("the check of where it is");
    assert_eq!(intent.target_container_id, ROOT_ID);
    assert_next_is_a_read(&host, &mut state, FOLDER_READ);
}

/// A folder that this device moves to `TEAM`, where the server has it already.
fn folder_that_the_server_has_in_team() -> (NativeCallbackHost, WasmEngineState, Value) {
    let (host, mut state, actor) = setup_acknowledged_engine();
    seed_root_moved_team(&host, &mut state);
    let mut rng = HostRng::new(&host);
    let root = build_container_fixture(&mut rng, ORG_ID, ROOT_ID, &actor);
    let mut below = |parent, id| {
        build_container_fixture_impl(&mut rng, ORG_ID, id, Some(parent), None, &actor, None)
    };
    let team = below((ROOT_ID, &root), TEAM);
    let moved = below((TEAM, &team), MOVED);
    let _ = move_to(&host, &mut state, TEAM);
    let mut batch = projection_batch(ORG_ID, &[&root, &team, &moved]);
    let of_root = projection_batch(ORG_ID, &[&root]);
    batch["results"]
        .as_array_mut()
        .unwrap()
        .push(of_root["results"][0].clone());
    (host, state, batch)
}

/// Answers the read of the folder, and returns the step plus any next request.
fn answer_the_read_step(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    batch: &Value,
) -> (Value, Option<(u64, String)>) {
    let step = call_ok(host, state, "syncStep", &json!({}));
    let (read, _, url, _) = find_http_effect(&step).expect("the folder's head");
    assert!(url.ends_with(FOLDER_READ), "{url}");
    let step = deliver_http_json(host, state, read, 200, batch);
    let next = find_http_effect(&step).map(|(request, _, url, _)| (request, url));
    (step, next)
}

/// Answers the read of the folder, and returns the request after it.
fn answer_the_read(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    batch: &Value,
) -> Option<(u64, String)> {
    answer_the_read_step(host, state, batch).1
}

fn settle_cancelled_after_parent_crawl(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    mut step: Value,
    listed_item: &Value,
    batch: &Value,
) {
    let root_lane = format!("parent:{ROOT_ID}");
    let (mut got_parent, mut got_recheck) = (false, false);
    for _ in 0..16 {
        let Some((req, _, url, body)) = find_http_effect(&step) else {
            break;
        };
        if url.ends_with("/containers/parent-lanes/query") {
            let lanes = body["lanes"].as_array().unwrap();
            let results: Vec<Value> = lanes
                .iter()
                .map(|lane| {
                    let id = lane["laneId"].as_str().unwrap();
                    let items = if !got_parent && id == root_lane {
                        json!([listed_item])
                    } else {
                        json!([])
                    };
                    json!({ "laneId": id, "page": {
                        "items": items, "tombstones": [], "hasMore": false, "nextWatermark": null,
                    }})
                })
                .collect();
            got_parent |= lanes
                .iter()
                .any(|l| l["laneId"].as_str() == Some(&root_lane));
            step = deliver_http_json(host, state, req, 200, &json!({ "results": results }));
        } else if url.ends_with(FOLDER_READ) {
            got_recheck = true;
            step = deliver_http_json(host, state, req, 200, batch);
        } else if url.ends_with("/containers/documents/query") {
            step = deliver_http_json(host, state, req, 200, &nothing_listed(&body));
        } else {
            panic!("unexpected url: {url}");
        }
    }
    assert!(
        got_parent && got_recheck,
        "crawl={got_parent} recheck={got_recheck}"
    );
}

#[test]
fn a_folder_move_that_the_server_made_is_made_back_there() {
    let (host, mut state, batch) = folder_that_the_server_has_in_team();
    let _ = move_to(&host, &mut state, ROOT_ID);
    let (request, next) = answer_the_read(&host, &mut state, &batch).expect("the move back");
    assert!(
        next.ends_with(&format!("/containers/{MOVED}/move")),
        "{next}"
    );
    // The folder is in `TEAM` still, so a refusal may not settle it as reverted.
    let refusal = json!({ "code": "container_path_too_deep", "error": "too deep" });
    let _ = deliver_http_json(&host, &mut state, request, 409, &refusal);
    let refused = move_intent(&host).expect("the refused move back");
    assert_eq!(refused.sync_status, LocalIntentSyncStatus::Blocked);
}

#[test]
fn a_cancelled_folder_move_shows_the_folder_where_the_server_has_it() {
    let (host, mut state, mut batch) = folder_that_the_server_has_in_team();
    let _ = cancel_moved(&host, &mut state);
    batch["results"].as_array_mut().unwrap().truncate(1);
    let next = answer_the_read(&host, &mut state, &batch);
    assert!(
        !next.is_some_and(|(_, url)| url.ends_with("/move")),
        "a cancelled move was sent"
    );
    assert_settled_under(&host, TEAM);
}

#[test]
fn a_cancelled_folder_move_checks_the_server_even_if_its_target_is_missing() {
    use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
    let (host, mut state, mut batch) = folder_that_the_server_has_in_team();
    let _ = cancel_moved(&host, &mut state);
    let mut storage = HostStoragePort::new(&host);
    let _ = storage
        .exec(&SqlQuery {
            sql: r#"UPDATE "local_intents" SET target_container_id = ?1 WHERE subject_id = ?2"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text("missing-parent".to_owned()),
                SqlValue::Text(MOVED.to_owned()),
            ],
        })
        .unwrap();
    batch["results"].as_array_mut().unwrap().truncate(1);
    let next = answer_the_read(&host, &mut state, &batch);
    assert!(
        !next.is_some_and(|(_, url)| url.ends_with("/move")),
        "a cancelled move was sent"
    );
    assert_settled_under(&host, TEAM);
}

#[test]
fn a_cancelled_folder_move_that_cannot_be_checked_stays_and_is_checked_again() {
    let (host, mut state, _) = folder_that_the_server_has_in_team();
    assert!(cancel_moved(&host, &mut state).cancelled);
    let step = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (read, _, url, _) = find_http_effect(&step).expect("the folder's head");
    assert!(url.ends_with(FOLDER_READ), "{url}");
    let _ = deliver_http_json(&host, &mut state, read, 403, &json!({ "error": "denied" }));
    let refused = move_intent(&host).expect("the refused check");
    assert_eq!(refused.sync_status, LocalIntentSyncStatus::Denied);
    assert!(tearleads_engine::editing::is_cancelled(&refused));

    assert!(cancel_moved(&host, &mut state).cancelled);
    let again = move_intent(&host).expect("one more check");
    assert_eq!(again.sync_status, LocalIntentSyncStatus::Pending);
    assert_eq!(again.failure_code, None);
    assert_ne!(again.id, refused.id);
    assert!(tearleads_engine::editing::is_cancelled(&again));
    assert_next_is_a_read(&host, &mut state, FOLDER_READ);
}

#[test]
fn a_refused_onward_folder_move_does_not_revert_to_stale_source_after_lost_answer() {
    const DEEP: &str = "20000000-0000-4000-8000-0000000000a3";
    let (host, mut state, actor) = setup_acknowledged_engine();
    seed_root_moved_team(&host, &mut state);
    upsert_synced_ctr(&host, &mut state, DEEP, Some(ROOT_ID), "Deep", None);
    let mut rng = HostRng::new(&host);
    let root = build_container_fixture(&mut rng, ORG_ID, ROOT_ID, &actor);
    let mut below = |parent, id| {
        build_container_fixture_impl(&mut rng, ORG_ID, id, Some(parent), None, &actor, None)
    };
    let team = below((ROOT_ID, &root), TEAM);
    let moved = below((TEAM, &team), MOVED);
    let deep = below((ROOT_ID, &root), DEEP);
    let _ = move_to(&host, &mut state, TEAM);
    let _ = move_to(&host, &mut state, DEEP);
    let batch = merge_batches(
        projection_batch(ORG_ID, &[&root, &team, &moved]),
        &projection_batch(ORG_ID, &[&root, &deep]),
    );
    let (request, next) = answer_the_read(&host, &mut state, &batch).expect("the onward move");
    assert!(
        next.ends_with(&format!("/containers/{MOVED}/move")),
        "{next}"
    );
    // Server has MOVED under TEAM (not stale source ROOT_ID), so a depth refusal must park
    // rather than silently reverting local parent_id back to private ROOT_ID.
    let refusal = json!({ "code": "container_path_too_deep", "error": "too deep" });
    let _ = deliver_http_json(&host, &mut state, request, 409, &refusal);
    let refused = move_intent(&host).expect("refused onward move must stay parked");
    assert_eq!(refused.sync_status, LocalIntentSyncStatus::Blocked);
    let shown = get_container(&mut HostStoragePort::new(&host), MOVED).unwrap();
    assert_ne!(shown.unwrap().parent_id.as_deref(), Some(ROOT_ID));
}

fn assert_parked_for_crawl(
    host: &NativeCallbackHost,
    next: Option<(u64, String)>,
    expected_code: Option<&str>,
) {
    use tearleads_client::repos::waiting_moves::container_waits_for_move;
    let parked = move_intent(host).expect("cancelled move must stay parked");
    assert_eq!(parked.sync_status, LocalIntentSyncStatus::Blocked);
    assert!(tearleads_engine::editing::is_cancelled(&parked));
    if let Some(code) = expected_code {
        assert_eq!(parked.failure_code.as_deref(), Some(code));
    }
    assert!(container_waits_for_move(&mut HostStoragePort::new(host), MOVED).unwrap());
    let (_, url) = next.expect("must schedule parent crawl");
    assert!(url.ends_with("/containers/parent-lanes/query"), "{url}");
}

#[test]
fn a_cancelled_folder_move_whose_server_parent_is_missing_locally_stays_parked_and_crawls() {
    const UNKNOWN_PARENT: &str = "20000000-0000-4000-8000-0000000000a9";
    let (host, mut state, actor) = setup_acknowledged_engine();
    seed_root_moved_team(&host, &mut state);
    let mut rng = HostRng::new(&host);
    let root = build_container_fixture(&mut rng, ORG_ID, ROOT_ID, &actor);
    let mut below =
        |p, id| build_container_fixture_impl(&mut rng, ORG_ID, id, Some(p), None, &actor, None);
    let unknown = below((ROOT_ID, &root), UNKNOWN_PARENT);
    let moved = below((UNKNOWN_PARENT, &unknown), MOVED);
    let _ = move_to(&host, &mut state, TEAM);
    let _ = cancel_moved(&host, &mut state);
    let batch = projection_batch(ORG_ID, &[&root, &unknown, &moved]);
    let (step, next) = answer_the_read_step(&host, &mut state, &batch);
    assert_parked_for_crawl(&host, next, Some("missing_local_container"));

    let listed = listed_under_root(UNKNOWN_PARENT, "30000000-0000-4000-8000-0000000000a9");
    settle_cancelled_after_parent_crawl(&host, &mut state, step, &listed, &batch);
    assert_settled_under(&host, UNKNOWN_PARENT);
}

#[test]
fn a_cancelled_folder_move_is_settled_although_its_folder_was_listed_around_the_parent() {
    use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
    let (host, mut state, mut batch) = folder_that_the_server_has_in_team();
    let _ = cancel_moved(&host, &mut state);
    {
        let mut storage = HostStoragePort::new(&host);
        let _ = storage
            .exec(&SqlQuery {
                sql: r#"UPDATE "containers" SET parent_id = ?1 WHERE id = ?2"#.to_owned(),
                bindings: vec![
                    SqlValue::Text(MOVED.to_owned()),
                    SqlValue::Text(TEAM.to_owned()),
                ],
            })
            .unwrap();
    }
    batch["results"].as_array_mut().unwrap().truncate(1);
    // The signed path of the folder also says where its parent is.
    let _ = answer_the_read_step(&host, &mut state, &batch);
    assert_settled_under(&host, TEAM);
    let team = get_container(&mut HostStoragePort::new(&host), TEAM).unwrap();
    assert_eq!(team.unwrap().parent_id.as_deref(), Some(ROOT_ID));
}

#[test]
fn a_local_reparent_that_breaks_a_cycle_wakes_a_blocked_cancelled_folder_move() {
    let (host, mut state, mut batch) = folder_that_the_server_has_in_team();
    let _ = cancel_moved(&host, &mut state);
    let _ = call_ok(
        &host,
        &mut state,
        "moveContainer",
        &json!({ "containerId": TEAM, "targetParentId": MOVED }),
    );
    batch["results"].as_array_mut().unwrap().truncate(1);
    let (_, next) = answer_the_read_step(&host, &mut state, &batch);
    assert_parked_for_crawl(&host, next, Some("container_cycle"));

    let _ = cancel_container_move_proto(&host, &mut state, TEAM).unwrap();
    let woken = move_intent(&host).expect("cancelled move must wake to Pending");
    assert_eq!(woken.sync_status, LocalIntentSyncStatus::Pending);
    assert_eq!(woken.failure_code, None);
    assert!(tearleads_engine::editing::is_cancelled(&woken));
}
