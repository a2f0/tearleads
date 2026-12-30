//! A refused folder move never overrides a newer one, and never vanishes without
//! a reason.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::intents::{
    CANCELLED_HOLD_KIND, LocalIntentHold, LocalIntentSyncStatus,
};
use tearleads_client::repos::typed_places::save_signed_place;

use crate::containers::tests_refused_move_world::{
    DEST, ELSEWHERE, FOLDER, NOTHING, World, listed, removed, restored, sent,
};
use crate::host_bridge::HostStoragePort;
use crate::remote::tests_mutations::ROOT_ID;
use crate::sync::tests_live_sync::ORG_ID;

const UNHELD_PARENT: &str = "20000000-0000-4000-8000-000000000099";

#[test]
fn moving_the_folder_again_replaces_the_refused_move() {
    let mut world = World::with_refused_move();
    world.move_folder(FOLDER, ELSEWHERE);
    let queued = world.queued_move(FOLDER).unwrap();
    assert_eq!(queued.target_container_id, ELSEWHERE);
    assert_eq!(queued.failure_code, None, "a new move, not a woken one");
    world.relaunch();
    assert_eq!(world.run(), [sent(FOLDER)]);
    let parked = world.queued_move(FOLDER).unwrap();
    assert_eq!(parked.target_container_id, ELSEWHERE);
}

#[test]
fn a_listing_of_a_newer_move_cancels_the_refused_one() {
    let mut world = World::new();
    move_elsewhere_unseen(&mut world);
    world.assert_parked(FOLDER);
    let moved = listed(FOLDER, ELSEWHERE, "admin");
    world.server.listed = vec![moved];
    let _ = world.call("syncRequestCrawl", &json!({ "parentId": ELSEWHERE }));
    assert_eq!(world.run(), NOTHING);

    assert_eq!(world.queued_move(FOLDER), None);
    assert_eq!(world.parent_of(FOLDER).as_deref(), Some(ELSEWHERE));
    world.retry(FOLDER);
    world.relaunch();
    assert_eq!(world.run(), NOTHING);
}

#[test]
fn a_false_unsigned_listing_cannot_cancel_a_refused_move() {
    let mut world = World::with_refused_move();
    // Server lies in an unsigned listing while the signed projection still puts
    // `FOLDER` under `ROOT_ID`.
    world.server.listed = vec![listed(FOLDER, ELSEWHERE, "admin")];
    let _ = world.call("syncRequestCrawl", &json!({ "parentId": ELSEWHERE }));
    let _ = world.run();
    world.assert_parked(FOLDER);
    assert_eq!(
        world
            .queued_move(FOLDER)
            .unwrap()
            .source_container_id
            .as_deref(),
        Some(ROOT_ID),
        "unsigned listing must not overwrite source_container_id"
    );
    assert_eq!(world.parent_of(FOLDER).as_deref(), Some(DEST));

    // Dishonest listing claiming `FOLDER` is already in `DEST` while refusing its
    // signed projection must neither send `/move` nor drop the parked move.
    let _ = world.server.folders.remove(FOLDER);
    world.server.listed = vec![listed(FOLDER, DEST, "admin")];
    let _ = world.call("syncRequestCrawl", &json!({ "parentId": DEST }));
    assert_eq!(world.run(), NOTHING);
    world.assert_parked(FOLDER);
    assert_eq!(
        world
            .queued_move(FOLDER)
            .unwrap()
            .source_container_id
            .as_deref(),
        Some(ROOT_ID)
    );
    assert_eq!(world.parent_of(FOLDER).as_deref(), Some(DEST));
}

