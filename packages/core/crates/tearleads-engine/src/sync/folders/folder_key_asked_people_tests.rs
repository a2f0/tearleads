//! Whoever writes asks the people whom the folder names for their devices first. Erin has
//! removed one, and nothing told this device: it was offline then, or has never read the
//! directory, or got it from an earlier version of itself without key epochs, or the folder
//! belongs to an organization that it declared to nobody.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::rc::Rc;

use tearleads_client::repos::incidents::list_security_incidents;

use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::held_people_fixtures::has_seen_other_devices;
use crate::sync::realtime::AnnouncedOrganization;
use crate::sync::steps::repair::step_recipient_refresh_user_tests::{read_on_the_page, target_of};
use crate::sync::tests::sync_device_chain_tests::{
    DeviceChainFixture, device_chain_fixture_for, pin_fixture_root_identity,
};

use super::super::server_fixture::Sent;
use super::directory::{assert_asked, erin, having_met, opened_by, read_the_directory};
use super::race::ports_of;
use super::{EVERY_WRITE, NOW, Server, Shared, Write};

#[path = "folder_key_due_key_tests.rs"]
mod due_key;

const TEN_MINUTES: u64 = 10 * 60 * 1_000;

type Event<'e> = &'e dyn Fn(&mut DefaultSyncLaneExecutor);

/// The server announces the changes of this organization on this connection.
fn connected(organization_id: &str, number: u32) -> AnnouncedOrganization {
    AnnouncedOrganization {
        organization_id: organization_id.to_owned(),
        declaration_id: format!("org-interest-{number}"),
    }
}

/// `SUB` is shared with these people. Alice's lane has read their devices some time ago, from
/// before any was removed.
fn shared_with(people: &[&Rc<DeviceChainFixture>]) -> (Shared, DefaultSyncLaneExecutor) {
    let mut shared = Shared::by_nobody();
    let mut lane = shared.unaware_lane_for(&shared.case.world.alice);
    for person in people {
        shared.share_sub(&target_of(person), "read");
        lane = having_met(&mut shared, person, lane);
    }
    (shared, lane)
}

fn server_for(shared: &mut Shared) -> Server {
    let document = shared.case.document_in(&shared.sub);
    shared.server(&document)
}

/// Writes in `SUB` after each of these events.
fn write_after(
    (shared, lane): (&mut Shared, DefaultSyncLaneExecutor),
    server: &Server,
    write: Write,
    events: &[Event<'_>],
) -> (Sent, String) {
    let sent = shared.write_after(lane, server, write, events);
    let label = format!("{write:?}: {:?}", sent.steps());
    sent.assert_written(write, &label);
    if write == Write::Edit {
        assert_eq!(sent.edits(), vec![1; events.len()], "{label}");
    }
    (sent, label)
}

#[test]
fn a_removal_that_nobody_told_is_heard_before_the_first_write() {
    let erin = Rc::new(erin());
    for write in EVERY_WRITE {
        for connection in [
            None,
            Some(connected("org-1", 1)),
            Some(connected("org-2", 1)),
        ] {
            let (mut shared, lane) = shared_with(&[&erin]);
            let server = server_for(&mut shared).introducing_with_a_newer_key(&erin);
            let connect: Event<'_> = &|lane| lane.follow_announcements(connection.clone());
            let events = [connect, connect];
            let (sent, label) = write_after((&mut shared, lane), &server, write, &events);
            // Once for both writes, and the folder has its new key before the first one.
            assert_asked(&sent, &label, (1, 1));
            assert_eq!(opened_by(&erin, &sent), [0, 1], "{label}");
        }
    }
}

/// Erin removes the device while this one is offline. Its next write may start before the
/// server has confirmed the next connection.
#[test]
fn each_connection_asks_once() {
    let erin = Rc::new(erin());
    for write in EVERY_WRITE {
        for is_confirmed in [true, false] {
            let (mut shared, lane) = shared_with(&[&erin]);
            let server = server_for(&mut shared).introducing(&erin);
            let connect: Event<'_> = &|lane| lane.follow_announcements(Some(connected("org-1", 1)));
            let later: Event<'_> = &|lane| {
                server.now_ms.set(server.now_ms.get() + 100 * TEN_MINUTES);
                connect(lane);
            };
            let removed_while_offline: Event<'_> = &|lane| {
                server.devices_are_removed();
                lane.follow_announcements(is_confirmed.then(|| connected("org-1", 2)));
            };
            let events = [connect, later, removed_while_offline];
            let (sent, label) = write_after((&mut shared, lane), &server, write, &events);
            assert_asked(&sent, &format!("{is_confirmed}, {label}"), (2, 1));
        }
    }
}

