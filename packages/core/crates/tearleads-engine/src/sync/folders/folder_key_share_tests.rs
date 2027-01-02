//! A folder is shared again with somebody who has removed a device since. It names their new
//! key from then on, so nobody could find out later that the removed device opens its key.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::rc::Rc;

use serde_json::{Value, json};

use crate::sync::SyncError;
use crate::sync::mutations::UserEncryptionTarget;
use crate::sync::tests::fixtures::served_folder::leaf_kek;
use crate::sync::tests::sync_container_test_helpers::UserActor;
use crate::sync::tests::sync_device_chain_tests::{
    DeviceChainFixture, build_device_chain_fixture, device_chain_fixture_for,
    pin_fixture_root_identity,
};
use crate::test_support::TestRng;

use super::super::new_device_tests::share_at;
use super::super::server_fixture::{Lane, Sent};
use super::super::{FolderForShare, FolderShareProjection};
use super::race::ports_of;
use super::{FOLDER_READ, NOW, REKEY_SUB, SUB, Server, Shared, create_the_note, strangers};
use crate::sync::steps::repair::step_recipient_refresh_user_tests::{
    newest_target_of, read_on_the_page, target_of,
};

const SHARE_SUB: &str = "/containers/ctr-sub/share";

/// Shares `SUB`, which the page holds as `held`, as the engine does it for the page.
fn share(
    l: &mut Lane<'_, '_>,
    held: &Value,
    user: &UserEncryptionTarget,
    access_level: &str,
) -> Result<(), SyncError> {
    let share_view = FolderShareProjection::inspect(held, user, access_level);
    let folder = match ports_of(l).folder_for_share(SUB, &share_view, NOW)? {
        FolderForShare::Renewed(folder) => folder,
        FolderForShare::AsGiven { refusal: None } => held.clone(),
        FolderForShare::AsGiven { refusal } => panic!("{refusal:?}"),
    };
    share_at(l, SUB, folder, user, access_level)
}

fn write_a_note(l: &mut Lane<'_, '_>) -> Result<(), SyncError> {
    match create_the_note(l, SUB) {
        // The server keeps every new note, and answers with an error.
        Err(SyncError::HttpStatus(http)) if http.status == 500 => Ok(()),
        other => other,
    }
}

/// What `user` has in `SUB` by name, and the state of their devices that it names.
fn named_in_sub(server: &Server, user_id: &str) -> [Value; 2] {
    let folder = server.folder(&json!(SUB));
    let state = &folder["path"][1]["state"];
    let field = |list: &str, id: &str, name: &str| {
        let mut entries = state[list].as_array().unwrap().iter();
        let entry = entries.find(|it| it[id] == user_id);
        entry.map_or(Value::Null, |it| it[name].clone())
    };
    [
        field("directGrants", "subjectId", "accessLevel"),
        field("referencedUserDeviceHeads", "userId", "userDeviceStateHash"),
    ]
}

/// Carol gets more access, or less.
#[test]
fn the_removed_device_opens_nothing_that_is_written_after_a_share() {
    for (before, after) in [("read", "write"), ("write", "read")] {
        let mut shared = Shared::below_at(before);
        let server = Server::of(&[&shared.root, &shared.sub], None);
        let exec = shared.lane_for(&shared.case.world.alice);
        let (held, carol) = (shared.sub.clone(), shared.carol.target.clone());
        shared.case.write_note(None, SUB);
        let sent = shared.case.run(exec, &server, |l| {
            share(l, &held, &carol, after)?;
            write_a_note(l)
        });
        let label = format!("{before} to {after}: {:?}", sent.steps());
        assert!(sent.result.is_ok(), "{label}: {:?}", sent.result);
        let steps = [FOLDER_READ, REKEY_SUB, FOLDER_READ, SHARE_SUB];
        assert_eq!(sent.steps()[..4], steps, "{label}");
        assert_eq!(sent.steps().last(), Some(&"/documents"), "{label}");
        // One key with the folder's new one, and one with the share.
        assert_eq!(shared.opened_by_carol(&sent), [0, 2], "{label}");
        let note = sent.bodies("/documents")[0].to_string();
        let [older, newer] = [&held, &server.folder(&json!(SUB))].map(|folder| {
            let key = &folder["path"][1]["state"]["containerKeyEpochId"];
            note.contains(key.as_str().unwrap())
        });
        assert_eq!([older, newer], [false, true], "{label}");
        let newest = json!(carol.user_device_state_hash);
        let now = named_in_sub(&server, "carol");
        assert_eq!(now, [json!(after), newest], "{label}");
    }
}