#[test]
fn a_refused_move_stays_visible_when_its_destination_is_gone() {
    let mut world = World::with_refused_move();
    world.server.removed = vec![removed(DEST, "deleted")];
    assert_eq!(world.list(Vec::new()), NOTHING);
    assert_eq!(world.parent_of(DEST), None, "the destination is gone here");
    assert_eq!(
        world.parent_of(FOLDER).as_deref(),
        Some(DEST),
        "the moved folder stays on this device"
    );
    world.assert_parked(FOLDER);

    world.retry(FOLDER);
    assert_eq!(world.run(), NOTHING);
    world.assert_parked(FOLDER);
    world.relaunch();
    assert_eq!(world.run(), NOTHING);
    world.assert_parked(FOLDER);
}

#[test]
fn a_refused_move_stays_visible_when_its_destination_cannot_be_read() {
    let mut world = World::with_refused_move();
    let _ = world.server.folders.remove(DEST);
    world.retry(FOLDER);
    let before = world.server.requests.len();
    assert_eq!(world.run(), NOTHING, "refused before it could be sent");
    assert!(
        world.server.requests[before..]
            .iter()
            .any(|path| path.ends_with("/containers/writer-projections/query")),
        "the server was asked"
    );
    world.assert_parked(FOLDER);
}

#[test]
fn a_newer_move_listed_after_the_wake_still_wins() {
    let mut world = World::new();
    move_elsewhere_unseen(&mut world);
    world.assert_parked(FOLDER);
    world.start();
    let woken = world.queued_move(FOLDER).unwrap();
    assert_eq!(woken.sync_status, LocalIntentSyncStatus::Pending);

    world.server.listed = vec![listed(FOLDER, ELSEWHERE, "admin")];
    let _ = world.call("syncRequestCrawl", &json!({ "parentId": ELSEWHERE }));
    let _ = world.run();
    assert!(world.server.listed.is_empty(), "the listing was asked for");
    assert_eq!(
        world
            .queued_move(FOLDER)
            .unwrap()
            .source_container_id
            .as_deref(),
        Some(ROOT_ID),
        "listing must not overwrite woken move source before verified check"
    );
    world.install_credentials();
    assert_eq!(world.run(), NOTHING);
    assert_eq!(world.queued_move(FOLDER), None);
    assert_eq!(world.parent_of(FOLDER).as_deref(), Some(ELSEWHERE));
}

#[test]
fn an_unsigned_deletion_tombstone_keeps_a_refused_move_intact() {
    let mut world = World::with_refused_move();
    world.server.removed = vec![removed(FOLDER, "deleted")];
    assert_eq!(world.list(Vec::new()), NOTHING);
    assert_eq!(world.parent_of(FOLDER), None);
    world.assert_parked(FOLDER);
    world.relaunch();
    assert_eq!(world.run(), NOTHING);
    world.assert_parked(FOLDER);
}

#[test]
fn an_unsigned_deletion_tombstone_keeps_a_new_move_intact() {
    let mut world = World::new();
    world.start();
    world.move_folder(FOLDER, DEST);
    world.remove(FOLDER, "deleted");
    world.install_credentials();
    assert_eq!(world.run(), NOTHING);
    let waiting = world
        .queued_move(FOLDER)
        .expect("unsigned deletion tombstone must not drop queued move");
    assert_eq!(
        (waiting.sync_status, waiting.failure_code.as_deref()),
        (
            LocalIntentSyncStatus::Denied,
            Some("missing_local_container")
        )
    );
}

