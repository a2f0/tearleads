//! What a container mutation sends when the server answers with a validly signed
//! container that is not the one this device last verified: an older state, which
//! still lists a removed member, or a second root with the same id.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::KeyingVerificationCode;

use super::sync_container_query_helpers::share_container_at;
use super::sync_container_stale_projection_helpers::{
    Answer, NOW, Op, World, assert_refused, opened_by_bob, run,
};
use super::sync_container_test_helpers::{
    SplitMixRng, ack_from_mutation_request, signer_keys_for, status_resp,
};
use super::sync_transport_tests::json_resp;
use crate::sync::SyncError;
use crate::sync::recipient_checkpoints::Recipient;
use crate::sync::step_projection_checkpoints::accept_container_projection;

/// What an older state would give away: the server could keep it and let Bob,
/// who was removed, open the key.
#[test]
fn a_device_that_never_saw_the_container_cannot_tell_an_older_state() {
    let mut world = World::new();
    let shared = world.shared.clone();
    for (label, op) in [
        ("rekey", Op::Rekey(&shared)),
        ("create", Op::Create(&shared)),
    ] {
        let sent = run(&mut world, op, &[], None);
        assert_eq!(opened_by_bob(&sent.writes, &world), 1, "{label}");
    }
    // Nor can it tell that a state signed on top of the older one forked off.
    let (fork, _) = share_container_at(
        &mut SplitMixRng(9),
        &shared,
        &world.alice,
        &world.carol,
        "read",
        NOW,
    );
    let signers = signer_keys_for(&[&world.alice]);
    let (author, none) = (world.alice.author, StringMap::new());
    let accept = |db: &mut _| {
        accept_container_projection(
            db,
            crate::sync::ServedProjectionRef::from_wire(&fork),
            &author,
            &signers,
            &none,
            NOW,
        )
        .map(drop)
    };
    accept(&mut World::new().db).unwrap();
    assert_refused(
        "fork",
        accept(&mut World::up_to_date().db),
        KeyingVerificationCode::Equivocation,
    );
}

#[test]
fn nothing_is_sent_for_a_container_older_than_the_one_verified() {
    let mut world = World::up_to_date();
    let (shared, current) = (world.shared.clone(), world.current.clone());
    let (child_shared, child_current) = (world.child_shared.clone(), world.child_current.clone());
    let served = [&shared, &child_shared];
    for (label, op) in [
        ("share", Op::Share(&shared)),
        ("rekey", Op::Rekey(&shared)),
        ("revoke", Op::Revoke(&shared)),
        ("move, source", Op::Move(&child_shared, &current)),
        ("move, destination", Op::Move(&child_current, &shared)),
        ("replayed move", Op::ReplayMove("ctr-child", "ctr-root")),
        ("create", Op::Create(&shared)),
    ] {
        let sent = run(&mut world, op, &served, None);
        assert!(sent.writes.is_empty(), "{label}: {:?}", sent.result);
        // The server was asked for the current state, and repeated itself.
        assert_eq!(sent.queries, 1, "{label}");
        assert_refused(label, sent.result, KeyingVerificationCode::Rollback);
    }
}

#[test]
fn an_older_container_fetched_along_the_way_gets_no_key() {
    let world = World::up_to_date();
    let (shared, current) = (world.shared.clone(), world.current.clone());
    let other = world.other.writer_projection.clone();
    let child_shared = world.child_shared.clone();
    let old_behind = world.behind_its_parent(&child_shared);
    let new_behind = world.behind_its_parent(&world.child_current);
    let new_parent = old_behind["path"][0].clone();
    let refuse = |body: Value| move |_: &Value| status_resp(409, &body);
    let ask_for_child = refuse(json!({
        "error": "descendants", "code": "container_descendant_rekeys_required",
        "requiredContainerIds": ["ctr-child"],
    }));
    let ask_for_ancestors = refuse(json!({
        "error": "stale", "code": "container_ancestor_rekeys_required",
    }));
    let state = new_behind["path"][1]["state"].clone();
    let accept_rekey = move |req: &Value| {
        let keyring = &req["keyring"];
        let parent = Some("ctr-other");
        json_resp(
            200,
            &ack_from_mutation_request(req, Some(&state), Some(keyring), parent, None),
        )
    };
    let cases: [(&str, Op<'_>, &Value, Option<Answer<'_>>, usize); 5] = [
        (
            "descendant the server asks for",
            Op::Rekey(&other),
            &child_shared,
            Some(&ask_for_child),
            1,
        ),
        (
            "share again after a 409",
            Op::Share(&current),
            &shared,
            Some(&ask_for_ancestors),
            1,
        ),
        (
            "stale level above the shared folder",
            Op::RepairForDocument("ctr-child"),
            &old_behind,
            None,
            0,
        ),
        (
            "folder that was just repaired",
            Op::Share(&new_behind),
            &old_behind,
            Some(&accept_rekey),
            1,
        ),
        (
            "parent that was just rotated",
            Op::Create(&new_behind),
            &old_behind,
            Some(&accept_rekey),
            1,
        ),
    ];
    for (label, op, served, first_write, writes) in cases {
        let mut world = World::up_to_date();
        let sent = run(&mut world, op, &[served], first_write);
        assert_eq!(sent.writes.len(), writes, "{label}: {:?}", sent.result);
        assert_eq!(opened_by_bob(&sent.writes, &world), 0, "{label}");
        assert_refused(label, sent.result, KeyingVerificationCode::Rollback);
    }
    assert_ne!(new_parent, other["path"][0]);
}

