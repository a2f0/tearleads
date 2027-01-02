//! Regression tests for refuted-role decoy separation, discovery quarantine
//! preservation, unverified owner gating, `Keep` withdrawal, and classification.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::container_roles::save_container_role_claim;
use tearleads_client::repos::containers::{
    delete_containers_cascade, get_container, quarantine_containers_discovery, upsert_container,
};
use tearleads_client::repos::documents::{
    get_document, replace_document_container_links, upsert_document,
};
use tearleads_client::repos::intents::LocalIntentHold;
use tearleads_client::repos::refuted_container_roles::{
    is_slot_seeking_signed_owner, list_confirmed_system_folders_with_held_documents,
    list_parents_seeking_refuted_roles,
};
use tearleads_client::repos::watermarks::list_owed_document_lane_containers;
use tearleads_client::sync::attention::SyncRefusalCode;
use tearleads_sqlite::NativeSqliteConnection;

use crate::editing::{
    CONTAINER_METADATA_APP_KIND, DOCUMENTS_APP_KIND, EnsureSystemContainerInput,
    RelinkDocumentInput, SystemFolder, ensure_system_container, release_held_documents,
    relink_document,
};
use crate::sync::SyncError;
use crate::sync::crawl::containers::container_roles::confirm_signed_container;
use crate::sync::crawl::refuted_roles_tests::{
    LATER, NOW, ROLE, add_note, assert_refuted_intent, open_db, queued_move, read_head_of, shown_in,
};
use crate::sync::runner::executor_doc_promote::prepare_local_doc_promotion;
use crate::sync::transport::coordinator::classify_sync_error;
use crate::test_support::{TestRng, seed_container, seed_document_stub};

const ROLE_B: &str = "sys_v1_trash";

fn set_slot(db: &mut NativeSqliteConnection, cid: &str, slot: Option<&str>) {
    let mut c = get_container(db, cid).unwrap().unwrap();
    c.system_slot = slot.map(str::to_owned);
    upsert_container(db, &c).unwrap();
}

fn assert_release(
    db: &mut NativeSqliteConnection,
    rng: &mut TestRng,
    cid: &str,
    slot: &str,
    expected_moved: bool,
    expected_in: &str,
) {
    let moved = release_held_documents(
        db,
        rng,
        &SystemFolder {
            container_id: cid,
            organization_id: "org-1",
            system_slot: slot,
        },
        LATER,
    )
    .unwrap();
    assert_eq!(moved, expected_moved, "release({cid}, {slot})");
    assert_eq!(shown_in(db).as_deref(), Some(expected_in));
}

#[test]
fn decoy_listing_does_not_overwrite_believed_refuted_role_or_misroute_held_docs() {
    let mut db = open_db();
    for id in ["looks-b", "real-a", "real-b"] {
        seed_container(&mut db, id, "org-1", Some("root"), true);
    }
    set_slot(&mut db, "looks-b", Some(ROLE_B));
    add_note(&mut db, None, "looks-real");

    read_head_of(&mut db, "looks-real", None);
    read_head_of(&mut db, "looks-b", None);

    // Dishonest listing now labels looks-real as ROLE_B while ROLE_B seeks an owner.
    save_container_role_claim(&mut db, "looks-real", Some(ROLE_B)).unwrap();
    read_head_of(&mut db, "looks-real", None);

    let mut rng = TestRng(7);
    assert_release(&mut db, &mut rng, "real-b", ROLE_B, false, "looks-real");
    assert_release(&mut db, &mut rng, "real-a", ROLE, true, "real-a");
}

#[test]
fn quarantined_refuted_folder_still_releases_held_doc_when_real_folder_confirmed() {
    let mut db = open_db();
    seed_container(&mut db, "real-a", "org-1", Some("root"), true);
    add_note(&mut db, None, "looks-real");
    read_head_of(&mut db, "looks-real", None);

    let quarantined = quarantine_containers_discovery(&mut db, &[("looks-real", LATER)]).unwrap();
    assert_eq!(quarantined, ["looks-real"]);

    let mut rng = TestRng(9);
    assert_release(&mut db, &mut rng, "real-a", ROLE, true, "real-a");
}

