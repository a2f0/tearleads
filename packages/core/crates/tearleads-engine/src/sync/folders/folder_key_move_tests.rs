//! A folder that is moved may have changed since this device read it, also by the
//! renewal of the folder it is moved into.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_core::canonical::StringMap;

use crate::blobs::PureRustBulkCrypto;
use crate::sync::mutations::{
    MovedContainerOutcome, move_container, rebase_container_writer_projection,
};
use crate::sync::tests::sync_container_stale_projection_helpers::{NOW, folder_in};
use crate::sync::tests::sync_container_test_helpers::signer_keys_for;
use crate::test_support::TestRng;

use super::fixture::{Removed, SUB};
use super::repair_tests::moved_to;
use super::server_fixture::{Sent, Server};
use crate::sync::steps::policy::step_projection_checkpoints::accept_container_projection;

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
    let served = crate::sync::ServedProjectionRef::from_wire(folder);
    accept_container_projection(db, served, author, &signers, &StringMap::new(), NOW).unwrap();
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
            &mut crate::sync::mutations::SyncLanePorts::new(l.db, l.client, aes, l.rng, l.held),
            crate::sync::mutations::ContainerProjectionWire::from_wire(held),
            crate::sync::mutations::ContainerProjectionWire::from_wire(target),
            true,
            &ctx,
            keks,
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

/// If `ctx.accept_held` inside `move_container` replaces an initially-private destination
/// projection with a newer projection readable by an unconfirmed user, move replay must hold
/// before wrapping keys or posting `POST /containers/{id}/move`.
#[test]
fn move_replay_rechecks_place_when_accept_held_refreshes_destination() {
    use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
    use tearleads_client::repos::typed_places::has_held_place;

    use crate::sync::mutations::workflows_move_recite::move_container_for_replay;
    use crate::sync::tests::sync_container_query_helpers::share_container_at;
    use crate::sync::tests::sync_container_test_helpers::SplitMixRng;

    let mut case = Removed::new();
    let home = case.world.other.writer_projection.clone();
    let before = moving_in(&case, &home);
    let target_old = case.stale.clone(); // SUB under ROOT (only Alice after Bob removed)
    let (shared_root, _) = share_container_at(
        &mut SplitMixRng(0x5A01),
        &case.world.current,
        &case.world.alice,
        &case.world.carol,
        "read",
        NOW,
    );
    let target_shared = rebase_container_writer_projection(&target_old, &shared_root).unwrap();
    // Advance SQLite checkpoints to `target_shared` so `target_old` is stale for `ctx.accept_held`.
    seen(&mut case, &target_shared);

    // Record typed place as `MOVING/ctr-home//` (only Alice, no Carol).
    let _ = case
        .world
        .db
        .exec(&SqlQuery {
            sql: "INSERT INTO document_typed_places(app_kind,local_id,container_id,path) VALUES('container-metadata',?1,?1,?2)".to_owned(),
            bindings: vec![
                SqlValue::Text(MOVING.to_owned()),
                SqlValue::Text(format!("{MOVING}/ctr-home//")),
            ],
        })
        .unwrap();

    // Pass `target_old` (only Alice) while SQLite already pins `target_shared` (with Carol):
    // `ctx.accept_held` inside `move_container` refreshes `dest_projection` to `target_shared`,
    // which must trigger `HeldByPlace` before wrapping keys or posting `POST /containers/{id}/move`.
    let server = Server::of(&[&target_shared, &before], None);
    let sent = case.run(case.lane(), &server, |l| {
        let author = l.exec.author_for_organization("org-1");
        let (ctx, keks) = l.exec.split_mutation_context_with_author_mut(&author, NOW);
        let _ = move_container_for_replay(
            &mut crate::sync::mutations::SyncLanePorts::new(
                l.db,
                l.client,
                &PureRustBulkCrypto,
                l.rng,
                l.held,
            ),
            crate::sync::mutations::ContainerProjectionWire::from_wire(&before),
            crate::sync::mutations::ContainerProjectionWire::from_wire(&target_old),
            &ctx,
            keks,
        )?;
        Ok(())
    });
    assert!(
        matches!(sent.result, Err(crate::sync::SyncError::HeldByPlace)),
        "must hold after accept_held refreshes dest with unconfirmed reader: {:?} {:?}",
        sent.steps(),
        sent.result
    );
    assert_eq!(sent.bodies(MOVE).len(), 0, "{:?}", sent.steps());
    assert!(has_held_place(&mut case.world.db, "container-metadata", MOVING, "").unwrap());
}