#[test]
fn another_root_with_the_same_id_is_refused_once_the_container_is_known() {
    let mut world = World::up_to_date();
    let decoy = world.bobs_root();
    for (label, op) in [
        ("share", Op::Share(&decoy)),
        ("rekey", Op::Rekey(&decoy)),
        ("create", Op::Create(&decoy)),
    ] {
        let sent = run(&mut world, op, &[&decoy], None);
        assert!(sent.writes.is_empty(), "{label}: {:?}", sent.result);
        assert_refused(label, sent.result, KeyingVerificationCode::Rollback);
    }
}

/// Another device of Alice's, or a document that named the container, moved this
/// device past the copy it still holds. The server did nothing wrong.
#[test]
fn a_held_copy_behind_the_verified_state_is_fetched_again() {
    let mut world = World::up_to_date();
    let (shared, current) = (world.shared.clone(), world.current.clone());
    let (child_shared, child_current) = (world.child_shared.clone(), world.child_current.clone());
    let served = [&current, &child_current];
    for (label, op, head) in [
        ("share", Op::Share(&shared), Some(&current)),
        ("rekey", Op::Rekey(&shared), Some(&current)),
        (
            "move, source",
            Op::Move(&child_shared, &current),
            Some(&child_current),
        ),
        (
            "move, destination",
            Op::Move(&child_current, &shared),
            Some(&child_current),
        ),
        ("create", Op::Create(&shared), None),
    ] {
        let sent = run(&mut world, op, &served, None);
        assert_eq!((sent.queries, sent.writes.len()), (1, 1), "{label}");
        assert_eq!(opened_by_bob(&sent.writes, &world), 0, "{label}");
        assert!(head.is_none_or(|head| sent.cites(head)), "{label}");
        assert!(
            matches!(sent.result, Err(SyncError::HttpStatus(ref http)) if http.status == 500),
            "{label}: {:?}",
            sent.result
        );
    }
}

/// The caller chose who gets the new key by the copy it held, so a newer one
/// needs another look at who that is.
#[test]
fn a_held_copy_behind_the_verified_state_is_not_revoked_from() {
    let mut world = World::up_to_date();
    let held = world.other.writer_projection.clone();
    let (rng, alice) = (&mut SplitMixRng(9), &world.alice);
    let (with_bob, _) = share_container_at(rng, &held, alice, &world.bob, "read", NOW);
    let (current, _) = share_container_at(rng, &with_bob, alice, &world.carol, "read", NOW);
    let signers = signer_keys_for(&[&world.alice]);
    let (author, none) = (&world.alice.author, StringMap::new());
    let cur = crate::sync::ServedProjectionRef::from_wire(&current);
    accept_container_projection(&mut world.db, cur, author, &signers, &none, NOW).unwrap();
    let sent = run(&mut world, Op::Revoke(&with_bob), &[&current], None);
    assert_eq!((sent.queries, sent.writes.len()), (1, 0));
    // Whoever asked reads the folder again then.
    assert!(
        matches!(&sent.result, Err(SyncError::RecipientBehind(Recipient::Folder(id))) if id == "ctr-other"),
        "{:?}",
        sent.result
    );
}

/// The folder itself did not change, but the one above it did.
#[test]
fn a_held_copy_below_an_older_parent_is_fetched_again() {
    let mut world = World::up_to_date();
    let held = world.child_current.clone();
    let current = world.behind_its_parent(&held);
    let signers = signer_keys_for(&[&world.alice]);
    let (author, none) = (&world.alice.author, StringMap::new());
    let cur = crate::sync::ServedProjectionRef::from_wire(&current);
    accept_container_projection(&mut world.db, cur, author, &signers, &none, NOW).unwrap();
    let sent = run(&mut world, Op::Share(&held), &[&current], None);
    assert_eq!((sent.queries, sent.writes.len()), (1, 1));
    assert!(
        sent.writes[0].url.ends_with("/containers/ctr-child/rekey"),
        "{}",
        sent.writes[0].url
    );
}

/// A copy that is still current costs no extra request.
#[test]
fn a_current_copy_is_not_fetched_again() {
    let mut world = World::up_to_date();
    let current = world.current.clone();
    for op in [
        Op::Share(&current),
        Op::Rekey(&current),
        Op::Create(&current),
    ] {
        let sent = run(&mut world, op, &[], None);
        assert_eq!((sent.queries, sent.writes.len()), (0, 1), "{op:?}");
    }
}
