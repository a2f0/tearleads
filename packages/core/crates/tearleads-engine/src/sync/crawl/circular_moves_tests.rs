//! Two people move two folders into each other: the second move cannot be sent,
//! and its folder goes back to where the server has it.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::Cell;

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentSyncStatus};
use tearleads_client::repos::local_sync_notices::list_local_sync_notices;
use tearleads_core::canonical::StringMap;

use crate::editing::cancelled_moves::is_cancelled;
use crate::sync::SyncError;
use crate::sync::mutations::ContainerMoveReplayOutcome;
use crate::sync::tests::sync_container_query_helpers::encode_container_query_response;
use crate::sync::tests::sync_container_stale_projection_helpers::{NOW, Op, World, folder_in, run};
use crate::sync::tests::sync_container_test_helpers::{
    make_root_plan, signer_keys_for, status_resp,
};
use crate::test_support::{TestRng, seed_container};

use crate::sync::crawl::refused_moves_tests::{
    move_intent, replay_once, replay_with, seed_moved_child,
};
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::policy::step_projection_checkpoints::accept_container_projection;
use crate::sync::steps::repair::step_repair_carried::step_repair_carried_founder_tests::moved_by;
use crate::sync::steps::repair::step_repair_stale_tests::lane_of;

/// `ctr-child` waits to be moved into `ctr-dest`, and the server already has
/// `ctr-dest` inside `ctr-child`, which it lists in `ctr-other`.
struct Circle {
    world: World,
    exec: DefaultSyncLaneExecutor,
    child: Value,
    dest: Value,
}

impl Circle {
    /// `moved_from` is where this device had the folder before the move.
    fn new(moved_from: &str) -> Self {
        Self::of(moved_from, |world| world.child_current.clone())
    }

    fn of(moved_from: &str, moved: impl Fn(&World) -> Value) -> Self {
        let mut world = World::new();
        let child = moved(&world);
        let dest = folder_in(&mut TestRng(91), &child, "ctr-dest", &world.alice);
        let mut exec = lane_of(&world.alice);
        exec.signer_public_keys = signer_keys_for(&[&world.alice, &world.bob]);
        exec.register_user_target(world.alice.target.clone());
        exec.register_user_target(world.bob.target.clone());
        let other = crate::sync::ServedProjectionRef::from_wire(&world.other.writer_projection);
        accept_container_projection(
            &mut world.db,
            other,
            &world.alice.author,
            &exec.signer_public_keys,
            &StringMap::new(),
            NOW,
        )
        .unwrap();
        seed_moved_child(&mut world, moved_from, "ctr-dest", 92);
        Self {
            world,
            exec,
            child,
            dest,
        }
    }

    fn list_destination_in_the_moved_folder(&mut self) {
        let listed = SqlQuery {
            sql: r#"UPDATE "containers" SET parent_id = ?1 WHERE id = ?2"#.to_owned(),
            bindings: vec![
                SqlValue::Text("ctr-child".to_owned()),
                SqlValue::Text("ctr-dest".to_owned()),
            ],
        };
        let _ = self.world.db.exec(&listed).unwrap();
    }

    fn replay(&mut self) -> ContainerMoveReplayOutcome {
        let intent = move_intent(&mut self.world);
        replay_once(
            &mut self.world,
            &mut self.exec,
            &intent,
            &[&self.child, &self.dest],
        )
    }

    fn parent_of(&mut self, id: &str) -> Option<String> {
        get_container(&mut self.world.db, id)
            .unwrap()
            .unwrap()
            .parent_id
    }

    fn assert_taken_back(&mut self) {
        assert_eq!(self.parent_of("ctr-child").as_deref(), Some("ctr-other"));
        let db = &mut self.world.db;
        let waiting = get_local_intent(db, LocalIntentLane::ContainerMove, "ctr-child").unwrap();
        assert!(waiting.is_none(), "{waiting:?}");
        self.assert_told_once();
    }

    fn assert_told_once(&mut self) {
        let notices = list_local_sync_notices(&mut self.world.db).unwrap();
        let shown: Vec<_> = notices
            .iter()
            .map(|n| (n.object_id.as_str(), n.refusal_code.as_str()))
            .collect();
        assert_eq!(shown, [("ctr-child", "container_cycle")]);
    }
}

#[test]
fn a_move_into_a_folder_that_was_moved_into_it_is_taken_back() {
    let mut circle = Circle::new("ctr-other");
    assert_eq!(circle.replay(), ContainerMoveReplayOutcome::Reverted);
    circle.assert_taken_back();
}

#[test]
fn a_circle_that_a_listing_already_shows_here_is_opened_again() {
    let mut circle = Circle::new("ctr-other");
    circle.list_destination_in_the_moved_folder();
    assert_eq!(circle.replay(), ContainerMoveReplayOutcome::Reverted);
    circle.assert_taken_back();
    assert_eq!(circle.parent_of("ctr-dest").as_deref(), Some("ctr-child"));
}

/// The folder that the destination now lies in has a reader whom the user did
/// not see there. Nobody is asked about that: the move is impossible anyway.
#[test]
fn a_circle_through_a_shared_folder_asks_for_no_confirmation() {
    let mut circle = Circle::of("ctr-other", |world| world.child_shared.clone());
    assert_eq!(circle.replay(), ContainerMoveReplayOutcome::Reverted);
    circle.assert_taken_back();
}

/// Somebody else has moved the folder as well, and no listing has said so yet.
#[test]
fn a_circle_goes_back_to_the_signed_folder_and_not_to_the_one_shown_before() {
    let mut circle = Circle::new("ctr-root");
    seed_container(&mut circle.world.db, "ctr-other", "org-1", None, true);
    assert_eq!(circle.replay(), ContainerMoveReplayOutcome::Reverted);
    circle.assert_taken_back();
}

