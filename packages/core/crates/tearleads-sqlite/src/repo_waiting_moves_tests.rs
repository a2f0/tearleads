//! Which notes and folders a move that is not settled concerns.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::repos::containers::upsert_container;
use tearleads_client::repos::documents::replace_document_container_links;
use tearleads_client::repos::intent_ops::delete_local_intent_by_lane_subject;
use tearleads_client::repos::intents::{
    CANCELLED_HOLD_KIND, LocalIntentHold, LocalIntentLane, LocalIntentRecord,
    LocalIntentSyncStatus, PLACEMENT_RECONCILED_HOLD_KIND, upsert_local_intent,
};
use tearleads_client::repos::waiting_moves::{
    RefusedFolderMoves, container_takes_nothing_yet, container_waits_for_move,
    document_waits_for_move, move_waits_for_target,
};

use crate::NativeSqliteConnection;
use crate::repo_containers_tests::{sample_container, sample_pending_intent};
use crate::test_support::open_db;

const NOW: &str = "2026-01-02T00:00:00.000Z";

/// `root` holds `project` and `other`; `project` holds `inner` with the note.
fn device() -> NativeSqliteConnection {
    let mut conn = open_db();
    for (id, parent) in [
        ("root", None),
        ("project", Some("root")),
        ("inner", Some("project")),
        ("other", Some("root")),
    ] {
        upsert_container(&mut conn, &sample_container(id, parent, "admin", false)).unwrap();
    }
    for (document, folder) in [("note", "inner"), ("other-note", "other")] {
        replace_document_container_links(&mut conn, document, &[folder], NOW).unwrap();
    }
    conn
}

fn move_of(lane: LocalIntentLane, subject: &str) -> LocalIntentRecord {
    LocalIntentRecord {
        target_container_id: "other".to_owned(),
        ..sample_pending_intent(&format!("move-of-{subject}"), lane, subject)
    }
}

fn waits(conn: &mut NativeSqliteConnection, document: &str) -> bool {
    document_waits_for_move(conn, &format!("local-{document}"), document).unwrap()
}

#[test]
fn a_note_waits_for_its_own_move_until_it_is_settled() {
    let mut conn = device();
    assert!(!waits(&mut conn, "note"));
    let mut own = move_of(LocalIntentLane::DocumentPlacement, "note");
    for (status, expected) in [
        (LocalIntentSyncStatus::Pending, true),
        // The target folder is not on the server yet.
        (LocalIntentSyncStatus::Blocked, true),
        (LocalIntentSyncStatus::Denied, true),
        (LocalIntentSyncStatus::Unavailable, true),
        (LocalIntentSyncStatus::Synced, false),
    ] {
        own.sync_status = status;
        upsert_local_intent(&mut conn, &own).unwrap();
        assert_eq!(waits(&mut conn, "note"), expected, "{}", status.as_str());
        assert!(!waits(&mut conn, "other-note"), "{}", status.as_str());
    }
    // Refused, and the note is shown in its old folder again: the user has to end it.
    own.sync_status = LocalIntentSyncStatus::Denied;
    own.hold = LocalIntentHold::Held {
        kind: PLACEMENT_RECONCILED_HOLD_KIND.to_owned(),
        since: NOW.to_owned(),
    };
    upsert_local_intent(&mut conn, &own).unwrap();
    assert!(waits(&mut conn, "note"));
    let lane = LocalIntentLane::DocumentPlacement;
    assert!(delete_local_intent_by_lane_subject(&mut conn, lane, "note").unwrap());
    assert!(!waits(&mut conn, "note"));
    // A second folder, refused or not: the note never left its own.
    own.intent_type = "document.link".to_owned();
    for hold in [own.hold.clone(), LocalIntentHold::None] {
        own.hold = hold;
        for status in [
            LocalIntentSyncStatus::Denied,
            LocalIntentSyncStatus::Pending,
        ] {
            own.sync_status = status;
            upsert_local_intent(&mut conn, &own).unwrap();
            assert!(!waits(&mut conn, "note"), "{status:?}");
        }
    }
}

#[test]
fn a_folder_move_concerns_all_that_is_below_it() {
    let mut conn = device();
    let mut project = move_of(LocalIntentLane::ContainerMove, "project");
    for status in [
        LocalIntentSyncStatus::Pending,
        LocalIntentSyncStatus::Denied,
    ] {
        project.sync_status = status;
        upsert_local_intent(&mut conn, &project).unwrap();
        assert!(waits(&mut conn, "note"));
        assert!(!waits(&mut conn, "other-note"));
        for (folder, expected) in [
            ("project", true),
            ("inner", true),
            ("root", false),
            ("other", false),
        ] {
            let found = container_waits_for_move(&mut conn, folder).unwrap();
            assert_eq!(found, expected, "{folder}");
            let found = container_takes_nothing_yet(&mut conn, folder).unwrap();
            assert_eq!(found, expected, "into {folder}");
        }
    }
    project.sync_status = LocalIntentSyncStatus::Synced;
    upsert_local_intent(&mut conn, &project).unwrap();
    assert!(!waits(&mut conn, "note"));
}

