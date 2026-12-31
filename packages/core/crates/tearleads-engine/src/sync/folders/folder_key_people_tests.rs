//! Carol removed a device, so she has a new key. The folders that are shared with her by
//! name get one too if the writer can give it, and nobody has to wait for that.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};

use crate::sync::tests::sync_container_query_helpers::share_container_at;
use crate::sync::tests::sync_container_stale_projection_helpers::NOW;
use crate::sync::tests::sync_container_test_helpers::SplitMixRng;

use super::fixture::{DOCUMENT, ROOT, SUB, served_in};
use super::people_fixture::{
    DOCUMENT_READ, EVERY_WRITE, FOLDER_READ, REKEY_ROOT, REKEY_SUB, Shared, Write, strangers,
};
use super::repair_tests::{create_the_note, sync_the_note};
use super::server_fixture::Server;

#[path = "folder_key_asked_people_tests.rs"]
mod asked_people;
#[path = "folder_key_directory_tests.rs"]
mod directory;
#[path = "folder_key_people_race_tests.rs"]
mod race;
#[path = "folder_key_share_tests.rs"]
mod share;

#[test]
fn a_folder_gets_a_new_key_before_something_is_written() {
    for write in EVERY_WRITE {
        let mut shared = Shared::new();
        let document = shared.case.document_in(&shared.sub);
        let server = shared.server(&document);
        let lane = shared.lane_for(&shared.case.world.alice);
        let sent = shared.write(lane, &server, write, 1);
        let label = format!("{write:?}");
        sent.assert_written(write, &label);
        assert_eq!(sent.rekeys(), [REKEY_ROOT, REKEY_SUB], "{label}");
        assert_eq!(shared.opened_by_carol(&sent), [0, 1], "{label}");
    }
}

/// A device that has not heard of the removal writes as before.
#[test]
fn a_folder_with_current_keys_gets_no_new_one() {
    for write in EVERY_WRITE {
        let mut shared = Shared::new();
        let document = shared.case.document_in(&shared.sub);
        let server = shared.server(&document);
        let lane = shared.unaware_lane_for(&shared.case.world.alice);
        let sent = shared.write(lane, &server, write, 1);
        sent.assert_written(write, &format!("{write:?}"));
        assert!(sent.rekeys().is_empty(), "{write:?}");
    }
}

#[test]
fn a_refused_key_does_not_stop_the_write() {
    for write in EVERY_WRITE {
        for status in [403, 404, 409, 422, 429, 503] {
            let mut shared = Shared::new();
            let document = shared.case.document_in(&shared.sub);
            let refusal = json!({ "code": "refused", "error": "not now" });
            let server = shared.server(&document).refusing_rekeys(status, refusal);
            let lane = shared.lane_for(&shared.case.world.alice);
            let sent = shared.write(lane, &server, write, 1);
            let label = format!("{write:?} after {status}");
            sent.assert_written(write, &label);
            assert_eq!(sent.rekeys(), [REKEY_ROOT], "{label}");
        }
    }
}

/// The server takes the key only together with one for another folder in `ROOT`, such as one
/// that the document is in too. That one is gone, or shared with somebody whom nobody knows.
#[test]
fn a_key_that_another_folder_holds_back_does_not_stop_the_write() {
    for write in EVERY_WRITE {
        for is_gone in [true, false] {
            let mut shared = Shared::new();
            let document = shared.case.document_in(&shared.sub);
            let beside = shared.shared_with_dana("ctr-beside");
            let mut folders = vec![&shared.root, &shared.sub];
            if !is_gone {
                folders.push(&beside);
            }
            let required = json!({
                "code": "container_descendant_rekeys_required", "error": "more",
                "requiredContainerIds": ["ctr-beside"],
            });
            let server = Server::of(&folders, Some(&document))
                .knowing_nobody()
                .refusing_rekeys(409, required);
            let lane = shared.lane_for(&shared.case.world.alice);
            let sent = shared.write(lane, &server, write, 1);
            let label = format!("{write:?}, gone: {is_gone}: {:?}", sent.steps());
            sent.assert_written(write, &label);
            assert_eq!(sent.rekeys(), [REKEY_ROOT], "{label}");
            let asked = sent.bodies(FOLDER_READ);
            let asks_beside = |body: &&&Value| body["containerIds"] == json!(["ctr-beside"]);
            assert_eq!(asked.iter().filter(asks_beside).count(), 1, "{label}");
        }
    }
}

/// Each try costs requests, so a folder is tried again only if the answer says nothing
/// about its key.
#[test]
fn a_refused_key_is_not_asked_for_with_every_write() {
    let second_factor = "organization_two_factor_required";
    let answers = [
        (403, "refused", 1),
        (409, "refused", 1),
        (422, "refused", 1),
        (401, second_factor, 3),
        (402, "payment_required", 3),
        (429, "refused", 3),
        (503, "refused", 3),
    ];
    for (status, code, tries) in answers {
        let mut shared = Shared::new();
        let document = shared.case.document_in(&shared.sub);
        let refusal = json!({ "code": code, "error": "not now" });
        let server = shared.server(&document).refusing_rekeys(status, refusal);
        let lane = shared.lane_for(&shared.case.world.alice);
        let sent = shared.write(lane, &server, Write::NewNote, 3);
        sent.assert_written(Write::NewNote, &status.to_string());
        assert_eq!(sent.rekeys(), vec![REKEY_ROOT; tries], "{status}");
    }
}