/// How often Erin is asked for two writes that are this far apart.
fn questions_for_two_writes(
    erin: &Rc<DeviceChainFixture>,
    write: Write,
    connections: &[Option<AnnouncedOrganization>; 2],
    passed_ms: u64,
    ready: impl FnOnce(Server) -> Server,
) -> usize {
    questions_from(shared_with(&[erin]), write, connections, passed_ms, ready)
}

/// How often this lane asks somebody for two writes that are this far apart.
fn questions_from(
    (mut shared, lane): (Shared, DefaultSyncLaneExecutor),
    write: Write,
    connections: &[Option<AnnouncedOrganization>; 2],
    passed_ms: u64,
    ready: impl FnOnce(Server) -> Server,
) -> usize {
    let server = ready(server_for(&mut shared));
    let start = server.now_ms.get();
    let [first, second] = connections;
    let connect: Event<'_> = &|lane| lane.follow_announcements(first.clone());
    let later: Event<'_> = &|lane| {
        server.now_ms.set(start + passed_ms);
        lane.follow_announcements(second.clone());
    };
    let (sent, _) = write_after((&mut shared, lane), &server, write, &[connect, later]);
    let steps = sent.steps();
    steps.iter().filter(|it| it.contains("/auth/")).count()
}

/// Nobody would announce a removal, so an answer gets old.
#[test]
fn an_answer_counts_for_ten_minutes_where_nothing_is_announced() {
    let erin = Rc::new(erin());
    for write in EVERY_WRITE {
        for connection in [None, Some(connected("org-2", 1))] {
            for (passed_ms, questions) in [(TEN_MINUTES - 1, 1), (TEN_MINUTES, 2)] {
                let connections = [connection.clone(), connection.clone()];
                let same = |server: Server| server.introducing(&erin);
                let asked = questions_for_two_writes(&erin, write, &connections, passed_ms, same);
                let label = format!("{write:?}, {connection:?}, {passed_ms}");
                assert_eq!(asked, questions, "{label}");
            }
        }
    }
}

/// One that always fails would delay every write otherwise. A 404 is none of these: the server
/// never drops the devices of somebody, so it is refused.
#[test]
fn a_failed_question_counts_for_ten_minutes_or_until_the_next_connection() {
    let erin = Rc::new(erin());
    for write in EVERY_WRITE {
        for status in [422, 429, 503] {
            for (next, passed_ms, questions) in
                [(1, TEN_MINUTES - 1, 1), (1, TEN_MINUTES, 2), (2, 1, 2)]
            {
                let connections = [Some(connected("org-1", 1)), Some(connected("org-1", next))];
                let failing = |server: Server| server.failing_for_others(status);
                let asked =
                    questions_for_two_writes(&erin, write, &connections, passed_ms, failing);
                let label = format!("{write:?}, {status}, {next}, {passed_ms}");
                assert_eq!(asked, questions, "{label}");
            }
        }
    }
}

/// What this device knows of Erin's devices, which the server contradicts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Known {
    /// Others than the server shows.
    Others,
    /// Those from before the removal. The server has none any more.
    Earlier,
    /// Her newer key too, for which `SUB` needs one. The server has none of her devices.
    NewerKey,
}

