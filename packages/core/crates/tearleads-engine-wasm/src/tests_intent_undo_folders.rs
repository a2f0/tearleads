//! A folder move whose answer was lost is taken back or checked on the server too.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus};

use crate::host_bridge::{HostRng, HostStoragePort};
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests_child_projection_fixtures::{
    build_container_fixture, build_container_fixture_impl, projection_batch,
};
use crate::tests_intent_replay_extra::upsert_synced_ctr;
use crate::tests_intent_undo_after_send::{assert_next_is_a_read, lose_the_answer};
use crate::tests_live_sync::{ORG_ID, setup_authed_engine};
use crate::tests_live_sync_fixtures::{call_ok, deliver_http_json, find_http_effect};
use crate::tests_mutations::ROOT_ID;

const FOLDER_READ: &str = "/containers/writer-projections/query";
const MOVED: &str = "20000000-0000-4000-8000-0000000000a1";
const TEAM: &str = "20000000-0000-4000-8000-0000000000a2";

/// A folder that is moved from the root to `TEAM`, with the answer lost.
fn folder_move_without_an_answer() -> (NativeCallbackHost, WasmEngineState) {
    let (host, mut state, actor) = setup_authed_engine(true);
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    upsert_synced_ctr(&host, &mut state, MOVED, Some(ROOT_ID), "Moved", None);
    upsert_synced_ctr(&host, &mut state, TEAM, Some(ROOT_ID), "Team", None);
    let mut rng = HostRng::new(&host);
    let root = build_container_fixture(&mut rng, ORG_ID, ROOT_ID, &actor);
    let parent = Some((ROOT_ID, &root));
    let [moved, team] = [MOVED, TEAM]
        .map(|id| build_container_fixture_impl(&mut rng, ORG_ID, id, parent, None, &actor, None));
    let mut both = projection_batch(ORG_ID, &[&root, &moved]);
    let batch = projection_batch(ORG_ID, &[&root, &team]);
    for (hash, bundle) in batch["bundles"].as_object().unwrap() {
        both["bundles"][hash] = bundle.clone();
    }
    let results = both["results"].as_array_mut().unwrap();
    results.push(batch["results"][0].clone());
    // Prime both pre-move folder projections as a prior create/move in the same session does.
    let primed = |leaf: &crate::tests_live_sync_fixtures::ContainerFixture,
                  path: &[&crate::tests_live_sync_fixtures::ContainerFixture]| {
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
    let there = json!({ "containerId": MOVED, "targetParentId": TEAM });
    let _ = call_ok(&host, &mut state, "moveContainer", &there);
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
    let back = json!({ "containerId": MOVED, "targetParentId": ROOT_ID });
    let _ = call_ok(&host, &mut state, "moveContainer", &back);
    let intent = move_intent(&host).expect("a move back to the root");
    assert_eq!(intent.target_container_id, ROOT_ID);
    // The shown access goes by where the server is known to have had it.
    assert_eq!(intent.source_container_id.as_deref(), Some(ROOT_ID));
    assert_next_is_a_read(&host, &mut state, FOLDER_READ);
}

#[test]
fn a_folder_move_without_an_answer_that_is_cancelled_is_checked_on_the_server() {
    let (host, mut state) = folder_move_without_an_answer();
    let cancel = json!({ "containerId": MOVED });
    let cancelled = call_ok(&host, &mut state, "cancelContainerMove", &cancel);
    assert_eq!(cancelled["container"]["parentId"], ROOT_ID);
    let intent = move_intent(&host).expect("the check of where it is");
    assert_eq!(intent.target_container_id, ROOT_ID);
    assert_next_is_a_read(&host, &mut state, FOLDER_READ);
}

/// A folder that this device moves to `TEAM`, where the server has it already.
fn folder_that_the_server_has_in_team() -> (NativeCallbackHost, WasmEngineState, Value) {
    let (host, mut state, actor) = setup_authed_engine(true);
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    upsert_synced_ctr(&host, &mut state, MOVED, Some(ROOT_ID), "Moved", None);
    upsert_synced_ctr(&host, &mut state, TEAM, Some(ROOT_ID), "Team", None);
    let mut rng = HostRng::new(&host);
    let root = build_container_fixture(&mut rng, ORG_ID, ROOT_ID, &actor);
    let mut below = |parent, id| {
        build_container_fixture_impl(&mut rng, ORG_ID, id, Some(parent), None, &actor, None)
    };
    let team = below((ROOT_ID, &root), TEAM);
    let moved = below((TEAM, &team), MOVED);
    let there = json!({ "containerId": MOVED, "targetParentId": TEAM });
    let _ = call_ok(&host, &mut state, "moveContainer", &there);
    let mut batch = projection_batch(ORG_ID, &[&root, &team, &moved]);
    let of_root = projection_batch(ORG_ID, &[&root]);
    let results = batch["results"].as_array_mut().unwrap();
    results.push(of_root["results"][0].clone());
    (host, state, batch)
}

/// Answers the read of the folder, and returns the request after it.
fn answer_the_read(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    batch: &Value,
) -> Option<(u64, String)> {
    let step = call_ok(host, state, "syncStep", &json!({}));
    let (read, _, url, _) = find_http_effect(&step).expect("the folder's head");
    assert!(url.ends_with(FOLDER_READ), "{url}");
    let step = deliver_http_json(host, state, read, 200, batch);
    find_http_effect(&step).map(|(request, _, url, _)| (request, url))
}

#[test]
fn a_folder_move_that_the_server_made_is_made_back_there() {
    let (host, mut state, batch) = folder_that_the_server_has_in_team();
    let back = json!({ "containerId": MOVED, "targetParentId": ROOT_ID });
    let _ = call_ok(&host, &mut state, "moveContainer", &back);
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
    let (host, mut state, batch) = folder_that_the_server_has_in_team();
    let cancel = json!({ "containerId": MOVED });
    let _ = call_ok(&host, &mut state, "cancelContainerMove", &cancel);
    let mut only = batch;
    only["results"].as_array_mut().unwrap().truncate(1);
    let next = answer_the_read(&host, &mut state, &only);
    assert!(
        !next.is_some_and(|(_, url)| url.ends_with("/move")),
        "a cancelled move was sent"
    );
    assert_eq!(move_intent(&host), None);
    let shown = get_container(&mut HostStoragePort::new(&host), MOVED).unwrap();
    assert_eq!(shown.unwrap().parent_id.as_deref(), Some(TEAM));
}

#[test]
fn a_cancelled_folder_move_checks_the_server_even_if_its_target_is_missing() {
    use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
    let (host, mut state, mut batch) = folder_that_the_server_has_in_team();
    let cancel = json!({ "containerId": MOVED });
    let _ = call_ok(&host, &mut state, "cancelContainerMove", &cancel);
    // Simulate a cancelled move whose local target was removed or never synced.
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
    assert_eq!(move_intent(&host), None);
    let shown = get_container(&mut HostStoragePort::new(&host), MOVED).unwrap();
    assert_eq!(shown.unwrap().parent_id.as_deref(), Some(TEAM));
}

#[test]
fn a_cancelled_folder_move_that_cannot_be_checked_stays_and_is_checked_again() {
    let (host, mut state, _) = folder_that_the_server_has_in_team();
    let cancel = json!({ "containerId": MOVED });
    let first = call_ok(&host, &mut state, "cancelContainerMove", &cancel);
    assert_eq!(first["cancelled"], true);
    let step = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (read, _, url, _) = find_http_effect(&step).expect("the folder's head");
    assert!(url.ends_with(FOLDER_READ), "{url}");
    let _ = deliver_http_json(&host, &mut state, read, 403, &json!({ "error": "denied" }));
    let refused = move_intent(&host).expect("the refused check");
    assert_eq!(refused.sync_status, LocalIntentSyncStatus::Denied);
    assert!(tearleads_engine::editing::is_cancelled(&refused));

    let retried = call_ok(&host, &mut state, "cancelContainerMove", &cancel);
    assert_eq!(retried["cancelled"], true);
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
    let (host, mut state, actor) = setup_authed_engine(true);
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    upsert_synced_ctr(&host, &mut state, MOVED, Some(ROOT_ID), "Moved", None);
    upsert_synced_ctr(&host, &mut state, TEAM, Some(ROOT_ID), "Team", None);
    upsert_synced_ctr(&host, &mut state, DEEP, Some(ROOT_ID), "Deep", None);
    let mut rng = HostRng::new(&host);
    let root = build_container_fixture(&mut rng, ORG_ID, ROOT_ID, &actor);
    let mut below = |parent, id| {
        build_container_fixture_impl(&mut rng, ORG_ID, id, Some(parent), None, &actor, None)
    };
    let team = below((ROOT_ID, &root), TEAM);
    let moved = below((TEAM, &team), MOVED);
    let deep = below((ROOT_ID, &root), DEEP);
    // Queue ROOT -> TEAM (answer lost after server moved it to TEAM), then move onward TEAM -> DEEP.
    let _ = call_ok(
        &host,
        &mut state,
        "moveContainer",
        &json!({ "containerId": MOVED, "targetParentId": TEAM }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "moveContainer",
        &json!({ "containerId": MOVED, "targetParentId": DEEP }),
    );
    let mut batch = projection_batch(ORG_ID, &[&root, &team, &moved]);
    let of_deep = projection_batch(ORG_ID, &[&root, &deep]);
    for (hash, bundle) in of_deep["bundles"].as_object().unwrap() {
        batch["bundles"][hash] = bundle.clone();
    }
    batch["results"]
        .as_array_mut()
        .unwrap()
        .push(of_deep["results"][0].clone());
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

#[test]
fn a_cancelled_folder_move_whose_server_parent_is_missing_locally_stays_parked_and_crawls() {
    use tearleads_client::repos::waiting_moves::container_waits_for_move;
    const UNKNOWN_PARENT: &str = "20000000-0000-4000-8000-0000000000a9";
    let (host, mut state, actor) = setup_authed_engine(true);
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    upsert_synced_ctr(&host, &mut state, MOVED, Some(ROOT_ID), "Moved", None);
    upsert_synced_ctr(&host, &mut state, TEAM, Some(ROOT_ID), "Team", None);
    let mut rng = HostRng::new(&host);
    let root = build_container_fixture(&mut rng, ORG_ID, ROOT_ID, &actor);
    let unknown = build_container_fixture_impl(
        &mut rng,
        ORG_ID,
        UNKNOWN_PARENT,
        Some((ROOT_ID, &root)),
        None,
        &actor,
        None,
    );
    let moved = build_container_fixture_impl(
        &mut rng,
        ORG_ID,
        MOVED,
        Some((UNKNOWN_PARENT, &unknown)),
        None,
        &actor,
        None,
    );
    let _ = call_ok(
        &host,
        &mut state,
        "moveContainer",
        &json!({ "containerId": MOVED, "targetParentId": TEAM }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "cancelContainerMove",
        &json!({ "containerId": MOVED }),
    );
    let batch = projection_batch(ORG_ID, &[&root, &unknown, &moved]);
    let next = answer_the_read(&host, &mut state, &batch);
    let parked = move_intent(&host).expect("cancelled move must stay parked when parent missing");
    assert_eq!(parked.sync_status, LocalIntentSyncStatus::Blocked);
    assert!(tearleads_engine::editing::is_cancelled(&parked));
    assert_eq!(
        parked.failure_code.as_deref(),
        Some("missing_local_container")
    );
    let mut storage = HostStoragePort::new(&host);
    assert!(container_waits_for_move(&mut storage, MOVED).unwrap());
    let (_, url) = next.expect("must schedule parent crawl to discover missing parent");
    assert!(url.ends_with("/containers/parent-lanes/query"), "{url}");
}

#[test]
fn a_cancelled_folder_move_with_local_cycle_conflict_stays_parked() {
    use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
    use tearleads_client::repos::waiting_moves::container_waits_for_move;
    let (host, mut state, mut batch) = folder_that_the_server_has_in_team();
    let _ = call_ok(
        &host,
        &mut state,
        "cancelContainerMove",
        &json!({ "containerId": MOVED }),
    );
    // Simulate stale local tree where TEAM sits under MOVED so reparenting MOVED -> TEAM cycles.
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
    let next = answer_the_read(&host, &mut state, &batch);
    let parked = move_intent(&host).expect("cancelled move must stay parked on local cycle");
    assert_eq!(parked.sync_status, LocalIntentSyncStatus::Blocked);
    assert!(tearleads_engine::editing::is_cancelled(&parked));
    let mut storage = HostStoragePort::new(&host);
    assert!(container_waits_for_move(&mut storage, MOVED).unwrap());
    let (_, url) = next.expect("must schedule parent crawl on local hierarchy conflict");
    assert!(url.ends_with("/containers/parent-lanes/query"), "{url}");
}
