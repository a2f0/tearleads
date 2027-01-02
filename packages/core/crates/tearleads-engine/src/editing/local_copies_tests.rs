//! What becomes of the copy of a system folder that a device made by itself.

#![allow(clippy::unwrap_used)]

use tearleads_client::repos::container_roles::save_container_role_claim;
use tearleads_client::repos::containers::{get_container, list_all_containers, upsert_container};
use tearleads_client::repos::documents::{get_document, get_document_projection, upsert_document};
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::LocalIntentLane;
use tearleads_sqlite::NativeSqliteConnection;

use crate::editing::{
    CONTAINER_METADATA_APP_KIND, EnsureSystemContainerAction, EnsureSystemContainerInput,
    EnsureSystemContainerResult, ensure_system_container,
};
use crate::sync::refuted_roles_tests::{LATER, ROLE, add_note, open_db};
use crate::test_support::{TestRng, seed_container, seed_document_stub};

/// The role that the first start gave the copy.
const EARLIER: &str = "sys_v1_earlier";

/// A device with `copy`, which holds an unsent note. The account's folders are its root and,
/// after [`list_account_folder`], `account`.
fn device_with_copy() -> NativeSqliteConnection {
    device_with_copy_of("org-1", "root")
}

/// The organization of a stored folder never changes, so it has to be made with it.
fn device_with_copy_of(organization_id: &str, parent_id: &str) -> NativeSqliteConnection {
    let mut db = open_db();
    seed_container(&mut db, "copy", organization_id, Some(parent_id), false);
    change(&mut db, "copy", |it| {
        it.metadata_document_id = None;
        it.server_created_at = None;
        it.server_updated_at = None;
        it.system_slot = Some(EARLIER.to_owned());
    });
    change(&mut db, "looks-real", |it| it.system_slot = None);
    add_note(&mut db, None, "copy");
    db
}

fn change(
    db: &mut NativeSqliteConnection,
    id: &str,
    edit: impl FnOnce(&mut tearleads_client::repos::containers::ContainerRecord),
) {
    let mut folder = get_container(db, id).unwrap().unwrap();
    edit(&mut folder);
    upsert_container(db, &folder).unwrap();
}

fn list_account_folder(db: &mut NativeSqliteConnection) {
    seed_container(db, "account", "org-1", Some("root"), true);
    change(db, "account", |it| it.system_slot = Some(ROLE.to_owned()));
}

/// The device has read the folder's name, and with it the signed head that proves its role.
fn prove_account_folder(db: &mut NativeSqliteConnection) {
    seed_document_stub(db, CONTAINER_METADATA_APP_KIND, "account", "meta-account");
    let mut name = get_document(db, CONTAINER_METADATA_APP_KIND, "account")
        .unwrap()
        .unwrap();
    name.access_state_hash = Some("state".to_owned());
    name.snapshot_end_version = "v1".to_owned();
    let _ = upsert_document(db, &name).unwrap();
}

const fn input(slot: &str) -> EnsureSystemContainerInput<'_> {
    EnsureSystemContainerInput {
        parent_id: "root",
        organization_id: "org-1",
        system_slot: slot,
        local_copy_id: Some("copy"),
        name: "Contacts",
        icon: None,
        defer_remote_sync: false,
        promote_local_only: true,
        await_parent_listing: false,
        runtime_seed: "seed",
        user_id: None,
        now_iso: LATER,
    }
}

fn ensure(db: &mut NativeSqliteConnection, slot: &str) -> EnsureSystemContainerResult {
    ensure_system_container(db, &mut TestRng(31), &input(slot), None).unwrap()
}

fn role_of(db: &mut NativeSqliteConnection, id: &str) -> Option<String> {
    get_container(db, id).unwrap().unwrap().system_slot
}

fn note_is_in(db: &mut NativeSqliteConnection) -> Option<String> {
    let note = get_document_projection(db, "note").unwrap().unwrap();
    note.container_id
}

fn is_queued(db: &mut NativeSqliteConnection, id: &str) -> bool {
    get_local_intent(db, LocalIntentLane::ContainerCreate, id)
        .unwrap()
        .is_some()
}

#[test]
fn a_copy_waits_while_a_listed_folder_claims_the_role() {
    let mut db = device_with_copy();
    list_account_folder(&mut db);
    change(&mut db, "account", |it| it.system_slot = None);
    save_container_role_claim(&mut db, "account", Some(ROLE)).unwrap();
    let err = ensure_system_container(&mut db, &mut TestRng(31), &input(ROLE), None).unwrap_err();
    assert!(err.to_string().contains("not verified yet"), "{err}");
    assert_eq!(role_of(&mut db, "copy").as_deref(), Some(EARLIER));
    assert!(!is_queued(&mut db, "copy"));
}

