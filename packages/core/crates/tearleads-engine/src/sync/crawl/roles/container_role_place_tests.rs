//! A signed role counts only where the signed head puts the folder.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::container_roles::{list_folders_with_role, save_container_role_claim};
use tearleads_client::repos::documents::get_document;

use super::container_roles_tests::{
    NOW, TRASH, claim, folder, list, list_under, listed, open_db, read_name, signed_state,
};
use super::{confirm_signed_container, parse_signed_container_state};
use crate::editing::{CONTAINER_METADATA_APP_KIND, rename_container};
use crate::sync::RecordWriter;
use crate::sync::containers_wire::ContainerSummaryWire;
use crate::test_support::{TestRng, seed_container};

/// Bob can sign any role for a folder of his own. The head takes that folder out of
/// Alice's root, and leaves one of another organization without the role.
#[test]
fn a_signed_role_counts_only_where_its_head_puts_the_folder() {
    let mut other_org = signed_state("bobs-root", Some(TRASH));
    other_org["organizationId"] = json!("org-bob");
    for (state, parent_id, slot) in [
        (
            signed_state("bobs-root", Some(TRASH)),
            "bobs-root",
            Some(TRASH),
        ),
        (other_org, "root", None),
    ] {
        let mut db = open_db();
        let _ = list(&mut db, Some(TRASH), "meta-signed");
        confirm_signed_container(&mut db, &parse_signed_container_state(&state).unwrap(), NOW)
            .unwrap();
        let held = folder(&mut db);
        assert_eq!(held.parent_id.as_deref(), Some(parent_id));
        assert_eq!(held.system_slot.as_deref(), slot);
        assert_eq!(claim(&mut db), None);
    }
}

/// An earlier listing showed the folder where its signed role does not count.
#[test]
fn a_role_listed_in_the_wrong_place_first_counts_in_the_signed_one() {
    let mut db = open_db();
    seed_container(&mut db, "elsewhere", "org-1", Some("root"), false);
    let signed = signed_state("root", Some(TRASH));
    let _ = list_under(&mut db, "elsewhere", listed(Some(TRASH), "meta-signed"));
    assert_eq!(folder(&mut db).system_slot, None, "a claim is no proof");
    confirm_signed_container(
        &mut db,
        &parse_signed_container_state(&signed).unwrap(),
        NOW,
    )
    .unwrap();
    read_name(&mut db, "meta-signed");
    let held = folder(&mut db);
    assert_eq!(held.parent_id.as_deref(), Some("root"));
    assert_eq!(held.system_slot.as_deref(), Some(TRASH));
    assert_eq!(list(&mut db, Some(TRASH), "meta-signed"), [] as [_; 0]);
}

/// A new name that this device gave the folder says nothing about its head, so a
/// later listing still corrects the first one.
#[test]
fn a_name_given_here_does_not_prove_the_first_listing() {
    let mut db = open_db();
    let _ = list(&mut db, None, "meta-wrong");
    let mut rng = TestRng(5);
    let _ = rename_container(
        &mut db,
        &mut rng,
        "folder",
        "Salaries",
        &RecordWriter {
            peer_id: 7,
            peer_salt: None,
            new_row_salt: None,
        },
        None,
        NOW,
    )
    .unwrap();

    let asked = list(&mut db, Some(TRASH), "meta-signed");
    assert_eq!(asked, [("folder".to_owned(), "meta-signed".to_owned())]);
    let held = folder(&mut db);
    assert_eq!(held.metadata_document_id.as_deref(), Some("meta-signed"));
    assert_eq!(claim(&mut db).as_deref(), Some(TRASH));

    confirm_signed_container(
        &mut db,
        &parse_signed_container_state(&signed_state("root", Some(TRASH))).unwrap(),
        NOW,
    )
    .unwrap();
    let name = get_document(&mut db, CONTAINER_METADATA_APP_KIND, "folder");
    let sent_to = name.unwrap().unwrap().document_id;
    assert_eq!(sent_to.as_deref(), Some("meta-signed"));
}

/// A listing that shows the folder in another organization neither takes a role
/// nor gives one. A folder that was first listed there stays there.
#[test]
fn a_listing_takes_a_system_folder_to_no_other_organization() {
    let elsewhere = || ContainerSummaryWire {
        organization_id: "org-bob".to_owned(),
        ..listed(Some(TRASH), "meta-signed")
    };
    let signed = signed_state("root", Some(TRASH));
    let mut db = open_db();
    let _ = list(&mut db, Some(TRASH), "meta-signed");
    confirm_signed_container(
        &mut db,
        &parse_signed_container_state(&signed).unwrap(),
        NOW,
    )
    .unwrap();
    let _ = list_under(&mut db, "root", elsewhere());
    confirm_signed_container(
        &mut db,
        &parse_signed_container_state(&signed).unwrap(),
        NOW,
    )
    .unwrap();
    let held = folder(&mut db);
    assert_eq!(held.organization_id, "org-1");
    assert_eq!(held.system_slot.as_deref(), Some(TRASH));

    let mut db = open_db();
    let _ = list_under(&mut db, "root", elsewhere());
    confirm_signed_container(
        &mut db,
        &parse_signed_container_state(&signed).unwrap(),
        NOW,
    )
    .unwrap();
    assert_eq!(folder(&mut db).system_slot, None);
    assert_eq!(claim(&mut db), None);
}

#[test]
fn folders_with_a_stored_role_come_first() {
    let mut db = open_db();
    for (id, organization_id) in [("a", "org-1"), ("b", "org-2")] {
        seed_container(&mut db, id, organization_id, None, true);
        save_container_role_claim(&mut db, id, Some(TRASH)).unwrap();
    }
    let _ = list(&mut db, Some(TRASH), "meta-signed");
    let signed = signed_state("root", Some(TRASH));
    confirm_signed_container(
        &mut db,
        &parse_signed_container_state(&signed).unwrap(),
        NOW,
    )
    .unwrap();
    let ids = list_folders_with_role(&mut db, "org-1", TRASH);
    assert_eq!(ids.unwrap(), ["folder", "a"]);
}

#[path = "container_role_listed_access_sweep_tests.rs"]
mod container_role_listed_access_sweep_tests;
#[path = "container_role_listed_access_tests.rs"]
mod container_role_listed_access_tests;
#[path = "container_role_listed_place_tests.rs"]
mod container_role_listed_place_tests;
