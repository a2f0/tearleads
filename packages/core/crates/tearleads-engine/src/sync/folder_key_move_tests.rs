//! A folder that is moved may have changed since this device read it, also by the
//! renewal of the folder it is moved into.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_core::canonical::StringMap;

use crate::blobs::PureRustBulkCrypto;
use crate::sync::mutations::{
    MovedContainerOutcome, move_container, rebase_container_writer_projection,
};
use crate::sync_container_stale_projection_helpers::{NOW, folder_in};
use crate::sync_container_test_helpers::signer_keys_for;
use crate::test_support::TestRng;

use super::super::step_projection_checkpoints::accept_container_projection;
use super::fixture::{Removed, SUB};
use super::repair_tests::moved_to;
use super::server_fixture::{Sent, Server};

const QUERY: &str = "/containers/writer-projections/query";
const REKEY_SUB: &str = "/containers/ctr-sub/rekey";
const MOVE: &str = "/containers/ctr-moving/move";
const MOVING: &str = "ctr-moving";

/// `MOVING` in `parent`.
fn moving_in(case: &Removed, parent: &Value) -> Value {
    folder_in(&mut TestRng(98), parent, MOVING, &case.world.alice)
}

/// `folder` once everything below `ROOT` is as it is after the removal.
fn since_the_removal(case: &Removed, folder: &Value) -> Value {
    rebase_container_writer_projection(folder, &case.stale).unwrap()
}

/// This device has seen `folder`.
fn seen(case: &mut Removed, folder: &Value) {
    let signers = signer_keys_for(&[&case.world.alice, &case.world.bob]);
    let db = &mut case.world.db;
    let author = &case.world.alice.author;
    accept_container_projection(db, folder, author, &signers, &StringMap::new(), NOW).unwrap();
}

/// Replays the move of `held`, the copy in hand, into `target`. Also returns
/// whether it turned out to have happened already.
fn replay(case: &mut Removed, server: &Server, held: &Value, target: &Value) -> (Sent, bool) {
    let mut done = false;
    let sent = case.run(case.lane(), server, |l| {
        let aes = &PureRustBulkCrypto;
        let author = l.exec.author_for_organization("org-1");
        let (ctx, keks) = l.exec.split_mutation_context_with_author_mut(&author, NOW);
        let outcome = move_container(
            l.db, l.client, aes, l.rng, l.held, held, target, true, &ctx, keks,
        )?;
        done = matches!(outcome, MovedContainerOutcome::AlreadyApplied(_));
        Ok(())
    });
    (sent, done)
}

fn hash_of_leaf(folder: &Value) -> Value {
    folder["path"].as_array().unwrap().last().unwrap()["manifestHash"].clone()
}

/// The target is outdated, and nobody may be asked to renew it for a move that has
/// happened: this user may not.
#[test]
fn a_move_that_has_happened_renews_nothing() {
    let mut case = Removed::new();
    let alice = &case.world.alice;
    let target = folder_in(&mut TestRng(94), &case.made_in, "ctr-deep", alice);
    let before = moving_in(&case, &case.world.other.writer_projection);
    let there = moved_to(&case, &before, &target);
    let (target, there) = (
        since_the_removal(&case, &target),
        since_the_removal(&case, &there),
    );
    seen(&mut case, &there);

    let server = Server::of(&[&target, &there], None).closing(SUB);
    for (held, steps) in [(&there, vec![]), (&before, vec![QUERY])] {
        let (sent, done) = replay(&mut case, &server, held, &target);
        assert!(done, "{:?}: {:?}", sent.steps(), sent.result);
        assert_eq!(sent.steps(), steps);
    }
}

/// The copy in hand says that the folder is in the target, but it has been moved
/// away again since.
#[test]
fn a_folder_that_has_left_the_target_is_moved_into_a_renewed_one() {
    let mut case = Removed::new();
    let home = &case.world.other.writer_projection;
    let there = moved_to(&case, &moving_in(&case, home), &case.made_in);
    let away = moved_to(&case, &there, home);
    let held = since_the_removal(&case, &there);
    seen(&mut case, &away);

    let (server, target) = (Server::of(&[&case.stale, &away], None), case.stale.clone());
    let (sent, done) = replay(&mut case, &server, &held, &target);
    assert!(!done);
    assert_eq!(
        sent.steps(),
        [QUERY, REKEY_SUB, QUERY, MOVE],
        "{:?}",
        sent.result
    );
    let renewed = hash_of_leaf(&server.folder(&json!(SUB)));
    assert_eq!(sent.bodies(MOVE)[0]["body"]["parentManifestHash"], renewed);
}

/// The folder is moved up into `SUB`, so the renewal of `SUB` changes what is above
/// the folder itself. Looking again can also show that somebody else has moved it.
#[test]
fn a_renewed_target_above_the_folder_is_looked_at_again() {
    for moved_meanwhile in [false, true] {
        let mut case = Removed::new();
        let alice = &case.world.alice;
        let deep = folder_in(&mut TestRng(94), &case.made_in, "ctr-deep", alice);
        let below = moving_in(&case, &deep);
        let held = since_the_removal(&case, &below);
        let moving_now = if moved_meanwhile {
            since_the_removal(&case, &moved_to(&case, &below, &case.made_in))
        } else {
            held.clone()
        };

        let (server, target) = (
            Server::of(&[&case.stale, &moving_now], None),
            case.stale.clone(),
        );
        let (sent, done) = replay(&mut case, &server, &held, &target);
        assert_eq!(done, moved_meanwhile, "{:?}", sent.result);
        let mut steps = vec![REKEY_SUB, QUERY, QUERY];
        if !moved_meanwhile {
            steps.push(MOVE);
            let renewed = hash_of_leaf(&server.folder(&json!(SUB)));
            let cited = &sent.bodies(MOVE)[0]["previousContainerPathRefs"];
            let is_renewed = |at: &Value| at["manifestHash"] == renewed;
            assert!(cited.as_array().unwrap().iter().any(is_renewed), "{cited}");
        }
        assert_eq!(sent.steps(), steps);
    }
}
