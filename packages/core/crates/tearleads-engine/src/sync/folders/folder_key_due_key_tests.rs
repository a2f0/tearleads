//! Somebody has a newer key than the folder names, and this device knows that. The folder gets a
//! new key before anything is written, and for that everybody has to be read who is named there.
//! A change of the page budgets 50 of its 128 requests for optional keys, so it leaves the key to
//! a later one if that takes too many. An edit may send as many as it needs.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::rc::Rc;

use serde_json::{Value, json};

use crate::blobs::PureRustBulkCrypto;
use crate::sync::document_link_set::{DocumentLinkSetOp, mutate_document_link_set};
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::tests::sync_container_stale_projection_helpers::folder_in;
use crate::sync::tests::sync_device_chain_tests::{DeviceChainFixture, pin_fixture_root_identity};
use crate::sync::trust::people_with_newer_keys::SpentOnKeys;
use crate::test_support::TestRng;

use super::super::super::fixture::{DOCUMENT, HOME, SUB};
use super::super::super::server_fixture::Sent;
use super::super::{EVERY_WRITE, FOLDER_READ, NOW, Server, Shared, Write, strangers};
use super::{Event, add_unread, connected, erin, server_for, shared_with, write_after};

/// The requests for the devices of people, those for keys, and all of them.
type Requests = [usize; 3];

fn requests_of(steps: &[&str]) -> Requests {
    let count = |part: &str| steps.iter().filter(|step| step.contains(part)).count();
    [count("/auth/"), count("/rekey"), steps.len()]
}

/// What was sent until each of the new notes was.
fn before_each_note(sent: &Sent) -> Vec<Requests> {
    let steps = sent.steps();
    let notes = steps.split_inclusive(|step| *step == "/documents");
    notes.map(requests_of).collect()
}

/// `SUB` of `shared`, shared with these people too. That takes a while for many of them, so the
/// writes of a test have it in common.
fn shared_with_all(mut shared: Shared, people: &[Rc<DeviceChainFixture>]) -> Value {
    add_unread(&mut shared, people.iter().map(Rc::as_ref));
    shared.sub
}

/// `SUB` is this `folder`, which names Carol's older key and these people. This device has met
/// them, but has not read their devices since it started. It knows that Carol has a newer key.
fn due_with(
    people: &[Rc<DeviceChainFixture>],
    folder: &Value,
) -> (Shared, DefaultSyncLaneExecutor, Server) {
    let mut shared = Shared::below();
    shared.sub = folder.clone();
    for person in people {
        pin_fixture_root_identity(&mut shared.case.world.db, person);
    }
    let mut lane = shared.lane_for(&shared.case.world.alice);
    lane.has_asked("org-1", ["carol"]);
    let server = server_for(&mut shared);
    let server = people.iter().fold(server, Server::introducing);
    (shared, lane, server)
}

/// Nobody has a newer key. Each question for somebody whom this device has never met takes two
/// requests, and those are what is limited.
#[test]
fn a_question_that_takes_two_requests_counts_twice() {
    let people = strangers(10);
    let folder = shared_with_all(shared_with(&[]).0, &people);
    for (notes, asked) in [(1, 16), (2, 20)] {
        let (mut shared, lane) = shared_with(&[]);
        shared.sub = folder.clone();
        let server = people
            .iter()
            .fold(server_for(&mut shared), Server::introducing);
        let connect: Event<'_> = &|lane| lane.follow_announcements(Some(connected("org-1", 1)));
        let events = vec![connect; notes];
        let (sent, label) = write_after((&mut shared, lane), &server, Write::NewNote, &events);
        assert_eq!(
            requests_of(&sent.steps())[..2],
            [asked, 0],
            "{notes}, {label}"
        );
    }
}

/// The 16 are for those of whom nobody knows whether they have a newer key.
#[test]
fn a_due_key_comes_first_in_a_folder_with_thirty_people() {
    let people = strangers(30);
    let folder = shared_with_all(Shared::below(), &people);
    for write in EVERY_WRITE {
        let (mut shared, lane, server) = due_with(&people, &folder);
        let (sent, label) = write_after((&mut shared, lane), &server, write, &[&|_| {}]);
        assert_eq!(requests_of(&sent.steps())[..2], [30, 1], "{label}");
        assert_eq!(shared.opened_by_carol(&sent), [0, 1], "{label}");
        if write == Write::NewNote {
            assert_eq!(before_each_note(&sent)[0][..2], [30, 1], "{label}");
        }
    }
}

/// What the first note has read stays, so the second one reads the others.
#[test]
fn a_due_key_comes_with_the_second_note_in_a_folder_with_seventy_people() {
    let people = strangers(70);
    let folder = shared_with_all(Shared::below(), &people);
    let (mut shared, lane, server) = due_with(&people, &folder);
    let sent = shared.write(lane, &server, Write::NewNote, 3);
    assert!(sent.result.is_ok(), "{:?}", sent.result);
    let notes = before_each_note(&sent);
    let of_keys = Vec::from_iter(notes.iter().map(|[people, keys, _]| [*people, *keys]));
    assert_eq!(of_keys, [[44, 0], [26, 1], [0, 0]], "{notes:?}");
    assert!(notes.iter().all(|[.., all]| *all < 64), "{notes:?}");
    assert_eq!(shared.opened_by_carol(&sent), [0, 1]);
}

