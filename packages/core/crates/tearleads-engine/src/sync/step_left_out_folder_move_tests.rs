//! A folder that is moved while it lacks its group's newer key.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_core::canonical::StringMap;

use crate::admin_group_commit_fixtures::{ALICE, ORG, SIGNED_AT, TEAM};
use crate::blobs::PureRustBulkCrypto;
use crate::sync_container_test_helpers::{SplitMixRng, make_root_plan};
use crate::test_support::TestRng;

use super::mutations::stale_levels::StaleLevels;
use super::mutations::{
    ContainerRotationPlanInput, GroupPrincipalPolicyRef, MovePlanOutcome, build_container_move_plan,
};
use super::recipient_checkpoints::RecipientCheckpoints;
use super::step_recipient_refresh_fixtures::{AFTER, BEFORE, Team};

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
