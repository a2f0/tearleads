//! A folder whose key is outdated gets a new one before something is written there. Dana
//! may open that folder, and the server says who she is.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::rc::Rc;

use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::LocalIntentLane;
use tearleads_client::repos::org_identity_pins::get_effective_user_identity_pin;
use tearleads_core::keying::KeyingVerificationCode;

use crate::blobs::PureRustBulkCrypto;
use crate::editing::{CreateChildContainerInput, create_child_container};
use crate::sync::tests::sync_container_query_helpers::share_container_to;
use crate::sync::tests::sync_container_stale_projection_helpers::{NOW, assert_refused};
use crate::sync::tests::sync_container_test_helpers::SplitMixRng;
use crate::sync::tests::sync_device_chain_tests::{
    DeviceChainFixture, build_device_chain_fixture, build_device_chain_fixture_of,
    pin_fixture_root_identity,
};

use super::fixture::{DOCUMENT, HOME, NOTE, Removed, SUB, served_in};
use super::repair_tests::create_the_note;
use super::server_fixture::{Lane, Sent, Server};
use crate::sync::SyncError;
use crate::sync::documents::document_link_set::{DocumentLinkSetOp, mutate_document_link_set};
use crate::sync::mutations::{ContainerShareRecipient, replay_container_create_intent};
use crate::sync::steps::repair::step_recipient_refresh_user_tests::{
    opened, read_on_the_page, target_of,
};

const ORIGIN: &str = "https://api.tearleads.test";
const NEW_FOLDER: &str = "ctr-new";

type Work = fn(&mut Lane<'_, '_>) -> Result<(), SyncError>;

/// What renews the key of `SUB` first, and whether `DOCUMENT` is in there.
const ALL_WORK: [(&str, bool, Work); 4] = [
    ("a new note", false, |l| create_the_note(l, SUB)),
    ("a new folder", false, create_the_folder),
    ("a link into it", false, |l| link_to(l, SUB)),
    ("a link out of it", true, |l| link_to(l, HOME)),
];

fn create_the_folder(l: &mut Lane<'_, '_>) -> Result<(), SyncError> {
    let intent = get_local_intent(l.db, LocalIntentLane::ContainerCreate, NEW_FOLDER);
    let intent = intent.unwrap().unwrap();
    let mut ports =
        crate::sync::MutationPorts::new(l.exec, l.db, l.client, &PureRustBulkCrypto, l.rng, l.held);
    replay_container_create_intent(&mut ports, &intent, false, NOW).map(drop)
}

fn link_to(l: &mut Lane<'_, '_>, folder: &str) -> Result<(), SyncError> {
    let mut ports =
        crate::sync::MutationPorts::new(l.exec, l.db, l.client, &PureRustBulkCrypto, l.rng, l.held);
    mutate_document_link_set(&mut ports, DOCUMENT, folder, DocumentLinkSetOp::Link, NOW).map(drop)
}

/// `SUB` is shared with `dana`. A note and a folder wait to be made there.
fn shared_with(dana: &DeviceChainFixture) -> Removed {
    let mut case = Removed::with_sub(|world, sub| {
        let recipient = ContainerShareRecipient::User {
            target: &target_of(dana),
            access_level: "read",
        };
        share_container_to(&mut SplitMixRng(0x5A), &sub, &world.alice, &recipient, NOW).0
    });
    case.write_note(None, SUB);
    let input = CreateChildContainerInput {
        parent_id: SUB,
        organization_id: None,
        name: "New",
        icon: None,
        system_slot: None,
        container_id: Some(NEW_FOLDER),
        defer_remote_sync: false,
        await_parent_listing: false,
        runtime_seed: "seed",
        user_id: None,
        now_iso: NOW,
    };
    let rng = &mut SplitMixRng(0xF01D);
    let _ = create_child_container(&mut case.world.db, rng, &input).unwrap();
    case
}

/// The server of `case`, which says that Dana is `person`.
fn server(case: &Removed, inside: bool, person: &Rc<DeviceChainFixture>) -> Server {
    let home = &case.world.other.writer_projection;
    let document = if inside {
        served_in(&case.document_in(&case.made_in), &case.stale)
    } else {
        case.document_in(home)
    };
    Server::of(&[&case.stale, home], Some(&document)).introducing(person)
}

/// Nothing was written, and this device keeps what it wanted to write.
fn assert_stopped(case: &mut Removed, label: &str, sent: Sent) {
    let is_read = |step: &&str| step.starts_with("/auth/") || step.ends_with("/query");
    assert!(
        sent.steps().iter().all(is_read),
        "{label}: {:?}",
        sent.steps()
    );
    assert_refused(label, sent.result, KeyingVerificationCode::HashMismatch);
    let db = &mut case.world.db;
    let incidents = list_security_incidents(db, 10).unwrap();
    assert_eq!(incidents.len(), 1, "{label}");
    let queued = list_queued_history_updates(db, "documents", NOTE).unwrap();
    assert_eq!(queued.len(), 1, "{label}");
    let folder = get_local_intent(db, LocalIntentLane::ContainerCreate, NEW_FOLDER).unwrap();
    assert!(folder.is_some(), "{label}");
}

#[test]
fn nobody_who_is_invented_gets_the_new_key_of_a_folder() {
    let dana = Rc::new(build_device_chain_fixture());
    let invented = Rc::new(build_device_chain_fixture_of(0x50));
    for (label, inside, work) in ALL_WORK {
        let mut case = shared_with(&dana);
        let lying = server(&case, inside, &invented);
        let sent = case.run(case.lane(), &lying, work);
        assert_eq!(opened(&sent.requests, &invented.ep1_secret), 0, "{label}");
        assert_stopped(&mut case, label, sent);
        let org_id = case.world.alice.author.organization_id.clone();
        let stored = get_effective_user_identity_pin(
            &mut case.world.db,
            ORIGIN,
            Some(&org_id),
            dana.user_id,
        );
        assert!(stored.unwrap().is_none(), "{label}");

        // The same work goes on once the server tells the truth.
        let honest = server(&case, inside, &dana);
        let sent = case.run(case.lane(), &honest, work);
        let keys = opened(&sent.requests, &dana.ep1_secret);
        assert_eq!(keys, 1, "{label}: {:?}", sent.result);
    }
}

/// This device stored the invented one before it compared people.
#[test]
fn nobody_who_was_invented_before_gets_the_new_key_of_a_folder() {
    let dana = build_device_chain_fixture();
    let invented = Rc::new(build_device_chain_fixture_of(0x50));
    for (label, inside, work) in ALL_WORK {
        let mut case = shared_with(&dana);
        pin_fixture_root_identity(&mut case.world.db, &invented);
        let devices = read_on_the_page(&invented, false, &mut case.world.db);
        let mut lane = case.lane();
        lane.register_synced_user_chain(&invented.root_sign_pk, &devices)
            .unwrap();
        let lying = server(&case, inside, &invented);
        let sent = case.run(lane, &lying, work);
        assert_eq!(opened(&sent.requests, &invented.ep1_secret), 0, "{label}");
        assert_stopped(&mut case, label, sent);
    }
}