#[test]
fn a_settled_lower_move_leaves_the_upper_one_in_force() {
    let mut conn = device();
    for folder in ["project", "inner"] {
        let moved = move_of(LocalIntentLane::ContainerMove, folder);
        upsert_local_intent(&mut conn, &moved).unwrap();
    }
    for (folder, still_waits) in [("inner", true), ("project", false)] {
        let mut moved = move_of(LocalIntentLane::ContainerMove, folder);
        moved.sync_status = LocalIntentSyncStatus::Synced;
        upsert_local_intent(&mut conn, &moved).unwrap();
        assert_eq!(waits(&mut conn, "note"), still_waits, "{folder}");
    }
}

#[test]
fn a_folder_takes_nothing_until_it_is_created() {
    let mut conn = device();
    let created = move_of(LocalIntentLane::ContainerCreate, "project");
    upsert_local_intent(&mut conn, &created).unwrap();
    for (folder, expected) in [("project", true), ("inner", false), ("root", false)] {
        let found = container_takes_nothing_yet(&mut conn, folder).unwrap();
        assert_eq!(found, expected, "{folder}");
    }
    assert!(!container_waits_for_move(&mut conn, "project").unwrap());
}

#[test]
fn a_move_waits_for_no_folder_that_lies_in_the_moved_one() {
    let mut conn = device();
    for folder in ["project", "other"] {
        let moved = move_of(LocalIntentLane::ContainerMove, folder);
        upsert_local_intent(&mut conn, &moved).unwrap();
    }
    for (folder, target, expected) in [
        ("other", "root", false),
        ("other", "inner", true),
        ("inner", "other", true),
        ("project", "inner", false),
        ("project", "project", false),
    ] {
        let found = move_waits_for_target(&mut conn, folder, target).unwrap();
        assert_eq!(found, expected, "{folder} into {target}");
    }

    // The creation of the target is still to be settled first.
    let created = move_of(LocalIntentLane::ContainerCreate, "inner");
    upsert_local_intent(&mut conn, &created).unwrap();
    assert!(move_waits_for_target(&mut conn, "project", "inner").unwrap());
}

/// `inner` was moved out of `project`, and `project` into `inner`.
#[test]
fn a_move_does_not_wait_for_a_cancelled_one_that_goes_back_into_its_folder() {
    let mut conn = device();
    let project = sample_container("project", Some("inner"), "admin", false);
    let inner = sample_container("inner", Some("other"), "admin", false);
    for folder in [project, inner] {
        upsert_container(&mut conn, &folder).unwrap();
    }
    let cancelled = LocalIntentHold::Held {
        kind: CANCELLED_HOLD_KIND.to_owned(),
        since: NOW.to_owned(),
    };
    for (hold, goes_to, expected) in [
        (LocalIntentHold::None, "project", true),
        (cancelled.clone(), "other", true),
        (cancelled, "project", false),
    ] {
        let moved = LocalIntentRecord {
            target_container_id: goes_to.to_owned(),
            hold,
            ..move_of(LocalIntentLane::ContainerMove, "inner")
        };
        upsert_local_intent(&mut conn, &moved).unwrap();
        let found = move_waits_for_target(&mut conn, "project", "inner").unwrap();
        assert_eq!(found, expected, "{:?} into {goes_to}", moved.hold);
        assert!(container_takes_nothing_yet(&mut conn, "inner").unwrap());
    }
}

#[test]
fn folders_in_a_circle_end_the_walk() {
    let mut conn = device();
    let root = sample_container("root", Some("inner"), "admin", false);
    upsert_container(&mut conn, &root).unwrap();
    assert!(!waits(&mut conn, "note"));
    let moved = move_of(LocalIntentLane::ContainerMove, "root");
    upsert_local_intent(&mut conn, &moved).unwrap();
    assert!(waits(&mut conn, "note"));
}

#[test]
fn only_a_refused_folder_move_is_named_and_only_below_the_folder() {
    let mut conn = device();
    let mut project = move_of(LocalIntentLane::ContainerMove, "project");
    for (status, code, refused) in [
        (LocalIntentSyncStatus::Pending, None, false),
        (LocalIntentSyncStatus::Blocked, None, false),
        (
            LocalIntentSyncStatus::Denied,
            Some("move_access_denied"),
            true,
        ),
        (LocalIntentSyncStatus::Unavailable, None, true),
        (LocalIntentSyncStatus::Synced, None, false),
    ] {
        project.sync_status = status;
        project.failure_code = code.map(str::to_owned);
        upsert_local_intent(&mut conn, &project).unwrap();
        let found = RefusedFolderMoves::load(&mut conn).unwrap();
        let name = status.as_str();
        assert_eq!(
            found.hold_document("local-note", Some("note"), None),
            refused,
            "{name}"
        );
        assert_eq!(
            found.hold_document("new-note", None, Some("inner")),
            refused,
            "{name}"
        );
        assert_eq!(
            found.hold_document("new-note", None, Some("project")),
            refused,
            "{name}"
        );
        assert!(!found.hold_document("local-other", Some("other-note"), Some("other")));
        assert_eq!(found.hold_folder_name("inner"), refused, "{name}");
        for folder in ["project", "root", "other"] {
            assert!(!found.hold_folder_name(folder), "{name}: {folder}");
        }
    }
}