/// Whoever shares a folder waits for its new key, and nobody can make that without knowing
/// everybody in it, however many those are.
#[test]
fn a_share_reads_all_people_for_the_new_key() {
    let mut shared = Shared::below();
    let strangers = strangers(9);
    for person in &strangers {
        shared.share_sub(&target_of(person), "read");
    }
    let server = Server::of(&[&shared.root, &shared.sub], None);
    let server = strangers.iter().fold(server, Server::introducing);
    let exec = shared.lane_for(&shared.case.world.alice);
    let (held, carol) = (shared.sub.clone(), shared.carol.target.clone());
    let sent = shared
        .case
        .run(exec, &server, |l| share(l, &held, &carol, "write"));
    assert!(sent.result.is_ok(), "{:?}: {:?}", sent.steps(), sent.result);
    assert_eq!(sent.rekeys(), [REKEY_SUB], "{:?}", sent.steps());
    assert_eq!(named_in_sub(&server, "carol")[0], "write");
}

/// Nothing is hidden if the folder names the key that is shared with, or none of the user.
/// It still names Carol's older key after it is shared with Dana, so that is found out later.
#[test]
fn a_share_that_hides_nothing_asks_for_no_key() {
    let dana = UserActor::new(&mut TestRng(61), "org-1", "dana", "dev-d").target;
    for is_new in [false, true] {
        let mut shared = Shared::below();
        let server = Server::of(&[&shared.root, &shared.sub], None);
        let world = &shared.case.world;
        let (exec, user) = if is_new {
            (shared.lane_for(&world.alice), dana.clone())
        } else {
            (
                shared.unaware_lane_for(&world.alice),
                world.carol.target.clone(),
            )
        };
        let (held, earlier) = (shared.sub.clone(), named_in_sub(&server, "carol"));
        let sent = shared
            .case
            .run(exec, &server, |l| share(l, &held, &user, "write"));
        assert!(sent.result.is_ok(), "new: {is_new}: {:?}", sent.result);
        assert_eq!(sent.steps(), [SHARE_SUB], "new: {is_new}");
        let [access_level, _] = named_in_sub(&server, &user.user_id);
        assert_eq!(access_level, "write", "new: {is_new}");
        let [_, devices] = named_in_sub(&server, "carol");
        assert_eq!(devices, earlier[1], "new: {is_new}");
    }
}

/// The server does not know Dana. That answers nothing, so whoever writes in a folder that names
/// them later asks again, also on the same connection.
#[test]
fn a_question_for_somebody_unknown_was_not_answered() {
    let mut shared = Shared::below();
    let server = Server::of(&[&shared.root, &shared.sub], None).knowing_nobody();
    let mut exec = shared.unaware_lane_for(&shared.case.world.alice);
    exec.has_asked("org-1", []);
    let sent = shared.case.run(exec, &server, |l| {
        let mut ports = ports_of(l);
        assert!(ports.newest_key_of_in(Some("org-1"), "dana", NOW).is_err());
        let asked = &ports.exec.asked_people;
        assert!(asked.is_due("dana", "org-1", None, u64::MAX));
        Ok(())
    });
    assert!(sent.result.is_ok(), "{:?}", sent.result);
    assert_eq!(sent.steps(), ["/auth/user-identity/dana"]);
}