fn contradicted(erin: &Rc<DeviceChainFixture>, known: Known) -> (Shared, DefaultSyncLaneExecutor) {
    let mut shared = Shared::by_nobody();
    shared.share_sub(&target_of(erin), "read");
    let mut lane = shared.unaware_lane_for(&shared.case.world.alice);
    let db = &mut shared.case.world.db;
    pin_fixture_root_identity(db, erin);
    if known == Known::Others {
        has_seen_other_devices(db, erin.user_id);
        return (shared, lane);
    }
    let devices = read_on_the_page(erin, known == Known::NewerKey, db);
    lane.register_synced_user_chain(&erin.root_sign_pk, &devices)
        .unwrap();
    (shared, lane)
}

/// It would be refused again, so it is asked for once on each connection, also if her
/// organization is not the one that this announces. The user is told as often. No key is tried
/// for her either, as that would ask for her devices once more.
#[test]
fn a_refused_answer_counts_for_the_connection() {
    let erin = Rc::new(erin());
    for write in EVERY_WRITE {
        for (known, code) in [
            (Known::Others, "equivocation"),
            (Known::Earlier, "rollback"),
            (Known::NewerKey, "rollback"),
        ] {
            for announced in ["org-1", "org-2"] {
                let (mut shared, lane) = contradicted(&erin, known);
                let server = server_for(&mut shared);
                let server = match known {
                    Known::Others => server.introducing(&erin),
                    Known::Earlier | Known::NewerKey => server.knowing_nobody(),
                };
                let connect: Event<'_> =
                    &|lane| lane.follow_announcements(Some(connected(announced, 1)));
                let later: Event<'_> = &|lane| {
                    server.now_ms.set(server.now_ms.get() + 100 * TEN_MINUTES);
                    connect(lane);
                };
                let again: Event<'_> =
                    &|lane| lane.follow_announcements(Some(connected(announced, 2)));
                let events = [connect, later, later, again];
                let (sent, label) = write_after((&mut shared, lane), &server, write, &events);
                let label = format!("{known:?}, {announced}, {label}");
                assert_asked(&sent, &label, (2, 0));
                let told = list_security_incidents(&mut shared.case.world.db, 10).unwrap();
                let told =
                    Vec::from_iter(told.iter().map(|it| (&it.code[..], it.occurrence_count)));
                assert_eq!(told, [(code, 2)], "{label}");
            }
        }
    }
}

/// `SUB` needs a key for Carol's newer one anyway, and for that this device has to know Erin.
/// If the server does not say who she is, the question costs one request more for the whole
/// connection, and not one for each write.
#[test]
fn a_failed_question_costs_one_request_beside_those_for_a_new_key() {
    let erin = erin();
    for write in EVERY_WRITE {
        for status in [422, 503] {
            let [for_the_key, with_the_question] = [true, false].map(|has_asked| {
                let mut shared = Shared::below();
                shared.share_sub(&target_of(&erin), "read");
                let mut lane = shared.lane_for(&shared.case.world.alice);
                lane.has_asked("org-1", has_asked.then_some(erin.user_id));
                let server = server_for(&mut shared).failing_for_others(status);
                let sent = shared.write(lane, &server, write, 3);
                let label = format!("{write:?}, {status}, {has_asked}: {:?}", sent.steps());
                sent.assert_written(write, &label);
                let steps = sent.steps();
                steps.iter().filter(|it| it.contains(erin.user_id)).count()
            });
            let label = format!("{write:?}, {status}");
            assert!(for_the_key > 0, "{label}");
            assert_eq!(with_the_question, for_the_key + 1, "{label}");
        }
    }
}