#[test]
fn unverified_remote_folder_with_stored_slot_is_not_treated_as_confirmed_owner() {
    let mut db = open_db();
    seed_container(&mut db, "unverified-remote", "org-1", Some("root"), true);
    set_slot(&mut db, "unverified-remote", Some(ROLE));
    let mut ctr = get_container(&mut db, "unverified-remote")
        .unwrap()
        .unwrap();
    ctr.metadata_document_id = Some("meta-unverified".to_owned());
    upsert_container(&mut db, &ctr).unwrap();
    add_note(&mut db, None, "looks-real");
    read_head_of(&mut db, "looks-real", None);

    assert!(
        list_confirmed_system_folders_with_held_documents(&mut db, DOCUMENTS_APP_KIND)
            .unwrap()
            .is_empty(),
        "unverified remote folder must not auto-release held docs"
    );

    seed_document_stub(
        &mut db,
        CONTAINER_METADATA_APP_KIND,
        "unverified-remote",
        "meta-unverified",
    );
    let mut meta = get_document(&mut db, CONTAINER_METADATA_APP_KIND, "unverified-remote")
        .unwrap()
        .unwrap();
    meta.access_state_hash = Some("ash-verified".to_owned());
    meta.snapshot_end_version = "v1".to_owned();
    let _ = upsert_document(&mut db, &meta).unwrap();
    assert_eq!(
        list_confirmed_system_folders_with_held_documents(&mut db, DOCUMENTS_APP_KIND).unwrap(),
        vec![(
            "unverified-remote".to_owned(),
            "org-1".to_owned(),
            ROLE.to_owned(),
        )]
    );
}

#[test]
fn classify_sync_error_maps_folder_role_refuted_directly() {
    assert_eq!(
        classify_sync_error(&SyncError::FolderRoleRefuted),
        Some(SyncRefusalCode::FolderRoleRefuted)
    );
}

fn relink_note(
    db: &mut NativeSqliteConnection,
    rng: &mut TestRng,
    target: Option<&str>,
    source: Option<&str>,
) {
    let _ = relink_document(
        db,
        rng,
        &RelinkDocumentInput {
            local_id: Some("note"),
            document_id: None,
            target_container_id: target,
            source_container_id: source,
            add_container_ids: &[],
            remove_container_ids: &[],
            replace_linked_containers: false,
            now_iso: NOW,
        },
    )
    .unwrap();
}

/// The note is also in a folder that the user cannot see, and only goes back if they can
/// see it in another.
#[test]
fn a_withdrawn_move_leaves_the_note_where_the_user_can_see_it() {
    for (is_notes_deleted, expected) in [(false, "notes"), (true, "looks-real")] {
        let mut db = open_db();
        add_note(&mut db, Some("doc-note"), "notes");
        let links = ["a-unseen", "notes"];
        replace_document_container_links(&mut db, "doc-note", &links, NOW).unwrap();
        relink_note(&mut db, &mut TestRng(17), Some("looks-real"), None);
        if is_notes_deleted {
            delete_containers_cascade(&mut db, &["notes"]).unwrap();
        }
        read_head_of(&mut db, "looks-real", None);
        assert_refuted_intent(&queued_move(&mut db));
        assert_eq!(shown_in(&mut db).as_deref(), Some(expected));
    }
}

#[test]
fn coalesced_keep_intent_into_refuted_folder_is_withdrawn_and_revalidated() {
    let mut db = open_db();
    add_note(&mut db, Some("doc-note"), "looks-real");
    replace_document_container_links(&mut db, "doc-note", &["looks-real", "notes"], NOW).unwrap();
    let mut rng = TestRng(15);
    // Unlink looks-real then re-link looks-real -> coalesces to IntentLinkOperation::Keep.
    relink_note(&mut db, &mut rng, None, Some("looks-real"));
    relink_note(&mut db, &mut rng, Some("looks-real"), None);
    read_head_of(&mut db, "looks-real", None);

    let intent = queued_move(&mut db);
    assert_refuted_intent(&intent);
    assert_eq!(intent.hold, LocalIntentHold::None);
    assert!(
        list_owed_document_lane_containers(&mut db)
            .unwrap()
            .contains(&"looks-real".to_owned()),
        "Keep withdrawal must schedule document-lane revalidation"
    );
}

