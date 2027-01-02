//! Regression tests for discovery quarantine preserving folders placed under
//! a removed destination solely by an unsynced `container.move` intent.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use tearleads_client::ports::StringSet;
use tearleads_client::repos::containers::{
    TombstoneReason, clear_container_tombstone_if_generation, delete_containers_cascade,
    get_container, get_container_tombstone, quarantine_containers_discovery,
    quarantine_containers_discovery_preserving, record_container_tombstone,
    update_unsynced_container_move_source, upsert_container,
};
use tearleads_client::repos::documents::{
    list_document_container_links, replace_document_container_links, upsert_document,
};
use tearleads_client::repos::intent_ops::{get_local_intent, new_container_move_intent};
use tearleads_client::repos::intents::{
    CANCELLED_HOLD_KIND, LocalIntentHold, LocalIntentLane, LocalIntentSyncStatus,
    upsert_local_intent,
};
use tearleads_client::repos::listed_places::{
    compare_listed_place, find_listed_place, list_folders_in_doubt,
};
use tearleads_client::repos::typed_places::save_signed_place;

use crate::NativeSqliteConnection;
use crate::repo_containers_tests::sample_container;
use crate::repo_docs_tests::sample_document;
use crate::test_support::open_db;

const T0: &str = "2026-04-01T00:00:00.000Z";
const T1: &str = "2026-04-01T00:01:00.000Z";

fn seed_folders(db: &mut NativeSqliteConnection, specs: &[(&str, Option<&str>, bool)]) {
    for &(id, parent_id, synced) in specs {
        let mut rec = sample_container(id, parent_id, "admin", parent_id.is_none());
        rec.metadata_document_id = synced.then(|| format!("meta-{id}"));
        rec.server_created_at = synced.then(|| T0.to_owned());
        rec.server_updated_at = synced.then(|| T0.to_owned());
        upsert_container(db, &rec).unwrap();
    }
}

fn seed_move(
    db: &mut NativeSqliteConnection,
    subject: &str,
    target: &str,
    source: &str,
    status: LocalIntentSyncStatus,
    hold: LocalIntentHold,
) {
    let mut rec = new_container_move_intent(
        &format!("mv-{subject}"),
        subject,
        target,
        source.to_owned(),
        false,
        T0.to_owned(),
        T0,
    );
    rec.sync_status = status;
    rec.hold = hold;
    upsert_local_intent(db, &rec).unwrap();
}

fn seed_create(db: &mut NativeSqliteConnection, subject: &str, target: &str, source: Option<&str>) {
    let mut rec = new_container_move_intent(
        &format!("cr-{subject}"),
        subject,
        target,
        String::new(),
        false,
        T0.to_owned(),
        T0,
    );
    rec.lane = LocalIntentLane::ContainerCreate;
    "container.create".clone_into(&mut rec.intent_type);
    rec.source_container_id = source.map(str::to_owned);
    upsert_local_intent(db, &rec).unwrap();
}

#[test]
fn quarantine_preserves_waiting_move_subtree_and_doc_links_when_destination_removed() {
    let mut db = open_db();
    seed_folders(
        &mut db,
        &[
            ("root", None, true),
            ("dest", Some("root"), true),
            ("dest-sub", Some("dest"), true),
            ("moved", Some("dest-sub"), true),
            ("moved-child", Some("moved"), true),
        ],
    );
    let mut doc = sample_document();
    "local-doc-in-moved".clone_into(&mut doc.local_id);
    doc.document_id = Some("doc-in-moved".to_owned());
    let _ = upsert_document(&mut db, &doc).unwrap();
    replace_document_container_links(&mut db, "doc-in-moved", &["moved"], T0).unwrap();
    seed_move(
        &mut db,
        "moved",
        "dest-sub",
        "root",
        LocalIntentSyncStatus::Pending,
        LocalIntentHold::None,
    );

    let mut removed = quarantine_containers_discovery(&mut db, &[("dest", T1)]).unwrap();
    removed.sort();
    assert_eq!(removed, vec!["dest", "dest-sub"]);
    for gone in ["dest", "dest-sub"] {
        assert!(get_container(&mut db, gone).unwrap().is_none(), "{gone}");
    }
    for kept in ["moved", "moved-child"] {
        assert!(get_container(&mut db, kept).unwrap().is_some(), "{kept}");
        assert!(
            get_container_tombstone(&mut db, kept).unwrap().is_none(),
            "{kept}"
        );
    }
    assert_eq!(
        list_document_container_links(&mut db, "doc-in-moved").unwrap(),
        vec!["moved"]
    );
}