/// A write asks for two seconds. The next one asks the others. Whoever has a newer key
/// according to the directory comes first.
#[test]
fn a_write_does_not_wait_until_everybody_was_asked() {
    let frank = device_chain_fixture_for("66666666-6666-4666-8666-666666666666", 0x50);
    let people = [Rc::new(erin()), Rc::new(frank)];
    let [erin, frank] = &people;
    for write in EVERY_WRITE {
        for named in [erin, frank] {
            for (takes_ms, writes, questions) in [(1_999, 1, 2), (2_000, 1, 1), (2_000, 3, 2)] {
                let (mut shared, lane) = shared_with(&[erin, frank]);
                read_the_directory(&mut shared, &[(named.user_id, Some(2))]);
                let server = server_for(&mut shared).introducing(erin).introducing(frank);
                let server = server.taking_ms_for_people(takes_ms);
                let connect: Event<'_> =
                    &|lane| lane.follow_announcements(Some(connected("org-1", 1)));
                let events = vec![connect; writes];
                let (sent, label) = write_after((&mut shared, lane), &server, write, &events);
                let label = format!("{}, {takes_ms}, {writes}, {label}", named.user_id);
                assert_asked(&sent, &label, (questions, 0));
                let steps = sent.steps();
                let first = steps.iter().find(|it| it.contains("/auth/"));
                assert!(first.unwrap().contains(named.user_id), "{label}");
            }
        }
    }
}

/// Nobody but Alice is named there, and her own devices are read elsewhere.
#[test]
fn a_private_folder_costs_no_question() {
    for write in EVERY_WRITE {
        let (mut shared, lane) = shared_with(&[]);
        let server = server_for(&mut shared);
        let connect: Event<'_> = &|lane| lane.follow_announcements(Some(connected("org-1", 1)));
        let (sent, label) = write_after((&mut shared, lane), &server, write, &[connect]);
        assert_asked(&sent, &label, (0, 0));
    }
}

/// `SUB` is shared with these people too, and nobody has read their devices.
fn add_unread<'p>(shared: &mut Shared, people: impl IntoIterator<Item = &'p DeviceChainFixture>) {
    for person in people {
        shared.share_sub(&target_of(person), "read");
    }
}

/// If the server says that there is no such user, nobody has verified any devices.
#[test]
fn a_stranger_whom_the_server_does_not_know_is_asked_for_again_after_ten_minutes() {
    let erin = erin();
    for write in EVERY_WRITE {
        for (passed_ms, questions) in [(TEN_MINUTES - 1, 1), (TEN_MINUTES, 2)] {
            let (mut shared, lane) = shared_with(&[]);
            add_unread(&mut shared, [&erin]);
            let connections = [1, 1].map(|number| Some(connected("org-1", number)));
            let nobody = Server::knowing_nobody;
            let asked = questions_from((shared, lane), write, &connections, passed_ms, nobody);
            assert_eq!(asked, questions, "{write:?}, {passed_ms}");
        }
    }
}

/// `SUB` is shared with 20 people more. The server says nothing of them, and at once.
fn shared_with_a_crowd() -> (Shared, DefaultSyncLaneExecutor, Server) {
    let (mut shared, lane) = shared_with(&[]);
    shared.sub = shared.shared_with_a_crowd(&shared.sub, 20);
    let server = server_for(&mut shared).failing_for_others(422);
    (shared, lane, server)
}

/// A change of the page has a bounded request budget (128 in all, 50 for optional keys), and
/// has to go through however many people the folder names.
#[test]
fn a_write_asks_sixteen_people_and_the_next_one_the_others() {
    for write in EVERY_WRITE {
        for (writes, questions) in [(1, 16), (2, 20), (3, 20)] {
            let (mut shared, lane, server) = shared_with_a_crowd();
            let connect: Event<'_> = &|lane| lane.follow_announcements(Some(connected("org-1", 1)));
            let events = vec![connect; writes];
            let (sent, label) = write_after((&mut shared, lane), &server, write, &events);
            assert_asked(&sent, &format!("{writes}, {label}"), (questions, 0));
        }
    }
}

/// A move looks at the folder that the note is in, and at the one that it is put into.
#[test]
fn all_repairs_of_one_write_ask_sixteen_people() {
    let (mut shared, lane, server) = shared_with_a_crowd();
    let folder = shared.sub.clone();
    let sent = shared.case.run(lane, &server, |l| {
        (0..3).try_for_each(|_| {
            let kept = ports_of(l).folder_for_wrapping(folder.clone(), NOW)?;
            assert_eq!(kept, folder);
            Ok(())
        })
    });
    assert!(sent.result.is_ok(), "{:?}", sent.result);
    assert_asked(&sent, &format!("{:?}", sent.steps()), (16, 0));
}
