//! A folder that gets a new key was moved below a root folder that a stranger made in
//! the same organization. Keys of folders below are renewed along with it.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::Cell;

use serde_json::Value;
use tearleads_client::ports::HttpRequest;
use tearleads_client::repos::checkpoints::get_access_manifest_checkpoint;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::KeyingVerificationCode;

use crate::admin::tests::admin_group_commit_fixtures::{ORG, SIGNED_AT};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::held_people_fixtures::two_danas;
use crate::sync::mutations::{
    ContainerRotationPlanInput, ContainerShareRecipient, MovePlanOutcome, ancestor_projection,
    build_container_move_plan, rebase_container_writer_projection,
};
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::sync::steps::repair::step_recipient_refresh_identity_tests::{
    Here, above_and_below_before, introduce_signer,
};
use crate::sync::steps::repair::step_recipient_refresh_tests::{asks_below, needs_a_key_below};
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, share_container_to,
};
use crate::sync::tests::sync_container_stale_projection_helpers::assert_refused;
use crate::sync::tests::sync_container_test_helpers::{SplitMixRng, UserActor, make_root_plan};
use crate::test_support::TestRng;

const ELSEWHERE: &str = "ctr-elsewhere";

/// `folder` once `owner` has made `person` an admin of it.
fn shared_with(folder: &Value, owner: &UserActor, person: &UserActor, seed: u64) -> Value {
    let recipient = ContainerShareRecipient::User {
        target: &person.target,
        access_level: "admin",
    };
    let rng = &mut SplitMixRng(seed);
    share_container_to(rng, folder, owner, &recipient, SIGNED_AT).0
}

/// `folder` once `person` has moved it into `target`.
pub(in crate::sync) fn moved_by(person: &UserActor, folder: &Value, target: &Value) -> Value {
    let targets = [(person.target.user_id.clone(), person.target.clone())];
    let input = ContainerRotationPlanInput {
        projection: folder,
        keyring_entries_override: None,
        author: &person.author,
        caller_keys: &person.caller_keys(),
        user_targets: &StringMap::from(targets),
        group_policies: &StringMap::new(),
        known_keks: &StringMap::new(),
        signed_at: SIGNED_AT,
        checkpoints: &RecipientCheckpoints::none(),
    };
    let dest = crate::sync::mutations::ContainerProjectionWire::from_wire(target);
    let rng = &mut SplitMixRng(0x0F);
    match build_container_move_plan(&PureRustBulkCrypto, rng, &input, dest, false).unwrap() {
        MovePlanOutcome::Plan(plan) => plan.writer_projection,
        MovePlanOutcome::AlreadyApplied(_) => panic!("already there"),
    }
}

/// Alice founded the organization. Dana is an admin of the folder and has moved it, which
/// this device learns from the path of the folder below. Only the root that Alice made is a
/// reason to learn who Dana is, and only that one is kept.
#[test]
fn a_folder_below_is_not_accepted_under_a_root_that_a_stranger_made() {
    for by_founder in [false, true] {
        let mut here = Here::new();
        let rng = &mut TestRng(53);
        let eve = UserActor::new(rng, ORG, "eve", "root");
        let [person, _] = two_danas(ORG);
        let dana = &person.actor;
        let (above, below) = above_and_below_before(&dana.target, &here.alice);
        // Before it needed a new key. Nobody can share it since.
        let before = ancestor_projection(&below, 1).unwrap();
        let maker = if by_founder { &here.alice } else { &eve };
        let root = make_root_plan(rng, ORG, ELSEWHERE, maker).writer_projection;
        let root = shared_with(&root, maker, dana, 11);
        let moved = moved_by(dana, &shared_with(&before, &here.alice, dana, 12), &root);
        let served = rebase_container_writer_projection(&below, &moved).unwrap();
        assert_eq!(served["path"][0]["state"]["containerId"], ELSEWHERE);

        let is_moved = Cell::new(false);
        let reads = |request: &HttpRequest| {
            if asks_below(request) {
                is_moved.set(true);
                return Some(encode_container_query_response(&[&served]));
            }
            if is_moved.get()
                && request
                    .url
                    .ends_with("/containers/writer-projections/query")
            {
                return Some(encode_container_query_response(&[&moved]));
            }
            introduce_signer(&eve, request).or_else(|| person.introduce(request))
        };
        let done = here.repair(&above, reads, needs_a_key_below);
        let storage = &mut here.org.storage;
        let kept = get_access_manifest_checkpoint(storage, "container", ORG, ELSEWHERE).unwrap();
        assert_eq!(kept.is_some(), by_founder, "{:?}", done.result);
        // With the move, the folder has a new key already.
        assert_eq!(done.writes.len(), 1, "{:?}", done.result);
        if by_founder {
            assert!(here.stored_key(person.id()).is_some(), "{:?}", done.result);
            assert!(here.incidents().is_empty(), "{:?}", done.result);
        } else {
            assert_refused(
                "stranger",
                done.result,
                KeyingVerificationCode::SignerMismatch,
            );
            for id in [person.id(), "eve"] {
                here.assert_knows_nothing_of(id, "stranger");
            }
        }
    }
}