#[test]
fn a_circle_waits_for_a_signed_folder_that_is_not_here_yet() {
    let mut circle = Circle::new("ctr-root");
    assert_eq!(
        circle.replay(),
        ContainerMoveReplayOutcome::ParentCrawlNeeded {
            parent_container_ids: Vec::new()
        }
    );
    let waiting = move_intent(&mut circle.world);
    assert!(is_cancelled(&waiting), "{waiting:?}");
    circle.assert_told_once();
}

/// Kept copies can be out of date, so that a circle in them proves nothing.
#[test]
fn a_circle_in_kept_copies_is_read_from_the_server_first() {
    let mut circle = Circle::new("ctr-other");
    for kept in [&circle.child, &circle.dest] {
        let id = kept["containerId"].as_str().unwrap().to_owned();
        circle
            .exec
            .prime_verified_container_projection(id, kept.clone());
    }
    let intent = move_intent(&mut circle.world);
    let refused = replay_with(&mut circle.world, &mut circle.exec, &intent, |_| {
        status_resp(503, &json!({ "error": "unavailable" }))
    });
    assert!(
        matches!(refused, Err(SyncError::HttpStatus(ref http)) if http.status == 503),
        "{refused:?}"
    );
    assert_eq!(circle.parent_of("ctr-child").as_deref(), Some("ctr-dest"));

    assert_eq!(circle.replay(), ContainerMoveReplayOutcome::Reverted);
    circle.assert_taken_back();
}

/// The folder moves once more between the reads of the two folders, which the second one
/// shows. The server shows its new place `times` times, and refuses to after that.
fn replay_with_a_later_move(
    times: usize,
) -> (Circle, Result<ContainerMoveReplayOutcome, SyncError>) {
    let mut circle = Circle::new("ctr-other");
    let alice = &circle.world.alice;
    let shelf = make_root_plan(&mut TestRng(93), "org-1", "ctr-shelf", alice).writer_projection;
    let moved = moved_by(alice, &circle.child, &shelf);
    let dest = folder_in(&mut TestRng(94), &moved, "ctr-dest", alice);
    let signers = &circle.exec.signer_public_keys;
    let (db, author) = (&mut circle.world.db, &circle.world.alice.author);
    accept_container_projection(
        db,
        crate::sync::ServedProjectionRef::from_wire(&shelf),
        author,
        signers,
        &StringMap::new(),
        NOW,
    )
    .unwrap();
    seed_container(db, "ctr-shelf", "org-1", None, true);

    let was_dest_read = Cell::new(false);
    let shown = Cell::new(0);
    let intent = move_intent(&mut circle.world);
    let served = |id: &Value| match id.as_str() {
        Some("ctr-dest") => {
            was_dest_read.set(true);
            &dest
        }
        _ if was_dest_read.get() => {
            shown.set(shown.get() + 1);
            &moved
        }
        _ => &circle.child,
    };
    let outcome = replay_with(&mut circle.world, &mut circle.exec, &intent, |req| {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let asked = body["containerIds"].as_array().unwrap().iter();
        let answer = encode_container_query_response(&asked.map(served).collect::<Vec<_>>());
        if shown.get() > times {
            return status_resp(403, &json!({ "error": "no" }));
        }
        answer
    });
    assert!(
        shown.get() > 1,
        "the folder is read again to take the move back"
    );
    (circle, outcome)
}

#[test]
fn a_circle_goes_back_to_where_the_folder_is_by_now() {
    let (mut circle, outcome) = replay_with_a_later_move(usize::MAX);
    assert_eq!(outcome.unwrap(), ContainerMoveReplayOutcome::Reverted);
    assert_eq!(circle.parent_of("ctr-child").as_deref(), Some("ctr-shelf"));
    circle.assert_told_once();
}

/// The lane goes on with other moves, and this one names its reason.
#[test]
fn a_circle_is_parked_if_the_folder_cannot_be_read_again() {
    let (mut circle, outcome) = replay_with_a_later_move(1);
    assert_eq!(outcome.unwrap(), ContainerMoveReplayOutcome::Parked);
    let parked = move_intent(&mut circle.world);
    assert_eq!(parked.sync_status, LocalIntentSyncStatus::Denied);
    assert_eq!(parked.failure_code.as_deref(), Some("move_access_denied"));
}

#[test]
fn a_circle_is_not_parked_if_its_notice_cannot_be_stored() {
    let mut circle = Circle::new("ctr-root");
    let full = SqlQuery {
        sql: "CREATE TRIGGER full BEFORE INSERT ON local_sync_notices
              BEGIN SELECT RAISE(ABORT, 'the disk is full'); END"
            .to_owned(),
        bindings: Vec::new(),
    };
    let _ = circle.world.db.exec(&full).unwrap();
    let intent = move_intent(&mut circle.world);
    let served = [&circle.child, &circle.dest];
    let failed = replay_with(&mut circle.world, &mut circle.exec, &intent, |_| {
        encode_container_query_response(&served)
    });
    assert!(failed.is_err(), "{failed:?}");
    assert!(!is_cancelled(&move_intent(&mut circle.world)));
}

/// Every folder of a root lies inside it, but that is not why it cannot move.
#[test]
fn a_root_folder_is_refused_as_one_that_never_moves() {
    let mut world = World::new();
    let root = world.current.clone();
    let inside = folder_in(&mut TestRng(95), &root, "ctr-inside", &world.alice);
    let refused = run(&mut world, Op::Move(&root, &inside), &[], None).result;
    assert!(matches!(refused, Err(SyncError::Keying(_))), "{refused:?}");
}
