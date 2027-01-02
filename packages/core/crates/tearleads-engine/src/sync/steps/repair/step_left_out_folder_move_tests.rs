//! A folder that is moved while it lacks its group's newer key.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;

use serde_json::{Value, json};
use tearleads_client::ports::HttpRequest;
use tearleads_core::canonical::StringMap;

use crate::admin::tests::admin_group_commit_fixtures::{ALICE, ORG, SIGNED_AT, TEAM};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, share_container_to,
};
use crate::sync::tests::sync_container_repair_tests::build_updated_proj_from_req;
use crate::sync::tests::sync_container_stale_projection_helpers::{folder_in, rekeyed};
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, RecordedRequest, SplitMixRng, ack_from_mutation_request, authed_mock_client,
    make_root_plan,
};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::TestRng;

use crate::sync::SyncError;
use crate::sync::mutations::stale_levels::StaleLevels;
use crate::sync::mutations::{
    ContainerRotationPlanInput, ContainerShareRecipient, GroupPrincipalPolicyRef, MoveMode,
    MovePlanOutcome, MovedContainerOutcome, build_container_move_plan, move_container,
    rebase_container_writer_projection,
};
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::steps::repair::step_recipient_refresh_fixtures::{
    AFTER, BEFORE, CLOCK, Team, cited_version,
};
use crate::sync::trust::recipient_checkpoints::RecipientCheckpoints;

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
        crate::sync::mutations::ContainerProjectionWire::from_wire(&shelf.writer_projection),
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
        let stale = StaleLevels::compared_with(
            crate::sync::mutations::ContainerProjectionWire::from_wire(folder),
            &groups,
        )
        .unwrap();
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

/// Runs `move_container` against a mock server serving `current` plus `others`.
fn run_move_against_mock(
    team: &mut Team,
    current: &RefCell<Value>,
    others: &[Value],
    source: &Value,
    dest: &Value,
    seed: u64,
) -> (
    Result<MovedContainerOutcome, SyncError>,
    Vec<RecordedRequest>,
) {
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
            let found: Vec<&Value> = std::iter::once(&*held)
                .chain(others.iter())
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
    let mut client = authed_mock_client(&mut http, &CLOCK);
    let mut rng = SplitMixRng(seed);
    let mut held = HeldProjectionCitations::default();
    let outcome = move_container(
        &mut crate::sync::mutations::SyncLanePorts::new(
            &mut team.here.storage,
            &mut client,
            &PureRustBulkCrypto,
            &mut rng,
            &mut held,
        ),
        crate::sync::mutations::ContainerProjectionWire::from_wire(source),
        crate::sync::mutations::ContainerProjectionWire::from_wire(dest),
        MoveMode::Direct,
        &ctx,
        &mut known_keks,
    );
    (outcome, http.requests)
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
    let shelves = [
        first_shelf.writer_projection.clone(),
        second_shelf.writer_projection.clone(),
    ];

    let run_move = |team: &mut Team, source: &Value, dest: &Value, seed: u64| {
        let (outcome, reqs) = run_move_against_mock(team, &current, &shelves, source, dest, seed);
        let moved_proj = match outcome.unwrap() {
            MovedContainerOutcome::Moved(rot) => rot.writer_projection,
            MovedContainerOutcome::AlreadyApplied(_) => panic!("expected move"),
        };
        *current.borrow_mut() = moved_proj.clone();
        (moved_proj, reqs)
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

/// If renewing `source_projection` advances a shared ancestor so `dest_projection` is
/// refetched via `accept_held` (`Cow::Owned`) and comes back behind a group key,
/// `move_container` must refuse before wrapping the moved folder's KEK under it.
#[test]
fn moving_refuses_when_refetched_destination_has_an_older_group_key() {
    let mut team = Team::new();
    team.read_folder_shared_with(AFTER, "ctr-after").unwrap();
    let alice = team.here.alice.actor();
    let parent_v1 = make_root_plan(&mut TestRng(41), ORG, "ctr-shared-parent", &alice);
    let source_v1 = folder_in(
        &mut SplitMixRng(42),
        &parent_v1.writer_projection,
        "ctr-src",
        &alice,
    );
    let old_team = ContainerShareRecipient::Group {
        policy: &team.states[BEFORE],
        access_level: "write",
    };
    let (source_v1, _) = share_container_to(
        &mut SplitMixRng(43),
        &source_v1,
        &alice,
        &old_team,
        SIGNED_AT,
    );
    let dest_v1 = folder_in(
        &mut SplitMixRng(44),
        &parent_v1.writer_projection,
        "ctr-dest",
        &alice,
    );

    // Concurrently, the shared parent advances to epoch 2 on the server, and the
    // refetched destination is served citing the older group key (BEFORE).
    let parent_v2 = rekeyed(&parent_v1.writer_projection, &alice);
    let source_v2 = rebase_container_writer_projection(&source_v1, &parent_v2).unwrap();
    let dest_v2 = rebase_container_writer_projection(&dest_v1, &parent_v2).unwrap();
    let dest_v2 = rekeyed(&dest_v2, &alice);
    let (dest_v2_stale_group, _) =
        share_container_to(&mut SplitMixRng(45), &dest_v2, &alice, &old_team, SIGNED_AT);

    let current_src = RefCell::new(source_v2);
    let (outcome, requests) = run_move_against_mock(
        &mut team,
        &current_src,
        &[dest_v2_stale_group],
        &source_v1,
        &dest_v1,
        46,
    );
    let err = outcome.unwrap_err();
    assert!(
        matches!(&err, SyncError::ContainerKekRepairRequired { container_id } if container_id == "ctr-dest"),
        "{err:?}"
    );
    assert!(
        !requests.iter().any(|r| r.url.ends_with("/move")),
        "move must not be sent when refetched destination is behind a group key"
    );
}