/// Carol removes another device after the server refused a folder key for her second one.
#[test]
fn a_refused_key_is_asked_for_again_once_somebody_has_a_newer_one() {
    let mut shared = Shared::new();
    let document = shared.case.document_in(&shared.sub);
    let refusal = json!({ "code": "refused", "error": "no" });
    let server = shared.server(&document).refusing_rekeys(403, refusal);
    let exec = shared.lane_for(&shared.case.world.alice);
    let mut third = shared.carol.target.clone();
    third.user_key_epoch = 3;
    shared.case.write_note(None, SUB);
    let sent = shared.case.run(exec, &server, |l| {
        let _ = create_the_note(l, SUB);
        let _ = create_the_note(l, SUB);
        l.exec.register_user_target(third);
        let _ = create_the_note(l, SUB);
        let _ = create_the_note(l, SUB);
        Ok(())
    });
    assert_eq!(sent.rekeys(), [REKEY_ROOT, REKEY_ROOT]);
}

/// The document says enough to write in it, whatever the server says of its folders.
#[test]
fn a_folder_that_cannot_be_read_does_not_stop_the_write() {
    for write in [Write::Edit, Write::File] {
        for closed in [ROOT, SUB] {
            let mut shared = Shared::new();
            let document = shared.case.document_in(&shared.sub);
            let server = shared.server(&document).closing(closed);
            let lane = shared.lane_for(&shared.case.world.alice);
            let sent = shared.write(lane, &server, write, 1);
            let label = format!("{write:?} without {closed}");
            sent.assert_written(write, &label);
            assert!(sent.rekeys().is_empty(), "{label}");
            // Nothing was changed, so nothing is read twice.
            let folders = if closed == SUB { 1 } else { 2 };
            assert_eq!(sent.count(FOLDER_READ), folders, "{label}");
            assert_eq!(sent.count(DOCUMENT_READ), 1, "{label}");
        }
    }
}

/// What is in the way in `SUB` says nothing about the other folders in `ROOT`.
#[test]
fn a_folder_that_cannot_be_read_is_only_given_up_for_itself() {
    let mut shared = Shared::new();
    let document = shared.case.document_in(&shared.sub);
    let server = shared.server(&document).closing(SUB);
    let exec = shared.lane_for(&shared.case.world.alice);
    let (root, sub) = (shared.root.clone(), shared.sub.clone());
    shared.case.write_note(Some(DOCUMENT), SUB);
    let mut owed = Vec::new();
    let sent = shared.case.run(exec, &server, |l| {
        let done = sync_the_note(l);
        owed = [&sub, &root]
            .map(|folder| {
                l.exec
                    .folder_keys_owed_to_people(
                        crate::sync::steps::repair::step_repair_parse::VerifiedContainerProjectionRef::from_verified(folder),
                    )
                    .len()
            })
            .to_vec();
        done
    });
    sent.assert_written(Write::Edit, "closed");
    assert_eq!(owed, [0, 1]);
}

/// Bob may write in `SUB` and nowhere above. Hearing of the removal costs him nothing.
#[test]
fn a_writer_who_may_not_change_the_folder_does_not_ask() {
    for write in EVERY_WRITE {
        let [unaware, aware] = [false, true].map(|has_heard| {
            let mut shared = Shared::with_sub(|case, sub| {
                let (alice, bob) = (&case.world.alice, &case.world.bob);
                share_container_at(&mut SplitMixRng(0xB0), &sub, alice, bob, "write", NOW).0
            });
            let document = shared.case.document_in(&shared.sub);
            let server = shared.server(&document);
            let bob = &shared.case.world.bob;
            let lane = if has_heard {
                shared.lane_for(bob)
            } else {
                shared.unaware_lane_for(bob)
            };
            let sent = shared.write(lane, &server, write, 1);
            sent.assert_written(write, &format!("{write:?}"));
            sent
        });
        assert_eq!(aware.steps(), unaware.steps(), "{write:?}");
        assert!(aware.rekeys().is_empty(), "{write:?}");
    }
}

/// A new key of `ROOT` leaves `SUB` outdated, and nothing could be written there: nobody
/// says who Dana is, so `SUB` could not get one.
#[test]
fn a_folder_keeps_its_key_if_one_below_could_not_follow() {
    for write in EVERY_WRITE {
        let mut shared = Shared::with_dana_below();
        let document = served_in(&shared.case.document_in(&shared.sub), &shared.sub);
        let server = shared.server(&document).knowing_nobody();
        let lane = shared.lane_for(&shared.case.world.alice);
        let sent = shared.write(lane, &server, write, 1);
        sent.assert_written(write, &format!("{write:?}"));
        assert!(sent.rekeys().is_empty(), "{write:?}: {:?}", sent.steps());
        // A new note starts with a copy of `SUB` that is read again, and then comes `ROOT`.
        let folders = if write == Write::NewNote { 3 } else { 2 };
        assert_eq!(sent.count(FOLDER_READ), folders, "{:?}", sent.steps());
    }
}

/// Dana is in the way in `SUB`. `ROOT` still gets its key once something is written there.
#[test]
fn a_folder_that_one_below_holds_back_gets_its_key_with_a_write_elsewhere() {
    let mut shared = Shared::with_dana_below();
    let server = Server::of(&[&shared.root, &shared.sub], None).knowing_nobody();
    let exec = shared.lane_for(&shared.case.world.alice);
    shared.case.write_note(None, SUB);
    let sent = shared.case.run(exec, &server, |l| {
        for folder in [SUB, SUB, ROOT] {
            // The server keeps every new note, and answers with an error.
            let _ = create_the_note(l, folder);
        }
        Ok(())
    });
    assert_eq!(sent.rekeys(), [REKEY_ROOT], "{:?}", sent.steps());
    assert_eq!(sent.steps().last(), Some(&"/documents"));
}
