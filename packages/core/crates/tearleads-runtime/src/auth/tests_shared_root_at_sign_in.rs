//! A server can name any root folder at a sign-in. The user has signed the root of a
//! shared organization that they founded too, so the signature alone does not make it
//! the user's own: notes and folders from before the sign-in would go to all its members.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use tearleads_client::repos::containers::{
    ContainerRecord, get_container, upsert_container, upsert_verified_session_root,
};
use tearleads_client::repos::identity_pins::IdentityPinProvenance;
use tearleads_engine::seed::deterministic::derive_organization_system_slot;
use tearleads_engine::sync::session_root::accept_served_root;

use crate::WasmEngineState;
use crate::auth::tests_session_root::{
    ask_root, pin_identity, remote_root_row, replay_answer, root_batch, root_incidents,
    selected_root, sync_with_root_history, verified_root,
};
use crate::documents::tests_child_projection_fixtures::build_system_child_projection_batch;
use crate::host_bridge::HostStoragePort;
use crate::remote::tests_mutations::ROOT_ID;
use crate::sync::tests_live_sync::{ORG_ID, USER_ID, setup_authed_engine};
use crate::sync::tests_live_sync_fixtures::{LiveActor, know_founder};
use crate::test_host::NativeCallbackHost;

/// A shared organization that the user has founded. Its id is random.
const CLUB: &str = "22222222-2222-4222-8222-222222222222";
const CLUB_ROOT: &str = "40000000-0000-4000-8000-0000000000d2";
const ORIGIN: &str = "https://api.example";
const NOW: &str = "2026-04-07T00:01:00.000Z";

/// The sign-in has named the root of the club as the user's own.
fn sign_in_to_the_club() -> (NativeCallbackHost, WasmEngineState, LiveActor) {
    let (host, mut state, actor) = setup_authed_engine(true);
    pin_identity(&host, &actor, IdentityPinProvenance::SelfPin);
    know_founder(&host, CLUB, USER_ID);
    let named = (USER_ID.to_owned(), CLUB.to_owned(), CLUB_ROOT.to_owned());
    state.sync.as_mut().unwrap().session_root_binding = Some(named);
    (host, state, actor)
}

fn root_of(host: &NativeCallbackHost, organization: &str, owner: Option<&str>) -> Option<String> {
    ask_root(host, organization, owner).root_container_id
}

#[test]
fn a_sign_in_cannot_name_the_root_of_a_shared_organization() {
    let (host, mut state, actor) = sign_in_to_the_club();
    let batch = root_batch(&host, CLUB, CLUB_ROOT, &actor);
    let _ = replay_answer(&host, &mut state, 200, &batch);

    assert_eq!(root_of(&host, CLUB, Some(USER_ID)), None);
    assert_eq!(selected_root(&host, &state), None, "not asked for again");
    let incidents = root_incidents(&host);
    assert_eq!(incidents.len(), 1);
    assert_eq!(incidents[0].object_id.as_deref(), Some(CLUB_ROOT));
    assert_eq!(incidents[0].organization_id.as_deref(), Some(CLUB));
}

/// The user has worked in the club before, so this device has verified its root.
#[test]
fn a_known_root_of_a_shared_organization_is_not_the_users_own() {
    let (host, _state, _actor) = sign_in_to_the_club();
    let storage = &mut HostStoragePort::new(&host);
    // A wrong row for the personal organization does not hide the right one after it.
    let rows = [(CLUB, CLUB_ROOT), (ORG_ID, CLUB_ROOT), (ORG_ID, ROOT_ID)];
    for (organization, root) in rows {
        let known = verified_root(organization, root, USER_ID);
        upsert_verified_session_root(storage, &known).unwrap();
    }
    let mut sign_in = |organization: &str, root: &str| {
        accept_served_root(storage, ORIGIN, USER_ID, organization, root, NOW).unwrap()
    };
    assert_eq!(sign_in(CLUB, CLUB_ROOT), None);
    assert_eq!(sign_in(ORG_ID, ROOT_ID).as_deref(), Some(ROOT_ID));

    assert_eq!(root_of(&host, CLUB, Some(USER_ID)), None);
    let club = root_of(&host, CLUB, None);
    assert_eq!(club.as_deref(), Some(CLUB_ROOT), "it is the club's root");
}

/// The device has opened the club's root and holds its signed history, but no row about it.
#[test]
fn the_history_of_a_shared_root_does_not_make_it_the_users_own() {
    let (host, _state) = sync_with_root_history(CLUB, CLUB_ROOT, USER_ID);
    let club = root_of(&host, CLUB, None);
    assert_eq!(club.as_deref(), Some(CLUB_ROOT), "the history is there");
    assert_eq!(root_of(&host, CLUB, Some(USER_ID)), None);
}

#[test]
fn folders_from_before_the_sign_in_do_not_move_into_a_shared_organization() {
    let (host, mut state, actor) = sign_in_to_the_club();
    let storage = &mut HostStoragePort::new(&host);
    let local_root = ContainerRecord {
        metadata_document_id: None,
        server_created_at: None,
        server_updated_at: None,
        ..remote_root_row("local-root", "")
    };
    let draft = ContainerRecord {
        id: "draft".to_owned(),
        parent_id: Some("local-root".to_owned()),
        ..local_root.clone()
    };
    for folder in [&local_root, &draft, &remote_root_row(CLUB_ROOT, CLUB)] {
        upsert_container(storage, folder).unwrap();
    }

    let batch = root_batch(&host, CLUB, CLUB_ROOT, &actor);
    let _ = replay_answer(&host, &mut state, 200, &batch);

    let kept = get_container(storage, "draft").unwrap().unwrap();
    assert_eq!(kept.parent_id.as_deref(), Some("local-root"));
    assert_eq!(kept.organization_id, "");
    assert!(get_container(storage, "local-root").unwrap().is_some());
    assert_eq!(root_incidents(&host).len(), 1);
}

/// Only the Contacts from before the sign-in are left, without the folder above them.
#[test]
fn contacts_from_before_the_sign_in_do_not_move_into_a_shared_organization() {
    const CONTACTS: &str = "40000000-0000-4000-8000-0000000000c2";
    let (host, mut state, actor) = sign_in_to_the_club();
    let storage = &mut HostStoragePort::new(&host);
    let slot = derive_organization_system_slot("contacts", CLUB);
    let shared = ContainerRecord {
        parent_id: Some(CLUB_ROOT.to_owned()),
        system_slot: Some(slot.clone()),
        ..remote_root_row(CONTACTS, CLUB)
    };
    let local = ContainerRecord {
        id: "local-contacts".to_owned(),
        parent_id: Some("gone".to_owned()),
        organization_id: String::new(),
        metadata_document_id: None,
        server_created_at: None,
        ..shared.clone()
    };
    for folder in [&remote_root_row(CLUB_ROOT, CLUB), &shared, &local] {
        upsert_container(storage, folder).unwrap();
    }

    let batch = build_system_child_projection_batch(
        &host, CLUB, CLUB_ROOT, CONTACTS, &slot, &actor, &actor,
    );
    let _ = replay_answer(&host, &mut state, 200, &batch);

    let refused = &state.sync.as_ref().unwrap().rejected_reconcile_targets;
    assert!(refused.contains(&(CLUB.to_owned(), CONTACTS.to_owned(), true)));
    let kept = get_container(storage, "local-contacts").unwrap();
    assert_eq!(kept.unwrap().organization_id, "");
}