#[test]
fn quarantine_cascades_moves_entirely_inside_removed_subtree_and_explicit_roots() {
    let mut db = open_db();
    seed_folders(
        &mut db,
        &[
            ("root", None, true),
            ("dest", Some("root"), true),
            // `d2` is shallower than `d1` so BFS visits `d2` before `d1`.
            ("d2", Some("dest"), true),
            ("mid", Some("dest"), true),
            ("d1", Some("mid"), true),
            ("internal", Some("d2"), true),
            ("internal-child", Some("internal"), true),
            ("external", Some("internal"), true),
        ],
    );
    seed_move(
        &mut db,
        "internal",
        "d2",
        "d1",
        LocalIntentSyncStatus::Pending,
        LocalIntentHold::None,
    );
    seed_move(
        &mut db,
        "external",
        "internal",
        "root",
        LocalIntentSyncStatus::Unavailable,
        LocalIntentHold::None,
    );

    let mut removed = quarantine_containers_discovery(&mut db, &[("dest", T1)]).unwrap();
    removed.sort();
    assert_eq!(
        removed,
        vec!["d1", "d2", "dest", "internal", "internal-child", "mid"]
    );
    assert!(get_container(&mut db, "internal").unwrap().is_none());
    assert!(get_container(&mut db, "external").unwrap().is_some());

    // Explicit removal of `external` itself overrides move-origin preservation.
    let explicit = quarantine_containers_discovery_preserving(
        &mut db,
        &[("external", T1)],
        &StringSet::from(["external".to_owned()]),
    )
    .unwrap();
    assert_eq!(explicit.quarantined_ids, vec!["external"]);
    assert!(get_container(&mut db, "external").unwrap().is_none());
}

/// Somebody has moved the folder "moved" from "old" to "new", as a listing said. Its signed
/// head was not read yet. The user of this device can be moving it to "chosen".
fn open_moved_db(is_user_moving_it: bool) -> NativeSqliteConnection {
    let mut db = open_db();
    let shown_in = if is_user_moving_it { "chosen" } else { "old" };
    seed_folders(
        &mut db,
        &[
            ("root", None, true),
            ("old", Some("root"), true),
            ("new", Some("root"), true),
            ("chosen", Some("root"), true),
            ("moved", Some(shown_in), true),
            ("inside", Some("moved"), true),
        ],
    );
    save_signed_place(&mut db, "moved", Some("old"), "[]").unwrap();
    let signed = compare_listed_place(&mut db, "moved", Some("new")).unwrap();
    assert_eq!(signed, Some(Some("old".to_owned())));
    if is_user_moving_it {
        let (status, hold) = (LocalIntentSyncStatus::Pending, LocalIntentHold::None);
        seed_move(&mut db, "moved", "chosen", "old", status, hold);
    }
    db
}

/// Somebody moved the folder out before the one around it was removed. Its signed head was
/// not read yet, and nothing lists it a second time.
#[test]
fn quarantine_leaves_a_folder_that_was_listed_outside_the_removed_ones() {
    for (removed, is_user_moving_it, is_kept) in [
        (&["old"][..], false, true),
        (&["old", "new"], false, false),
        (&["old", "chosen"], true, true),
        (&["old", "chosen", "new"], true, false),
        (&["old", "moved"], false, false),
    ] {
        let mut db = open_moved_db(is_user_moving_it);
        let named: Vec<(&str, &str)> = removed.iter().map(|id| (*id, T1)).collect();
        let _ = quarantine_containers_discovery(&mut db, &named).unwrap();

        for id in ["moved", "inside"] {
            let is_held = get_container(&mut db, id).unwrap().is_some();
            assert_eq!(is_held, is_kept, "{id} without {removed:?}");
        }
        delete_containers_cascade(&mut db, &["moved"]).unwrap();
        assert_eq!(find_listed_place(&mut db, "moved").unwrap(), None);
    }
}

/// The server can remove them one after the other.
#[test]
fn quarantine_takes_a_moved_folder_once_all_its_places_are_gone() {
    for (is_user_moving_it, order) in [
        (false, [&["old"][..], &["new"]]),
        (false, [&["new"], &["old"]]),
        (true, [&["old", "chosen"], &["new"]]),
        (true, [&["old"], &["chosen", "new"]]),
        (true, [&["new"], &["old", "chosen"]]),
    ] {
        let mut db = open_moved_db(is_user_moving_it);
        for (step, removed) in order.into_iter().enumerate() {
            let named: Vec<(&str, &str)> = removed.iter().map(|id| (*id, T1)).collect();
            let _ = quarantine_containers_discovery(&mut db, &named).unwrap();
            for id in ["moved", "inside"] {
                let is_held = get_container(&mut db, id).unwrap().is_some();
                assert_eq!(is_held, step == 0, "{id} without {removed:?} of {order:?}");
                let is_fenced = get_container_tombstone(&mut db, id).unwrap().is_some();
                assert_eq!(is_fenced, step == 1, "{id}");
            }
        }
    }
}

