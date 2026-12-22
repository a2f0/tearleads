//! Nothing signs a folder listing, so it moves no folder whose signed place is known.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::container_reconcile::find_container_metadata_revalidation;
use tearleads_client::repos::containers::{
    ContainerRecord, get_container, get_unsynced_container_move_source, upsert_container,
};
use tearleads_client::repos::documents::{get_document, upsert_document};
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_sqlite::NativeSqliteConnection;

use super::super::container_roles_tests::{
    NOW, TRASH, folder, list, list_page, list_under, listed, open_db, read_name, signed_state,
};
use super::super::{accept_held_name, confirm_signed_container};
use crate::editing::{CONTAINER_METADATA_APP_KIND, move_container};
use crate::sync::containers_membership::needs_full_root_fallback_for_ids_item;
use crate::sync::containers_types::ContainerParentIdItemWire;
use crate::sync::listing_reads::{retain_confirmed_places, settle_listed_document_read};
use crate::test_support::{TestRng, seed_container, seed_document_stub};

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

/// Completes a read of the name of another folder.
fn read_name_of(db: &mut NativeSqliteConnection, container_id: &str, document_id: &str) {
    settle_listed_document_read(
        db,
        CONTAINER_METADATA_APP_KIND,
        container_id,
        document_id,
        &json!({}),
    )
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

#[test]
fn a_listing_moves_a_folder_only_until_its_signed_head_is_read() {
    for (slot, is_head_read, parent) in [
        (None, false, "shared"),
        (None, true, "root"),
        (Some(TRASH), true, "root"),
    ] {
        let mut db = open_db();
        seed_container(&mut db, "shared", "org-1", Some("root"), true);
        let _ = list(&mut db, slot, NAME);
        if is_head_read {
            confirm_signed_container(&mut db, &signed_state("root", slot), NOW).unwrap();
        }
        let _ = list_under(&mut db, "shared", listed(slot, NAME));
        let held = folder(&mut db);
        assert_eq!(held.parent_id.as_deref(), Some(parent));
        assert_eq!(held.system_slot.as_deref(), slot);
    }
}

/// Something in the folder can bring its signed head, before the folder or its name is read.
/// Nothing may be deleted for good then either, although every start asks for the name anyway.
#[test]
fn a_folder_whose_name_was_never_read_is_held_to_its_signed_place_too() {
    for held in ["nothing", "folder", "local system folder", "unread name"] {
        let mut db = open_db();
        seed_container(&mut db, "elsewhere", "org-1", Some("root"), false);
        if held != "nothing" {
            seed_container(&mut db, "folder", "org-1", Some("root"), false);
        }
        if held == "unread name" {
            seed_document_stub(&mut db, CONTAINER_METADATA_APP_KIND, "folder", NAME);
        }
        confirm_signed_container(&mut db, &signed_state("root", None), NOW).unwrap();
        if held == "local system folder" {
            let mut local = folder(&mut db);
            local.system_slot = Some(TRASH.to_owned());
            (local.server_created_at, local.server_updated_at) = (None, None);
            upsert_container(&mut db, &local).unwrap();
        }

        let asked = list_under(&mut db, "elsewhere", listed(None, NAME));

        assert_eq!(asked, [("folder".to_owned(), NAME.to_owned())], "{held}");
        assert_eq!(parent(&mut db).as_deref(), Some("root"), "{held}");
        assert!(owes_read(&mut db), "{held}");
        let mut folders = vec![folder(&mut db)];
        retain_confirmed_places(&mut db, &mut folders).unwrap();
        assert!(folders.is_empty(), "{held}");
    }
}

/// A page that lists everything again can be the only one that puts it right.
#[test]
fn a_page_without_a_watermark_takes_the_listed_place_back_too() {
    let mut db = open_signed_db();
    let _ = list_page(&mut db, "elsewhere", listed(None, NAME), true);
    read_head(&mut db, "root");
    assert!(owes_read(&mut db));

    let asked = list_page(&mut db, "root", listed(None, NAME), true);
    assert_eq!(asked, [("folder".to_owned(), NAME.to_owned())]);
    read_head(&mut db, "root");
    assert!(!owes_read(&mut db));
    let asked = list_page(&mut db, "root", listed(None, NAME), true);
    assert_eq!(asked, [] as [(String, String); 0], "nothing is left to ask");
}

/// The server gives another folder the same name document.
#[test]
fn a_listing_of_another_folder_leaves_the_read_owed() {
    let mut db = open_signed_db();
    let _ = list_under(&mut db, "elsewhere", listed(None, NAME));
    for (parent_id, count) in [("root", 0), ("elsewhere", 5)] {
        let mut decoy = listed(None, NAME);
        "decoy".clone_into(&mut decoy.id);
        decoy.metadata_update_count = count;
        let _ = list_under(&mut db, parent_id, decoy);
        seed_document_stub(&mut db, CONTAINER_METADATA_APP_KIND, "decoy", NAME);
        let mut name = get_document(&mut db, CONTAINER_METADATA_APP_KIND, "decoy")
            .unwrap()
            .unwrap();
        "v1".clone_into(&mut name.snapshot_end_version);
        let _ = upsert_document(&mut db, &name).unwrap();
        read_name_of(&mut db, "decoy", NAME);
    }
    read_head(&mut db, "root");
    let mut folders = vec![folder(&mut db)];
    retain_confirmed_places(&mut db, &mut folders).unwrap();
    assert_eq!(folders, [] as [ContainerRecord; 0]);
}

/// The server gave the folder the name document of another one. That one's reads count again as
/// soon as the folder's own name document is known.
#[test]
fn a_folder_that_was_listed_with_the_name_of_another_one_leaves_it_no_debt() {
    let mut db = open_db();
    seed_container(&mut db, "elsewhere", "org-1", Some("root"), false);
    let owes = |db: &mut NativeSqliteConnection| {
        find_container_metadata_revalidation(db, "meta-other")
            .unwrap()
            .is_some()
    };
    confirm_signed_container(&mut db, &signed_state("root", None), NOW).unwrap();
    let _ = list_under(&mut db, "elsewhere", listed(None, "meta-other"));
    let mut other = listed(None, "meta-other");
    "other".clone_into(&mut other.id);
    let _ = list_under(&mut db, "root", other);
    seed_document_stub(&mut db, CONTAINER_METADATA_APP_KIND, "other", "meta-other");
    read_name_of(&mut db, "other", "meta-other");
    assert!(owes(&mut db), "nothing has told yet whose name it is");

    confirm_signed_container(&mut db, &signed_state("root", None), NOW).unwrap();
    assert_eq!(folder(&mut db).metadata_document_id.as_deref(), Some(NAME));
    read_name_of(&mut db, "other", "meta-other");
    assert!(!owes(&mut db));
}

/// A sweep of ids lists everything again in full if one of them is news. The place that a
/// folder was listed in before is none, and its signed one is, as only that takes it back.
#[test]
fn a_sweep_of_ids_asks_again_only_for_a_place_that_was_not_listed_before() {
    let mut db = open_signed_db();
    let mut is_news = |parent_id: &str| {
        let item = ContainerParentIdItemWire {
            id: "folder".to_owned(),
            organization_id: "org-1".to_owned(),
            parent_id: Some(parent_id.to_owned()),
            effective_access_level: "admin".to_owned(),
            system_slot: None,
        };
        let is_news = needs_full_root_fallback_for_ids_item(
            &mut db,
            &item,
            &StringSet::new(),
            &StringMap::new(),
        );
        let _ = list_page(&mut db, parent_id, listed(None, NAME), true);
        is_news.unwrap()
    };
    assert!(!is_news("root"));
    assert!(is_news("elsewhere"));
    assert!(!is_news("elsewhere"));
    assert!(is_news("root"));
    assert!(!is_news("root"));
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
    assert!(owes_read(&mut db), "a cancelled move goes back there");
    let _ = list_page(&mut db, "elsewhere", listed(None, NAME), true);
    assert!(owes_read(&mut db), "the same listing takes nothing back");
    confirm_signed_container(&mut db, &signed_state("elsewhere", None), NOW).unwrap();
    assert_eq!(parent(&mut db).as_deref(), Some("chosen"));
}