/// Somebody who has the folder's key gets another level. The server refuses a second wrap of
/// it for the same key of theirs.
#[test]
fn another_level_alone_keeps_the_key_that_was_wrapped_before() {
    for (before, after) in [("read", "write"), ("admin", "read")] {
        let mut shared = Shared::below_at(before);
        let server = Server::of(&[&shared.root, &shared.sub], None);
        let exec = shared.unaware_lane_for(&shared.case.world.alice);
        let (held, carol) = (shared.sub.clone(), shared.case.world.carol.target.clone());
        let sent = shared
            .case
            .run(exec, &server, |l| share(l, &held, &carol, after));
        let label = format!("{before} to {after}: {:?}", sent.result);
        assert!(sent.result.is_ok(), "{label}");
        assert_eq!(sent.steps(), [SHARE_SUB], "{label}");
        let wraps = |folder: &Value| leaf_kek(folder)["wraps"].clone();
        assert_eq!(wraps(&server.folder(&json!(SUB))), wraps(&held), "{label}");
        assert_eq!(named_in_sub(&server, "carol")[0], after, "{label}");
    }
}

/// More access waits for the new key. Less access does not.
#[test]
fn a_refused_key_stops_only_a_share_that_gives_more() {
    for status in [403, 404, 409, 422, 429, 503] {
        for (before, after) in [("read", "write"), ("write", "admin"), ("read", "read")] {
            let sent = share_without_a_key(status, before, after).0;
            let label = format!("{before} to {after} after {status}: {:?}", sent.steps());
            let why = sent.result.as_ref().unwrap_err();
            let may_later = matches!(why, SyncError::FolderKeyNotRenewed { container_id, .. }
                if container_id == SUB);
            assert_eq!(
                may_later,
                matches!(status, 409 | 429 | 503),
                "{label}: {why}"
            );
            if matches!(status, 422 | 429 | 503) {
                assert!(why.to_string().contains("not now"), "{label}: {why}");
            }
            assert_eq!(sent.count(SHARE_SUB), 0, "{label}");
            assert_eq!(sent.rekeys(), [REKEY_SUB], "{label}");
        }
        for (before, after) in [("write", "read"), ("admin", "write")] {
            let (sent, server, carol) = share_without_a_key(status, before, after);
            let label = format!("{before} to {after} after {status}: {:?}", sent.steps());
            assert!(sent.result.is_ok(), "{label}: {:?}", sent.result);
            assert_eq!(sent.rekeys(), [REKEY_SUB], "{label}");
            assert_eq!(sent.count(SHARE_SUB), 1, "{label}");
            assert_eq!(named_in_sub(&server, "carol")[0], after, "{label}");
            // One key, and it is not the one that the removed device has.
            let keys = keys_in_sub(&server, "carol");
            assert_eq!(keys, [json!(carol.key_fingerprint)], "{label}");
        }
    }
}

/// The keys of `user_id` that `SUB` is wrapped for.
fn keys_in_sub(server: &Server, user_id: &str) -> Vec<Value> {
    let folder = server.folder(&json!(SUB));
    let wraps = leaf_kek(&folder)["wraps"].as_array().unwrap().iter();
    let theirs = wraps.filter(|wrap| wrap["recipientId"] == user_id);
    theirs
        .map(|wrap| wrap["recipientKeyFingerprint"].clone())
        .collect()
}

/// Shares `SUB` with Carol on a server that gives it no key. Returns what it has then, and
/// who she is now.
fn share_without_a_key(
    status: u16,
    before: &str,
    after: &str,
) -> (Sent, Server, UserEncryptionTarget) {
    let mut shared = Shared::below_at(before);
    let refusal = json!({ "code": "refused", "error": "not now" });
    let server = Server::of(&[&shared.root, &shared.sub], None).refusing_rekeys(status, refusal);
    let exec = shared.lane_for(&shared.case.world.alice);
    let (held, carol) = (shared.sub.clone(), shared.carol.target.clone());
    let sent = shared
        .case
        .run(exec, &server, |l| share(l, &held, &carol, after));
    (sent, server, carol)
}

