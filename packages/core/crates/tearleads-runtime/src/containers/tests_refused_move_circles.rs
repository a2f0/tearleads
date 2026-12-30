//! Folders that two devices moved into each other. A listing shows the other
//! device's move while this device's own one still waits to be sent.

#![allow(clippy::unwrap_used)]

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, StoragePort};
use tearleads_client::repos::containers::{get_container, upsert_container};
use tearleads_client::repos::intents::{
    CANCELLED_HOLD_KIND, LocalIntentHold, LocalIntentSyncStatus, upsert_local_intent,
};
use tearleads_client::repos::typed_places::save_signed_place;

use crate::containers::tests_refused_move_world::{
    DEST, ELSEWHERE, FOLDER, NOTHING, OTHER, World, listed, sent,
};
use crate::host_bridge::HostStoragePort;
use crate::remote::tests_mutations::ROOT_ID;
use crate::sync::tests_owed_reads::seed_read_name;

/// A listing has shown `folder` in `parent` before the waiting moves are tried.
fn was_listed_in(world: &World, folder: &str, parent: &str) {
    let mut storage = HostStoragePort::new(world.host());
    let mut held = get_container(&mut storage, folder).unwrap().unwrap();
    held.parent_id = Some(parent.to_owned());
    upsert_container(&mut storage, &held).unwrap();
}

fn notices(world: &mut World) -> Vec<[Value; 2]> {
    let found = world.call("listLocalSyncNotices", &json!({}));
    let found = found["notices"].as_array().unwrap().iter();
    found
        .map(|notice| ["objectId", "refusalCode"].map(|field| notice[field].clone()))
        .collect()
}

#[test]
fn a_move_goes_back_after_its_target_was_listed_inside_the_folder() {
    let mut world = World::new();
    world.serve_in_each_other(&[FOLDER, DEST]);
    world.move_folder(FOLDER, DEST);
    was_listed_in(&world, DEST, FOLDER);

    assert_eq!(world.run(), NOTHING);

    assert_eq!(world.queued_move(FOLDER), None);
    assert_eq!(world.parent_of(FOLDER).as_deref(), Some(ROOT_ID));
    assert_eq!(world.parent_of(DEST).as_deref(), Some(FOLDER));
    let told = [json!(FOLDER), json!("container_cycle")];
    assert_eq!(notices(&mut world), [told]);
}

#[test]
fn a_move_goes_back_if_the_listing_comes_together_with_it() {
    let mut world = World::new();
    world.serve_in_each_other(&[FOLDER, DEST]);
    world.move_folder(FOLDER, DEST);

    let moves = world.list_in(FOLDER, vec![listed(DEST, FOLDER, "admin")]);

    assert_eq!(moves, NOTHING);
    assert_eq!(world.queued_move(FOLDER), None);
    assert_eq!(world.parent_of(FOLDER).as_deref(), Some(ROOT_ID));
    assert_eq!(world.parent_of(DEST).as_deref(), Some(FOLDER));
}

/// The user takes a folder out of another one, and puts the other one into it. The first move
/// cannot be taken back before the second one, which would be waiting for it.
#[test]
fn a_folder_that_changed_places_with_the_one_above_it_goes_back() {
    let mut world = World::new();
    world.serve_in_each_other(&[OTHER, FOLDER, DEST]);
    was_listed_in(&world, FOLDER, OTHER);
    world.move_folder(FOLDER, DEST);
    world.move_folder(OTHER, FOLDER);

    assert_eq!(world.run(), NOTHING);

    assert_eq!(world.queued_move(OTHER), None);
    assert_eq!(world.queued_move(FOLDER), None);
    assert_eq!(world.parent_of(OTHER).as_deref(), Some(ROOT_ID));
    assert_eq!(world.parent_of(FOLDER).as_deref(), Some(OTHER));
}

/// Each target lies in the folder that the other move takes away, so that both
/// would wait for the other one.
#[test]
fn two_moves_that_close_a_circle_do_not_wait_for_each_other() {
    let mut world = World::new();
    world.serve_in_each_other(&[OTHER, DEST]);
    world.serve_in_each_other(&[FOLDER, ELSEWHERE]);
    world.move_folder(FOLDER, DEST);
    world.move_folder(OTHER, ELSEWHERE);
    was_listed_in(&world, DEST, OTHER);
    was_listed_in(&world, ELSEWHERE, FOLDER);

    let mut moves = world.run();
    moves.sort();

    assert_eq!(moves, [sent(FOLDER), sent(OTHER)]);
}

/// The newest signed head that was read here puts `folder` in `parent`.
fn was_signed_in(world: &World, folder: &str, parent: &str) {
    was_listed_in(world, folder, parent);
    let mut storage = HostStoragePort::new(world.host());
    save_signed_place(&mut storage, folder, Some(parent), "[]").unwrap();
}

