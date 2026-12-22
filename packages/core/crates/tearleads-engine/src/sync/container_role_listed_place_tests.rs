//! Nothing signs a folder listing, so it moves no folder whose signed place is known.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::container_reconcile::find_container_metadata_revalidation;
use tearleads_client::repos::containers::{get_container, get_unsynced_container_move_source};
use tearleads_sqlite::NativeSqliteConnection;

use super::super::container_roles_tests::{
    NOW, folder, list, list_under, listed, open_db, read_name, signed_state,
};
use super::super::{accept_held_name, confirm_signed_container};
use crate::editing::{CONTAINER_METADATA_APP_KIND, move_container};
use crate::sync::listing_reads::{retain_confirmed_places, settle_listed_document_read};
use crate::test_support::{TestRng, seed_container};

const NAME: &str = "meta-signed";

/// A folder that is signed under the root and shown there, with its name read.
fn open_signed_db() -> NativeSqliteConnection {
    let mut db = open_db();
    seed_container(&mut db, "elsewhere", "org-1", Some("root"), false);
    let _ = list(&mut db, None, NAME);
    confirm_signed_container(&mut db, &signed_state("root", None), NOW).unwrap();
    read_name(&mut db, NAME);
    db
}

fn parent(db: &mut NativeSqliteConnection) -> Option<String> {
    folder(db).parent_id
}

/// Completes a read of the folder's name whose signed head puts it under `parent_id`.
fn read_head(db: &mut NativeSqliteConnection, parent_id: &str) {
    confirm_signed_container(db, &signed_state(parent_id, None), NOW).unwrap();
    settle_listed_document_read(db, CONTAINER_METADATA_APP_KIND, "folder", NAME, &json!({}))
        .unwrap();
}

fn owes_read(db: &mut NativeSqliteConnection) -> bool {
    find_container_metadata_revalidation(db, NAME)
        .unwrap()
        .is_some()
}

#[test]
fn a_listing_moves_no_folder_until_a_signed_head_does() {
    let mut db = open_signed_db();
    for _ in 0..2 {
        let asked = list_under(&mut db, "elsewhere", listed(None, NAME));
        assert_eq!(asked, [("folder".to_owned(), NAME.to_owned())]);
        assert_eq!(parent(&mut db).as_deref(), Some("root"));
        assert!(owes_read(&mut db), "the lane has moved past the folder");
    }

    read_head(&mut db, "elsewhere");
    assert_eq!(parent(&mut db).as_deref(), Some("elsewhere"));
    assert!(!owes_read(&mut db));
    let asked = list_under(&mut db, "elsewhere", listed(None, NAME));
    assert_eq!(asked, [] as [(String, String); 0], "nothing is left to ask");
}

/// The server lies, or a replica answers that lags behind the listing.
#[test]
fn a_head_that_does_not_confirm_the_listed_place_leaves_the_read_owed() {
    let mut db = open_signed_db();
    let _ = list_under(&mut db, "elsewhere", listed(None, NAME));
    read_head(&mut db, "root");
    assert_eq!(parent(&mut db).as_deref(), Some("root"));
    assert!(owes_read(&mut db));

    // A later listing that agrees with the signed head takes the claim back.
    let _ = list(&mut db, None, NAME);
    read_head(&mut db, "root");
    assert!(!owes_read(&mut db));
}

/// What is deleted for good cannot be brought back, so whatever may have been moved is
/// left out until the signed head tells.
#[test]
fn a_permanent_deletion_leaves_out_a_folder_that_was_listed_elsewhere() {
    let mut db = open_signed_db();
    seed_container(&mut db, "inside", "org-1", Some("folder"), false);
    let mut deletable = |listed_under: &str| {
        let _ = list_under(&mut db, listed_under, listed(None, NAME));
        let ids = ["inside", "folder", "elsewhere"];
        let mut folders = ids
            .map(|id| get_container(&mut db, id).unwrap().unwrap())
            .to_vec();
        retain_confirmed_places(&mut db, &mut folders).unwrap();
        folders
            .into_iter()
            .map(|folder| folder.id)
            .collect::<Vec<_>>()
    };
    assert_eq!(deletable("root"), ["inside", "folder", "elsewhere"]);
    assert_eq!(deletable("elsewhere"), ["elsewhere"]);
    assert_eq!(deletable("root"), ["inside", "folder", "elsewhere"]);
}

/// It was read before the folder was listed elsewhere, so it cannot say whether that is right.
#[test]
fn an_older_copy_of_the_name_does_not_stand_in_for_the_owed_read() {
    let mut db = open_signed_db();
    let _ = list_under(&mut db, "elsewhere", listed(None, NAME));
    let mut is_enough = |parent_id: &str| {
        let head = signed_state(parent_id, None);
        let copy = json!({
            "documentManifest": {}, "authorizingContainerPaths": [{ "path": [{ "state": head }] }],
        });
        accept_held_name(&mut db, Some(copy), "folder", NAME, NOW)
            .unwrap()
            .is_some()
    };
    assert!(!is_enough("root"));
    assert!(is_enough("elsewhere"));
}

/// A folder that is new to the device is shown where it is listed until its head arrives.
#[test]
fn a_signed_head_puts_a_folder_right_that_was_first_listed_elsewhere() {
    let mut db = open_db();
    seed_container(&mut db, "elsewhere", "org-1", Some("root"), false);
    let _ = list_under(&mut db, "elsewhere", listed(None, NAME));
    assert_eq!(parent(&mut db).as_deref(), Some("elsewhere"));
    confirm_signed_container(&mut db, &signed_state("root", None), NOW).unwrap();
    assert_eq!(parent(&mut db).as_deref(), Some("root"));
}

/// The user's own unsent move stays visible, whatever the head says meanwhile.
#[test]
fn a_signed_head_leaves_a_folder_where_the_user_is_moving_it() {
    let mut db = open_signed_db();
    seed_container(&mut db, "chosen", "org-1", Some("root"), false);
    let _ = move_container(&mut db, &mut TestRng(7), "folder", "chosen", NOW).unwrap();

    let _ = list_under(&mut db, "elsewhere", listed(None, NAME));
    let source = get_unsynced_container_move_source(&mut db, "folder").unwrap();
    assert_eq!(source, Some(Some("elsewhere".to_owned())));
    confirm_signed_container(&mut db, &signed_state("elsewhere", None), NOW).unwrap();
    assert_eq!(parent(&mut db).as_deref(), Some("chosen"));
}