#[test]
fn a_superseded_move_under_an_unheld_parent_stays_parked_and_crawls_ancestors() {
    let mut world = World::new();
    let _ = world.server.folders.remove(FOLDER);
    world.move_folder(FOLDER, DEST);
    assert_eq!(world.run(), NOTHING, "refused before it could be sent");
    world.assert_parked(FOLDER);

    // Verified path places `FOLDER` under `UNHELD_PARENT` inside locally held `ELSEWHERE`.
    world.serve_nested_under(FOLDER, UNHELD_PARENT, ELSEWHERE);
    world.retry(FOLDER);
    let before = world.server.requests.len();
    assert_eq!(world.run(), NOTHING);
    let parked = world
        .queued_move(FOLDER)
        .expect("superseded move must stay parked until unheld parent hydrates");
    assert_eq!(
        (
            parked.sync_status,
            parked.target_container_id.as_str(),
            parked.failure_code.as_deref(),
        ),
        (
            LocalIntentSyncStatus::Blocked,
            UNHELD_PARENT,
            Some("missing_local_container"),
        )
    );
    assert!(matches!(
        parked.hold,
        LocalIntentHold::Held { ref kind, .. } if kind == CANCELLED_HOLD_KIND
    ));
    assert_eq!(world.parent_of(FOLDER).as_deref(), Some(DEST));
    assert!(
        world.server.requests[before..]
            .iter()
            .any(|path| path.ends_with("/containers/parent-lanes/query")),
        "unheld verified parent must trigger an ancestor crawl: {:?}",
        &world.server.requests[before..]
    );

    // Once `ELSEWHERE`'s listing hydrates `UNHELD_PARENT`, the parked cancelled
    // move wakes, reparents `FOLDER` under `UNHELD_PARENT`, and settles cleanly.
    world.server.listed = vec![listed(UNHELD_PARENT, ELSEWHERE, "admin")];
    let _ = world.call("syncRequestCrawl", &json!({ "parentId": ELSEWHERE }));
    assert_eq!(world.run(), NOTHING);
    assert_eq!(world.queued_move(FOLDER), None);
    assert_eq!(world.parent_of(FOLDER).as_deref(), Some(UNHELD_PARENT));
}

/// `FOLDER` is moved elsewhere after its own move was refused, and no listing has
/// said so yet. Only the folder itself can tell.
fn move_elsewhere_unseen(world: &mut World) {
    let _ = world.server.folders.remove(FOLDER);
    world.move_folder(FOLDER, DEST);
    assert_eq!(world.run(), NOTHING, "refused before it could be sent");
    world.serve_under(FOLDER, ELSEWHERE);
}

fn assert_newer_move_wins(world: &mut World) {
    assert_eq!(world.run(), NOTHING, "the folder has been moved since");
    assert_eq!(world.queued_move(FOLDER), None);
    assert_eq!(world.parent_of(FOLDER).as_deref(), Some(ELSEWHERE));
}

/// This device knows where the folder is signed, so the listing alone does not move it. It
/// still says that the refused move is outdated.
#[test]
fn a_listing_outside_the_signed_place_ends_the_refused_move() {
    let mut world = World::new();
    move_elsewhere_unseen(&mut world);
    let mut storage = HostStoragePort::new(world.host());
    save_signed_place(&mut storage, FOLDER, Some(ROOT_ID), "[]").unwrap();

    world.server.listed = vec![listed(FOLDER, ELSEWHERE, "admin")];
    let _ = world.call("syncRequestCrawl", &json!({ "parentId": ELSEWHERE }));

    assert_newer_move_wins(&mut world);
}

#[test]
fn a_newer_move_seen_only_in_the_verified_folder_still_wins() {
    let mut world = World::new();
    move_elsewhere_unseen(&mut world);
    world.assert_parked(FOLDER);
    world.retry(FOLDER);
    assert_newer_move_wins(&mut world);
}

#[test]
fn a_newer_move_still_wins_when_the_old_destination_is_missing_locally() {
    let mut world = World::new();
    move_elsewhere_unseen(&mut world);
    world.assert_parked(FOLDER);
    // Removing `DEST` leaves `FOLDER` on this device (its origin parent is
    // `ROOT_ID`). Listing `FOLDER` under `ELSEWHERE` wakes the refused move,
    // verifies `FOLDER`, and clears the superseded move while `DEST` stays gone.
    world.remove(DEST, "access_revoked");
    assert_eq!(world.parent_of(FOLDER).as_deref(), Some(DEST));
    let mut back = restored(FOLDER);
    back["parentId"] = json!(ELSEWHERE);
    world.server.listed = vec![back];
    let _ = world.call("syncRequestCrawl", &json!({ "parentId": ELSEWHERE }));
    assert_eq!(world.run(), NOTHING);
    assert_eq!(world.parent_of(DEST), None, "old destination gone locally");
    assert_eq!(world.queued_move(FOLDER), None);
    assert_eq!(world.parent_of(FOLDER).as_deref(), Some(ELSEWHERE));
}