/// `FOLDER` is to go back to `ELSEWHERE`, which lies in it.
fn world_of_a_blocked_way_back() -> World {
    let mut world = World::new();
    was_signed_in(&world, ELSEWHERE, FOLDER);
    world.serve_in_each_other(&[ELSEWHERE, FOLDER]);
    world.move_folder(FOLDER, DEST);
    let mut waiting = world.queued_move(FOLDER).unwrap();
    ELSEWHERE.clone_into(&mut waiting.target_container_id);
    waiting.sync_status = LocalIntentSyncStatus::Blocked;
    waiting.failure_code = Some("container_cycle".to_owned());
    waiting.hold = LocalIntentHold::Held {
        kind: CANCELLED_HOLD_KIND.to_owned(),
        since: waiting.updated_at.clone(),
    };
    upsert_local_intent(&mut HostStoragePort::new(world.host()), &waiting).unwrap();
    world
}

/// The listing alone frees nothing, so the signed head has to wake the move.
#[test]
fn a_cancelled_move_goes_back_once_a_signed_head_has_freed_its_way() {
    let mut world = world_of_a_blocked_way_back();

    let moves = world.list(vec![listed(ELSEWHERE, ROOT_ID, "admin")]);

    assert_eq!(moves, NOTHING);
    assert_eq!(world.parent_of(ELSEWHERE).as_deref(), Some(ROOT_ID));
    assert_eq!(world.queued_move(FOLDER), None);
    assert_eq!(world.parent_of(FOLDER).as_deref(), Some(ELSEWHERE));
}

/// The sync of a note reads the heads of its folders, too.
#[test]
fn a_cancelled_move_goes_back_whatever_the_signed_head_was_read_for() {
    let mut world = world_of_a_blocked_way_back();
    was_signed_in(&world, ELSEWHERE, ROOT_ID);

    assert_eq!(world.run(), NOTHING);

    assert_eq!(world.queued_move(FOLDER), None);
    assert_eq!(world.parent_of(FOLDER).as_deref(), Some(ELSEWHERE));
}

/// The signed head of `FOLDER` can be read after the next start.
fn assert_next_start_moves_it(world: &mut World) {
    world.serve_in_each_other(&[ELSEWHERE, FOLDER]);
    world.relaunch();
    world.confirm_connection();
    let _ = world.run();
    assert_eq!(world.parent_of(FOLDER).as_deref(), Some(ELSEWHERE));
}

/// Another device took `FOLDER` out of `DEST` and then deleted `DEST`. The signed head of
/// `FOLDER` cannot be read at first.
#[test]
fn a_folder_outlives_its_old_place_until_its_signed_head_is_read() {
    for reason in ["deleted", "access_revoked"] {
        let mut world = World::new();
        was_signed_in(&world, FOLDER, DEST);
        let _ = world.list_in(ELSEWHERE, vec![listed(FOLDER, ELSEWHERE, "admin")]);
        assert_eq!(world.parent_of(FOLDER).as_deref(), Some(DEST));

        world.remove(DEST, reason);
        assert_eq!(world.parent_of(DEST), None);
        assert_eq!(world.parent_of(FOLDER).as_deref(), Some(DEST), "{reason}");

        assert_next_start_moves_it(&mut world);
    }
}

/// The server can give another folder the same name document. A read of that one settles
/// what is stored about the document, while the place of `FOLDER` is still in doubt.
#[test]
fn every_start_asks_for_a_folder_whose_place_is_in_doubt() {
    let mut world = World::new();
    was_signed_in(&world, FOLDER, DEST);
    seed_read_name(world.host(), FOLDER, &format!("meta-{FOLDER}"));
    let _ = world.list_in(ELSEWHERE, vec![listed(FOLDER, ELSEWHERE, "admin")]);
    assert_eq!(world.parent_of(FOLDER).as_deref(), Some(DEST));
    let mut storage = HostStoragePort::new(world.host());
    for sql in [
        "DELETE FROM container_metadata_revalidations",
        "DELETE FROM documents WHERE app_kind='documents'",
        "UPDATE documents SET snapshot_end_version='AA==',sync_failure_code='sync_failed'",
    ] {
        let bindings = Vec::new();
        let _ = storage
            .exec(&SqlQuery {
                sql: sql.to_owned(),
                bindings,
            })
            .unwrap();
    }

    assert_next_start_moves_it(&mut world);
}

#[test]
fn the_page_shows_a_moved_folder_although_its_name_cannot_be_read() {
    let mut world = World::new();
    was_signed_in(&world, FOLDER, DEST);
    world.serve_in_each_other(&[ELSEWHERE, FOLDER]);
    world.server.pull_status = 503;

    let _ = world.list_in(ELSEWHERE, vec![listed(FOLDER, ELSEWHERE, "admin")]);

    assert_eq!(world.parent_of(FOLDER).as_deref(), Some(ELSEWHERE));
    let failed = format!("/documents/meta-{FOLDER}/sync");
    assert!(
        world.shown_after.contains(&failed),
        "{:?}",
        world.shown_after
    );
}