/// `SUB` got no key when something was written, and is not asked for one with every write.
#[test]
fn a_share_asks_again_for_a_key_that_was_given_up() {
    for only_in in [None, Some(SUB)] {
        let mut shared = Shared::below();
        let server = Server::of(&[&shared.root, &shared.sub], None);
        let mut exec = shared.lane_for(&shared.case.world.alice);
        let sub_ref =
            crate::sync::steps::repair::step_repair_parse::VerifiedContainerProjectionRef::from_verified(&shared.sub);
        let owed = exec.folder_keys_owed_to_people(sub_ref);
        assert_eq!(owed.len(), 1);
        for folder in owed {
            exec.kept_folder_keys.keep(only_in, folder);
        }
        assert_eq!(exec.folder_keys_owed_to_people(sub_ref), []);
        let (held, carol) = (shared.sub.clone(), shared.carol.target.clone());
        let sent = shared
            .case
            .run(exec, &server, |l| share(l, &held, &carol, "write"));
        assert!(sent.result.is_ok(), "{only_in:?}: {:?}", sent.result);
        assert_eq!(sent.rekeys(), [REKEY_SUB], "{only_in:?}");
    }
}

/// A share that nobody made a key for first, wherever it comes from.
#[test]
fn no_share_hides_an_older_key_by_itself() {
    for (before, after, is_refused) in [("read", "write", true), ("write", "read", false)] {
        let mut shared = Shared::below_at(before);
        let server = Server::of(&[&shared.root, &shared.sub], None);
        let exec = shared.lane_for(&shared.case.world.alice);
        let (held, carol) = (shared.sub.clone(), shared.carol.target.clone());
        let sent = shared
            .case
            .run(exec, &server, |l| share_at(l, SUB, held, &carol, after));
        let refused = matches!(&sent.result, Err(SyncError::ContainerKekRepairRequired { container_id })
            if container_id == SUB);
        let label = format!("{before} to {after}: {:?}", sent.result);
        assert_eq!(refused, is_refused, "{label}");
        assert_eq!(sent.count(SHARE_SUB), usize::from(!is_refused), "{label}");
    }
}

/// People with a real history of devices. Both have removed one.
fn two_people() -> [Rc<DeviceChainFixture>; 2] {
    let erin = device_chain_fixture_for("33333333-3333-4333-8333-333333333333", 0x30);
    [erin, build_device_chain_fixture()].map(Rc::new)
}

/// The page has read who Erin is now. The lane knows her older key, or has never met her.
#[test]
fn a_lane_that_has_not_heard_of_the_new_key_reads_it_first() {
    let [erin, _] = two_people();
    for has_met in [false, true] {
        let mut shared = Shared::by_nobody();
        shared.share_sub(&target_of(&erin), "read");
        let mut exec = shared.unaware_lane_for(&shared.case.world.alice);
        let db = &mut shared.case.world.db;
        pin_fixture_root_identity(db, &erin);
        if has_met {
            let earlier = read_on_the_page(&erin, false, db);
            exec.register_synced_user_chain(&erin.root_sign_pk, &earlier)
                .unwrap();
        }
        let _ = read_on_the_page(&erin, true, db);

        let server =
            Server::of(&[&shared.root, &shared.sub], None).introducing_with_a_newer_key(&erin);
        let (held, newest) = (shared.sub.clone(), newest_target_of(&erin));
        let sent = shared
            .case
            .run(exec, &server, |l| share(l, &held, &newest, "write"));
        let label = format!("met: {has_met}: {:?}", sent.steps());
        assert!(sent.result.is_ok(), "{label}: {:?}", sent.result);
        assert!(sent.steps()[0].contains("/auth/device-states/"), "{label}");
        let steps = [FOLDER_READ, REKEY_SUB, FOLDER_READ, SHARE_SUB];
        assert_eq!(sent.steps()[1..], steps, "{label}");
        let now = named_in_sub(&server, erin.user_id);
        assert_eq!(now, [json!("write"), json!(erin.hash2)], "{label}");
    }
}