#[test]
fn a_waiting_move_survives_deleted_destination_and_cancels_or_retargets_cleanly() {
    // 1. Fresh waiting move (`Pending`): removing `DEST` keeps `FOLDER` on the
    // device, parks the move as `Unavailable`, and cancelling returns it to `ROOT_ID`.
    let mut world = World::new();
    world.start();
    world.move_folder(FOLDER, DEST);
    world.remove(DEST, "deleted");
    assert_eq!(world.parent_of(DEST), None);
    assert_eq!(world.parent_of(FOLDER).as_deref(), Some(DEST));
    world.install_credentials();
    assert_eq!(world.run(), NOTHING);
    let parked = world
        .queued_move(FOLDER)
        .expect("waiting move stays visible");
    assert_eq!(
        (parked.sync_status, parked.failure_code.as_deref()),
        (
            LocalIntentSyncStatus::Unavailable,
            Some("missing_local_container"),
        )
    );
    assert_eq!(world.parent_of(FOLDER).as_deref(), Some(DEST));

    let _ = world.call("cancelContainerMove", &json!({ "containerId": FOLDER }));
    assert_eq!(world.run(), NOTHING);
    assert_eq!(world.queued_move(FOLDER), None);
    assert_eq!(world.parent_of(FOLDER).as_deref(), Some(ROOT_ID));

    // 2. Retargeting to another live folder after `DEST` is deleted sends the new move.
    let mut world2 = World::new();
    world2.start();
    world2.move_folder(FOLDER, DEST);
    world2.remove(DEST, "deleted");
    world2.install_credentials();
    assert_eq!(world2.run(), NOTHING);
    world2.move_folder(FOLDER, ELSEWHERE);
    assert_eq!(world2.parent_of(FOLDER).as_deref(), Some(ELSEWHERE));
    assert_eq!(world2.run(), [sent(FOLDER)]);
}

#[test]
fn a_newer_move_parks_for_ancestor_crawl_when_quarantined_folder_is_missing() {
    let mut world = World::new();
    move_elsewhere_unseen(&mut world);
    world.assert_parked(FOLDER);
    world.remove(FOLDER, "deleted");
    assert_eq!(world.parent_of(FOLDER), None);
    world.retry(FOLDER);
    let before = world.server.requests.len();
    assert_eq!(world.run(), NOTHING);
    let parked = world
        .queued_move(FOLDER)
        .expect("superseded move stays parked as cancelled until folder hydrates");
    assert_eq!(
        (parked.sync_status, parked.target_container_id.as_str()),
        (LocalIntentSyncStatus::Blocked, ELSEWHERE)
    );
    assert!(matches!(
        parked.hold,
        LocalIntentHold::Held { ref kind, .. } if kind == CANCELLED_HOLD_KIND
    ));
    assert!(
        world.server.requests[before..]
            .iter()
            .any(|path| path.ends_with("/containers/parent-lanes/query")),
        "missing local folder must trigger crawl of verified parent: {:?}",
        &world.server.requests[before..]
    );
}

#[test]
fn a_newer_move_still_wins_when_the_old_destination_cannot_be_read() {
    let mut world = World::new();
    move_elsewhere_unseen(&mut world);
    world.assert_parked(FOLDER);
    let _ = world.server.folders.remove(DEST);
    world.retry(FOLDER);
    assert_newer_move_wins(&mut world);
}

#[test]
fn a_newer_move_beats_one_that_waited_for_a_second_factor() {
    let mut world = World::new();
    world.server.refusal = json!({ "code": "organization_two_factor_required", "error": "2fa" });
    move_elsewhere_unseen(&mut world);
    let parked = world.queued_move(FOLDER).unwrap();
    let state = (parked.sync_status, parked.failure_code.as_deref());
    let waiting = (LocalIntentSyncStatus::Denied, Some("two_factor_required"));
    assert_eq!(state, waiting);

    world.set_session("bearer-second-factor");
    assert_newer_move_wins(&mut world);
}