#[test]
fn ensure_system_container_does_not_release_into_unverified_remote_folder() {
    let mut db = open_db();
    seed_container(&mut db, "unverified-remote", "org-1", Some("root"), true);
    set_slot(&mut db, "unverified-remote", Some(ROLE));
    add_note(&mut db, None, "looks-real");
    read_head_of(&mut db, "looks-real", None);

    let res = ensure_system_container(
        &mut db,
        &mut TestRng(23),
        &EnsureSystemContainerInput {
            local_copy_id: None,
            organization_id: "org-1",
            parent_id: "root",
            system_slot: ROLE,
            name: "Contacts",
            icon: None,
            defer_remote_sync: false,
            promote_local_only: false,
            await_parent_listing: false,
            runtime_seed: "seed",
            user_id: None,
            now_iso: LATER,
        },
        None,
    )
    .unwrap();
    assert!(
        !res.documents_moved,
        "ensure_system_container must not release held docs into unverified remote folder"
    );
    assert_eq!(shown_in(&mut db).as_deref(), Some("looks-real"));
}

#[test]
fn wrong_parent_real_folder_not_marked_decoy_while_cross_org_decoy_is() {
    let mut db = open_db();
    seed_container(&mut db, "wrong-parent", "org-1", Some("root"), true);
    seed_container(&mut db, "real-sys", "org-1", Some("wrong-parent"), true);
    seed_container(&mut db, "foreign-decoy", "org-1", Some("root"), true);
    read_head_of(&mut db, "looks-real", None);

    // (1) Cross-org folder listed under org-1 claiming ROLE MUST be suppressed for org-1.
    save_container_role_claim(&mut db, "foreign-decoy", Some(ROLE)).unwrap();
    let foreign_state = json!({
        "containerId": "foreign-decoy",
        "organizationId": "org-2",
        "parentContainerId": "root",
        "metadataDocumentId": "meta-foreign-decoy",
        "systemSlot": ROLE,
    });
    confirm_signed_container(
        &mut db,
        &crate::sync::crawl::places::roles_parse::parse_signed_container_state(&foreign_state)
            .unwrap(),
        LATER,
    )
    .unwrap();
    assert!(
        !is_slot_seeking_signed_owner(&mut db, "org-1", "foreign-decoy", ROLE).unwrap(),
        "cross-org decoy listed under victim org must be recorded as refuted decoy"
    );

    // (2) Real folder for org-1/ROLE listed under wrong parent must NOT be marked decoy.
    // Its head puts it where it is signed, and it has the role there.
    save_container_role_claim(&mut db, "real-sys", Some(ROLE)).unwrap();
    assert!(is_slot_seeking_signed_owner(&mut db, "org-1", "real-sys", ROLE).unwrap());
    read_head_of(&mut db, "real-sys", Some(ROLE));
    let real = get_container(&mut db, "real-sys").unwrap().unwrap();
    assert_eq!(real.parent_id.as_deref(), Some("root"));
    assert_eq!(real.system_slot.as_deref(), Some(ROLE));
}

#[test]
fn promote_preflight_refuses_held_document_after_role_cleared() {
    let mut db = open_db();
    add_note(&mut db, None, "looks-real");
    read_head_of(&mut db, "looks-real", None);

    let res = prepare_local_doc_promotion(&mut db, DOCUMENTS_APP_KIND, "note", "looks-real");
    assert!(
        matches!(res, Err(SyncError::FolderRoleRefuted)),
        "held unsent doc must be refused by promote preflight after role cleared"
    );
}

#[test]
fn local_only_folder_does_not_suppress_seeking_signed_owner() {
    let mut db = open_db();
    seed_container(&mut db, "local-copy", "org-1", Some("root"), true);
    let mut local = get_container(&mut db, "local-copy").unwrap().unwrap();
    local.system_slot = Some(ROLE.to_owned());
    local.server_created_at = None;
    local.server_updated_at = None;
    upsert_container(&mut db, &local).unwrap();
    read_head_of(&mut db, "looks-real", None);

    assert!(
        is_slot_seeking_signed_owner(&mut db, "org-1", "real-remote", ROLE).unwrap(),
        "local-only folder must not suppress seeking signed remote owner"
    );
    assert!(
        list_parents_seeking_refuted_roles(&mut db)
            .unwrap()
            .contains(&"root".to_owned()),
        "local-only folder must not suppress parent re-crawl for refuted role"
    );

    // Once a synced remote owner exists for the slot, seeking stops.
    local.server_created_at = Some(LATER.to_owned());
    upsert_container(&mut db, &local).unwrap();
    assert!(!is_slot_seeking_signed_owner(&mut db, "org-1", "real-remote", ROLE).unwrap());
}
