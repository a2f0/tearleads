//! A folder that is moved while it lacks its group's newer key.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;

use serde_json::{Value, json};
use tearleads_client::ports::HttpRequest;
use tearleads_core::canonical::StringMap;

use crate::admin_group_commit_fixtures::{ALICE, ORG, SIGNED_AT, TEAM};
use crate::blobs::PureRustBulkCrypto;
use crate::sync_container_query_helpers::encode_container_query_response;
use crate::sync_container_repair_tests::build_updated_proj_from_req;
use crate::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, ack_from_mutation_request, authed_mock_client, make_root_plan,
};
use crate::sync_transport_tests::json_resp;
use crate::test_support::TestRng;

use super::mutations::stale_levels::StaleLevels;
use super::mutations::{
    ContainerRotationPlanInput, GroupPrincipalPolicyRef, MovePlanOutcome, MovedContainerOutcome,
    build_container_move_plan, move_container,
};
use super::projections_wire::HeldProjectionCitations;
use super::recipient_checkpoints::RecipientCheckpoints;
use super::step_recipient_refresh_fixtures::{AFTER, BEFORE, CLOCK, Team, cited_version};

/// `folder` after Alice has moved it into a new folder. `seed` makes both keys.
fn moved(
    team: &Team,
    folder: &Value,
    seed: u8,
    groups: &StringMap<GroupPrincipalPolicyRef>,
) -> Value {
    let alice = &team.alice;
    let shelf = make_root_plan(&mut TestRng(seed), ORG, &format!("ctr-shelf-{seed}"), alice);
    let outcome = build_container_move_plan(
        &PureRustBulkCrypto,
        &mut SplitMixRng(u64::from(seed)),
        &ContainerRotationPlanInput {
            projection: folder,
            keyring_entries_override: None,
            author: &alice.author,
            caller_keys: &alice.caller_keys(),
            user_targets: &StringMap::from([(ALICE.to_owned(), alice.target.clone())]),
            group_policies: groups,
            checkpoints: &RecipientCheckpoints::none(),
            known_keks: &StringMap::new(),
            signed_at: SIGNED_AT,
        },
        &shelf.writer_projection,
        false,
    );
    match outcome.unwrap() {
        MovePlanOutcome::Plan(plan) => plan.writer_projection,
        MovePlanOutcome::AlreadyApplied(applied) => panic!("not moved: {applied:?}"),
    }
}

/// A move keeps the group as the folder cites it, so the folder gets one more key before
/// the next write. That key cites the group as it is now, and so does every later move.
#[test]
fn a_moved_folder_gets_one_more_key_and_later_moves_need_none() {
    let team = Team::new();
    let current = &team.states[AFTER];
    let groups = StringMap::from([(TEAM.to_owned(), current.clone())]);
    let is_behind = |folder: &Value| {
        let stale = StaleLevels::compared_with(folder, &groups).unwrap();
        !stale.newer_group_keys.is_empty()
    };

    let old = team.folder_shared_with(BEFORE, "ctr-moved").current;
    assert!(is_behind(&old));
    let first = moved(&team, &old, 11, &groups);
    assert!(is_behind(&first));
    // Bob has none of the keys that the folder's new key is wrapped for.
    let wraps = first["containerKeks"].as_array().unwrap().last().unwrap()["wraps"].clone();
    let mut wraps = wraps.as_array().unwrap().iter();
    let for_the_group = wraps.find(|wrap| wrap["recipientKind"] == "group").unwrap();
    let key = &for_the_group["recipientKeyFingerprint"];
    assert_eq!(*key, json!(current.key_fingerprint));

    let mut folder = team.renewed(&first);
    assert!(!is_behind(&folder));
    for seed in [12, 13] {
        folder = moved(&team, &folder, seed, &groups);
        assert!(!is_behind(&folder), "{seed}");
    }
}

/// Moving a folder that lacks its group's newer key renews it first so the move cites the
/// current group head; a later move needs no extra rekey.
#[test]
fn moving_a_returned_folder_renews_it_before_the_move() {
    let mut team = Team::new();
    team.read_folder_shared_with(AFTER, "ctr-after").unwrap();
    let old = team.folder_shared_with(BEFORE, "ctr-moved").current;
    let first_shelf = make_root_plan(&mut TestRng(21), ORG, "ctr-shelf-1", &team.alice);
    let second_shelf = make_root_plan(&mut TestRng(22), ORG, "ctr-shelf-2", &team.alice);
    let current = RefCell::new(old.clone());
    let server_folders = [
        first_shelf.writer_projection.clone(),
        second_shelf.writer_projection.clone(),
    ];

    let run_move = |team: &mut Team, source: &Value, dest: &Value, seed: u64| {
        let dest_id = dest["containerId"].as_str();
        let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
            if request.url.ends_with("/writer-projections/query") {
                let body: Value = serde_json::from_slice(&request.body).unwrap();
                let wanted: Vec<&str> = body["containerIds"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter_map(Value::as_str)
                    .collect();
                let held = current.borrow();
                let all = [&*held, &server_folders[0], &server_folders[1]];
                let found: Vec<&Value> = all
                    .into_iter()
                    .filter(|f| wanted.contains(&f["containerId"].as_str().unwrap()))
                    .collect();
                return encode_container_query_response(&found);
            }
            let body: Value = serde_json::from_slice(&request.body).unwrap();
            let mut held = current.borrow_mut();
            let state = &held["path"].as_array().unwrap().last().unwrap()["state"];
            let parent = if request.url.ends_with("/move") {
                dest_id
            } else {
                state["parentContainerId"].as_str()
            };
            let ack =
                ack_from_mutation_request(&body, Some(state), Some(&body["keyring"]), parent, None);
            if request.url.ends_with("/rekey") {
                *held = build_updated_proj_from_req(&held, &body, &ack);
            }
            json_resp(200, &ack)
        });
        let ctx = team.lane.mutation_context(SIGNED_AT);
        let mut known_keks = StringMap::new();
        let outcome = move_container(
            &mut team.here.storage,
            &mut authed_mock_client(&mut http, &CLOCK),
            &PureRustBulkCrypto,
            &mut SplitMixRng(seed),
            &mut HeldProjectionCitations::default(),
            source,
            dest,
            false,
            &ctx,
            &mut known_keks,
        )
        .unwrap();
        let moved_proj = match outcome {
            MovedContainerOutcome::Moved(rot) => rot.writer_projection,
            MovedContainerOutcome::AlreadyApplied(_) => panic!("expected move"),
        };
        *current.borrow_mut() = moved_proj.clone();
        (moved_proj, http.requests)
    };

    let (after_first, reqs_first) = run_move(&mut team, &old, &first_shelf.writer_projection, 31);
    let writes_first: Vec<&str> = reqs_first
        .iter()
        .filter(|r| !r.url.ends_with("/query"))
        .map(|r| r.url.rsplit('/').next().unwrap())
        .collect();
    assert_eq!(writes_first, ["rekey", "move"]);
    let move_body = reqs_first.last().unwrap().body.as_ref().unwrap();
    assert_eq!(cited_version(move_body), Some(team.states[AFTER].version));
    assert_eq!(team.opened_by_bob(&reqs_first), 0);

    let (_, reqs_second) = run_move(&mut team, &after_first, &second_shelf.writer_projection, 32);
    let writes_second: Vec<&str> = reqs_second
        .iter()
        .filter(|r| !r.url.ends_with("/query"))
        .map(|r| r.url.rsplit('/').next().unwrap())
        .collect();
    assert_eq!(writes_second, ["move"]);
}