/// The record of a removal stays after the folder has come back.
#[test]
fn quarantine_counts_a_folder_that_came_back_as_a_place() {
    for (restored, removed) in [("old", "new"), ("new", "old")] {
        let mut db = open_moved_db(false);
        let reason = TombstoneReason::AccessRevoked;
        let earlier = record_container_tombstone(&mut db, restored, reason, T0).unwrap();
        let generation = earlier.generation;
        assert!(clear_container_tombstone_if_generation(&mut db, restored, generation).unwrap());

        let _ = quarantine_containers_discovery(&mut db, &[(removed, T1)]).unwrap();

        for id in ["moved", "inside"] {
            let is_held = get_container(&mut db, id).unwrap().is_some();
            assert!(is_held, "{id} without {removed}");
        }
    }
}

/// Nothing would settle the doubt any more, and what is in doubt cannot be deleted for good.
#[test]
fn quarantine_leaves_no_doubt_about_what_was_in_a_removed_folder() {
    let mut db = open_moved_db(false);
    assert!(list_folders_in_doubt(&mut db).unwrap().contains("inside"));

    let preserved = StringSet::from_iter(["inside".to_owned()]);
    let _ =
        quarantine_containers_discovery_preserving(&mut db, &[("moved", T1)], &preserved).unwrap();

    assert!(get_container(&mut db, "inside").unwrap().is_some());
    assert!(!list_folders_in_doubt(&mut db).unwrap().contains("inside"));
    // The next listing is compared with the signed place again.
    let signed = compare_listed_place(&mut db, "moved", Some("new")).unwrap();
    assert_eq!(signed, Some(Some("old".to_owned())));
}

#[test]
fn quarantine_distinguishes_cancelled_moves_from_local_creates() {
    let mut db = open_db();
    seed_folders(
        &mut db,
        &[
            ("root", None, true),
            ("elsewhere", Some("root"), true),
            ("dest", Some("root"), true),
            ("born-in-dest", Some("dest"), false),
            ("moved-create", Some("dest"), false),
            ("verified-elsewhere", Some("dest"), true),
        ],
    );
    // Local-only `container.create` rows (whether born in `dest` or moved offline
    // into `dest`) still quarantine so `reconcile_quarantined_creates_in_tx`
    // retains them in Recovery Folders instead of stranding dangling rows.
    seed_create(&mut db, "born-in-dest", "dest", None);
    seed_create(&mut db, "moved-create", "dest", Some("root"));
    // Cancelled `container.move` verified under `elsewhere` survives even if
    // its original `source_container_id` was `dest`.
    seed_move(
        &mut db,
        "verified-elsewhere",
        "elsewhere",
        "dest",
        LocalIntentSyncStatus::Blocked,
        LocalIntentHold::Held {
            kind: CANCELLED_HOLD_KIND.to_owned(),
            since: T0.to_owned(),
        },
    );

    let mut removed = quarantine_containers_discovery(&mut db, &[("dest", T1)]).unwrap();
    removed.sort();
    assert_eq!(removed, vec!["born-in-dest", "dest", "moved-create"]);
    assert!(get_container(&mut db, "born-in-dest").unwrap().is_none());
    assert!(get_container(&mut db, "moved-create").unwrap().is_none());
    assert!(
        get_container(&mut db, "verified-elsewhere")
            .unwrap()
            .is_some()
    );
}

#[test]
fn update_unsynced_move_source_preserves_missing_local_container_row() {
    let cases = [
        (
            "missing-local",
            LocalIntentSyncStatus::Unavailable,
            Some("missing_local_container"),
            false,
            "root",
        ),
        (
            "unavail-none",
            LocalIntentSyncStatus::Unavailable,
            None,
            true,
            "elsewhere",
        ),
        (
            "dest-deleted",
            LocalIntentSyncStatus::Unavailable,
            Some("destination_deleted"),
            true,
            "elsewhere",
        ),
        (
            "pending-move",
            LocalIntentSyncStatus::Pending,
            None,
            true,
            "elsewhere",
        ),
    ];
    let mut db = open_db();
    for (subject, status, failure_code, expect_changed, expect_source) in cases {
        let mut rec = new_container_move_intent(
            &format!("mv-{subject}"),
            subject,
            "dest",
            "root".to_owned(),
            false,
            T0.to_owned(),
            T0,
        );
        rec.sync_status = status;
        rec.failure_code = failure_code.map(str::to_owned);
        upsert_local_intent(&mut db, &rec).unwrap();

        let changed =
            update_unsynced_container_move_source(&mut db, subject, Some("elsewhere")).unwrap();
        assert_eq!(changed, expect_changed, "{subject}");
        let stored = get_local_intent(&mut db, LocalIntentLane::ContainerMove, subject)
            .unwrap()
            .unwrap();
        assert_eq!(
            stored.source_container_id.as_deref(),
            Some(expect_source),
            "{subject}"
        );
    }
}