/// The access goes after the wake and before the move is sent.
#[test]
fn a_woken_move_waits_in_sight_for_a_folder_out_of_reach() {
    let mut world = World::with_refused_move();
    world.start();
    let reason = world.queued_move(FOLDER).unwrap().last_error;
    world.remove(FOLDER, "access_revoked");
    assert_eq!(world.parent_of(FOLDER), None, "the folder is gone here");
    world.install_credentials();
    assert_eq!(world.run(), NOTHING);
    world.assert_parked(FOLDER);
    assert_eq!(world.queued_move(FOLDER).unwrap().last_error, reason);

    let back = world.list(vec![restored(FOLDER)]);
    assert_eq!(back, [sent(FOLDER)], "access is back");
}

/// As above, but only the destination stays out of reach.
#[test]
fn a_woken_move_waits_in_sight_for_a_destination_out_of_reach() {
    let mut world = World::with_refused_move();
    world.start();
    // Only the destination is removed; the folder with the waiting move stays locally.
    world.remove(DEST, "access_revoked");
    world.install_credentials();
    assert_eq!(world.run(), NOTHING);
    let parents = (world.parent_of(FOLDER), world.parent_of(DEST));
    assert_eq!(parents, (Some(DEST.to_owned()), None));
    world.assert_parked(FOLDER);

    let back = world.list(vec![restored(DEST)]);
    assert_eq!(back, [sent(FOLDER)], "access is back");
}

#[test]
fn a_new_move_is_not_dropped_for_a_folder_out_of_reach() {
    let mut world = World::new();
    world.start();
    world.move_folder(FOLDER, DEST);
    world.remove(FOLDER, "access_revoked");
    world.install_credentials();
    assert_eq!(world.run(), NOTHING);
    let waiting = world.queued_move(FOLDER).expect("the move is still there");
    assert_eq!(
        (waiting.sync_status, waiting.failure_code.as_deref()),
        (
            LocalIntentSyncStatus::Denied,
            Some("missing_local_container")
        )
    );

    let back = world.list(vec![restored(FOLDER)]);
    assert_eq!(back, [sent(FOLDER)], "access is back");
}

#[test]
fn a_paused_org_quarantined_woken_move_sends_no_http_requests() {
    let mut world = World::with_refused_move();
    // Quarantine FOLDER directly while its move is parked.
    world.remove(FOLDER, "deleted");
    assert_eq!(world.parent_of(FOLDER), None);
    let _ = world.call(
        "setOrgSyncPause",
        &json!({ "organizationId": ORG_ID, "paused": true }),
    );
    // Waking via relaunch or explicit retry while paused must not leak any
    // writer-projections HTTP request for the quarantined folder.
    world.relaunch();
    let before = world.server.requests.len();
    assert_eq!(world.run(), NOTHING);
    world.retry(FOLDER);
    assert_eq!(world.run(), NOTHING);
    assert!(
        !world.server.requests[before..]
            .iter()
            .any(|p| p.ends_with("/containers/writer-projections/query")),
        "paused org quarantined move leaked projection HTTP: {:?}",
        &world.server.requests[before..]
    );

    // Hydrating missing paused-org containers on the cross-org root lane must
    // not wake a parked refused move while the organization remains paused.
    let mut world2 = World::with_refused_move();
    world2.remove(FOLDER, "access_revoked");
    let _ = world2.call(
        "setOrgSyncPause",
        &json!({ "organizationId": ORG_ID, "paused": true }),
    );
    world2.server.listed = vec![restored(FOLDER)];
    let _ = world2.call("syncRequestCrawl", &json!({}));
    assert_eq!(world2.run(), NOTHING);
    world2.assert_parked(FOLDER);
}