/// This device refused what the server said of Erin before. The user asks for this share, so it
/// asks for her devices again, and `SUB` gets its key.
#[test]
fn a_share_asks_again_for_somebody_who_was_refused() {
    let [erin, _] = two_people();
    let mut shared = Shared::by_nobody();
    shared.share_sub(&target_of(&erin), "read");
    let mut exec = shared.unaware_lane_for(&shared.case.world.alice);
    let db = &mut shared.case.world.db;
    pin_fixture_root_identity(db, &erin);
    let known = read_on_the_page(&erin, true, db);
    exec.register_synced_user_chain(&erin.root_sign_pk, &known)
        .unwrap();
    exec.has_refused("org-1", erin.user_id);

    let server = Server::of(&[&shared.root, &shared.sub], None);
    let server = server.introducing_with_a_newer_key(&erin);
    let (folder, newest) = (shared.sub.clone(), newest_target_of(&erin));
    let sent = shared
        .case
        .run(exec, &server, |l| share(l, &folder, &newest, "admin"));
    assert!(sent.result.is_ok(), "{:?}: {:?}", sent.steps(), sent.result);
    assert_eq!(sent.rekeys(), [REKEY_SUB], "{:?}", sent.steps());
    let now = named_in_sub(&server, erin.user_id);
    assert_eq!(now, [json!("admin"), json!(erin.hash2)]);
}

/// The folder was changed after this device read it, or Dana, who is in it as well, has a
/// newer key that this device has not heard of. The server takes no key then.
#[test]
fn a_conflict_is_read_again_before_the_share_is_refused() {
    let [erin, dana] = two_people();
    for has_changed in [true, false] {
        let mut shared = Shared::by_nobody();
        shared.share_sub(&target_of(&dana), "read");
        shared.share_sub(&target_of(&erin), "read");
        let earlier = shared.sub.clone();
        if has_changed {
            shared.share_sub(&target_of(&erin), "write");
        }
        let mut exec = shared.unaware_lane_for(&shared.case.world.alice);
        let db = &mut shared.case.world.db;
        for person in [&erin, &dana] {
            pin_fixture_root_identity(db, person);
            let known = read_on_the_page(person, false, db);
            exec.register_synced_user_chain(&person.root_sign_pk, &known)
                .unwrap();
            exec.has_asked("org-1", [person.user_id]);
        }
        let _ = read_on_the_page(&erin, true, db);

        let server = Server::of(&[&shared.root, &shared.sub], None);
        let server = server.introducing_with_a_newer_key(&erin);
        let server = if has_changed {
            server.show_first(&[&earlier]);
            server.introducing(&dana)
        } else {
            server.introducing_with_a_newer_key(&dana)
        };
        let newest = newest_target_of(&erin);
        let sent = shared
            .case
            .run(exec, &server, |l| share(l, &earlier, &newest, "admin"));
        let label = format!("changed: {has_changed}: {:?}", sent.steps());
        assert!(sent.result.is_ok(), "{label}: {:?}", sent.result);
        assert_eq!(sent.rekeys(), [REKEY_SUB; 2], "{label}");
        assert_eq!(sent.count(SHARE_SUB), 1, "{label}");
        let now = named_in_sub(&server, erin.user_id);
        assert_eq!(now, [json!("admin"), json!(erin.hash2)], "{label}");
        let danas = if has_changed {
            &dana.hash1
        } else {
            &dana.hash2
        };
        let now = named_in_sub(&server, dana.user_id);
        assert_eq!(now, [json!("read"), json!(danas)], "{label}");
    }
}