#[test]
fn a_copy_takes_a_role_that_no_folder_has() {
    let mut db = device_with_copy();
    let folders = list_all_containers(&mut db).unwrap().len();
    let result = ensure(&mut db, ROLE);
    assert_eq!(result.container.id, "copy");
    assert_eq!(result.container.system_slot.as_deref(), Some(ROLE));
    assert_eq!(result.action, EnsureSystemContainerAction::Promoted);
    assert!(!result.documents_moved);
    assert_eq!(role_of(&mut db, "copy").as_deref(), Some(ROLE));
    assert!(is_queued(&mut db, "copy"));
    assert_eq!(note_is_in(&mut db).as_deref(), Some("copy"));
    assert_eq!(list_all_containers(&mut db).unwrap().len(), folders);
}

#[test]
fn a_queued_copy_keeps_its_role_and_no_second_folder_is_made() {
    let mut db = device_with_copy();
    let _ = ensure(&mut db, EARLIER);
    assert!(is_queued(&mut db, "copy"));
    let folders = list_all_containers(&mut db).unwrap().len();

    let result = ensure(&mut db, ROLE);
    assert_eq!(result.container.id, "copy");
    assert_eq!(result.action, EnsureSystemContainerAction::Existing);
    assert_eq!(role_of(&mut db, "copy").as_deref(), Some(EARLIER));
    assert_eq!(list_all_containers(&mut db).unwrap().len(), folders);

    // Its upload can be on its way, so it does not fold either.
    list_account_folder(&mut db);
    prove_account_folder(&mut db);
    assert!(!ensure(&mut db, ROLE).documents_moved);
    assert_eq!(note_is_in(&mut db).as_deref(), Some("copy"));
}

#[test]
fn a_copy_folds_into_the_folder_that_has_the_role() {
    let mut db = device_with_copy();
    list_account_folder(&mut db);
    prove_account_folder(&mut db);
    let result = ensure(&mut db, ROLE);
    assert_eq!(result.container.id, "account");
    assert!(result.documents_moved);
    assert_eq!(note_is_in(&mut db).as_deref(), Some("account"));
    assert!(get_container(&mut db, "copy").unwrap().is_none());
    assert!(!ensure(&mut db, ROLE).documents_moved, "only once");
}

/// The copy may still lie under the root that this device had before it signed in.
#[test]
fn a_copy_below_another_root_folds_but_takes_no_role() {
    let mut db = device_with_copy_of("", "notes");
    let made = ensure(&mut db, ROLE);
    assert_eq!(made.action, EnsureSystemContainerAction::Created);
    assert_eq!(role_of(&mut db, "copy").as_deref(), Some(EARLIER));

    let mut db = device_with_copy_of("", "notes");
    list_account_folder(&mut db);
    prove_account_folder(&mut db);
    assert!(ensure(&mut db, ROLE).documents_moved);
    assert_eq!(note_is_in(&mut db).as_deref(), Some("account"));
}

#[test]
fn nothing_moves_into_a_folder_before_its_role_is_proven() {
    let mut db = device_with_copy();
    list_account_folder(&mut db);
    assert!(!ensure(&mut db, ROLE).documents_moved, "its name is unread");
    prove_account_folder(&mut db);
    save_container_role_claim(&mut db, "account", Some(ROLE)).unwrap();
    assert!(!ensure(&mut db, ROLE).documents_moved, "only claimed");
    assert_eq!(note_is_in(&mut db).as_deref(), Some("copy"));
    save_container_role_claim(&mut db, "account", None).unwrap();
    assert!(ensure(&mut db, ROLE).documents_moved);
}

#[test]
fn nothing_moves_into_a_folder_that_is_read_only() {
    let mut db = device_with_copy();
    list_account_folder(&mut db);
    prove_account_folder(&mut db);
    change(&mut db, "account", |it| {
        "read".clone_into(&mut it.effective_access_level);
    });
    assert!(!ensure(&mut db, ROLE).documents_moved);
    assert_eq!(note_is_in(&mut db).as_deref(), Some("copy"));
}

/// The caller may name any folder. Only one that this device made for a role is a copy.
#[test]
fn only_an_unsent_system_folder_of_the_organization_is_a_copy() {
    type Edit = fn(&mut tearleads_client::repos::containers::ContainerRecord);
    let cases: [(&str, &str, Edit); 4] = [
        ("the account has it", "org-1", |it| {
            it.server_created_at = Some(LATER.to_owned());
        }),
        ("its name was sent", "org-1", |it| {
            it.metadata_document_id = Some("meta-copy".to_owned());
        }),
        ("an ordinary folder", "org-1", |it| it.system_slot = None),
        ("another organization's", "org-2", |_| {}),
    ];
    for (case, organization_id, edit) in cases {
        let mut db = device_with_copy_of(organization_id, "root");
        list_account_folder(&mut db);
        prove_account_folder(&mut db);
        change(&mut db, "copy", edit);
        assert!(!ensure(&mut db, ROLE).documents_moved, "{case}");
        assert_eq!(note_is_in(&mut db).as_deref(), Some("copy"), "{case}");
    }
}