/// The server takes the key only with one for another folder, and that one has many people.
#[test]
fn a_due_key_waits_for_the_people_of_another_folder_too() {
    let people = strangers(40);
    let mut shared = Shared::new();
    let alice = &shared.case.world.alice;
    shared.sub = folder_in(&mut TestRng(95), &shared.root, "ctr-beside", alice);
    let beside = shared_with_all(shared, &people);
    let (mut shared, lane, _) = due_with(&people, &Shared::new().sub);
    shared.root = Shared::new().root;
    let document = shared.case.document_in(&shared.sub);
    let required = json!({
        "code": "container_descendant_rekeys_required", "error": "more",
        "requiredContainerIds": ["ctr-beside"],
    });
    let server = Server::of(&[&shared.root, &shared.sub, &beside], Some(&document));
    let server = people.iter().fold(server, Server::introducing);
    let server = server.refusing_rekeys(409, required);
    let sent = shared.write(lane, &server, Write::NewNote, 3);
    assert!(sent.result.is_ok(), "{:?}", sent.result);
    let notes = before_each_note(&sent);
    // The second note has read them all, so it sends both keys, and the server refuses them.
    let of_keys = Vec::from_iter(notes.iter().map(|[people, keys, _]| [*people, *keys]));
    assert_eq!(of_keys, [[38, 1], [2, 2], [0, 0]], "{:?}", sent.steps());
}

/// Nobody knew of Erin's newer key before she was asked. Whoever was asked is not read again
/// for the key. Each of the others takes two requests, as this device has never met them.
#[test]
fn a_key_that_a_question_shows_to_be_due_comes_at_once_if_that_is_possible() {
    let erin = Rc::new(erin());
    let everybody = strangers(30);
    let few = [Write::NewNote, Write::Edit, Write::File].map(|write| (write, 1, [19, 1]));
    let many = [
        (Write::NewNote, 1, [43, 0]),
        (Write::NewNote, 2, [61, 1]),
        (Write::Edit, 1, [61, 1]),
    ];
    for (count, cases) in [(9, few), (30, many)] {
        let strangers = &everybody[..count];
        let folder = shared_with_all(shared_with(&[&erin]).0, strangers);
        for (write, writes, expected) in cases {
            let (mut shared, lane) = shared_with(&[&erin]);
            shared.sub = folder.clone();
            let server = server_for(&mut shared).introducing_with_a_newer_key(&erin);
            let server = strangers.iter().fold(server, Server::introducing);
            let connect: Event<'_> = &|lane| lane.follow_announcements(Some(connected("org-1", 1)));
            let events = vec![connect; writes];
            let (sent, label) = write_after((&mut shared, lane), &server, write, &events);
            let asked = &requests_of(&sent.steps())[..2];
            assert_eq!(asked, expected, "{writes}, {count}, {label}");
        }
    }
}

/// `SUB` is so many folders below `ROOT`, which names Carol.
fn due_above(depth: usize) -> (Shared, Vec<Value>) {
    let mut shared = Shared::new();
    let alice = &shared.case.world.alice;
    let mut folders = vec![shared.root.clone()];
    for number in 1..depth {
        let parent = folders.last().unwrap();
        let id = format!("ctr-between-{number}");
        folders.push(folder_in(&mut TestRng(200), parent, &id, alice));
    }
    let sub = folder_in(&mut TestRng(95), folders.last().unwrap(), SUB, alice);
    shared.sub = sub.clone();
    folders.push(sub);
    (shared, folders)
}

/// A new key outdates every folder below, and those cannot wait then.
#[test]
fn a_due_key_waits_for_an_edit_far_above_the_folder() {
    for (depth, write, keys) in [
        (13, Write::NewNote, 14),
        (15, Write::NewNote, 0),
        (15, Write::Edit, 16),
    ] {
        let (mut shared, folders) = due_above(depth);
        let document = shared.case.document_in(&shared.sub);
        let server = Server::of(&Vec::from_iter(&folders), Some(&document));
        let lane = shared.lane_for(&shared.case.world.alice);
        let sent = shared.write(lane, &server, write, 1);
        let label = format!("{depth}, {write:?}: {:?}", sent.steps());
        sent.assert_written(write, &label);
        let [_, rekeys, all] = requests_of(&sent.steps());
        assert_eq!(rekeys, keys, "{label}");
        assert!(write == Write::Edit || all < 64, "{all}: {label}");
    }
}

/// A note can be in many folders, and each one that is due costs at least the read of a fresh
/// copy.
#[test]
fn a_change_without_requests_left_reads_no_due_folder() {
    for (sent_before, reads, keys) in [(0, 3, 1), (50, 1, 0)] {
        let (mut shared, mut lane, _) = due_with(&[], &Shared::below().sub);
        let document = shared.case.document_in(&shared.sub);
        lane.has_asked("org-1", ["carol"]);
        let other = shared.case.world.other.writer_projection.clone();
        let server = Server::of(&[&shared.root, &shared.sub, &other], Some(&document));
        let sent = shared.case.run(lane, &server, |l| {
            let spent = SpentOnKeys::default();
            l.client.spent_on_keys = (0..sent_before).fold(spent, |spent, _| spent.after_request());
            let mut ports = crate::sync::MutationPorts::new(
                l.exec,
                l.db,
                l.client,
                &PureRustBulkCrypto,
                l.rng,
                l.held,
            );
            mutate_document_link_set(&mut ports, DOCUMENT, HOME, DocumentLinkSetOp::Link, NOW)
                .map(drop)
        });
        let label = format!("{sent_before}: {:?}", sent.steps());
        assert!(sent.result.is_ok(), "{label}: {:?}", sent.result);
        assert_eq!(sent.count(FOLDER_READ), reads, "{label}");
        assert_eq!(sent.rekeys().len(), keys, "{label}");
    }
}
