#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! What a page of policy history makes of an answer that the server refuses or does
//! not give: a deleted group, a reader who has lost access, a lost connection.

use serde_json::{Value, json};

use crate::admin::group_commit::GroupCommitChange;
use crate::admin_group_commit_fixtures::{ADMINS, BOB, MEMBERS, TEAM};
use crate::admin_policy_history_page_fixtures::{OTHER_TEAM, Server, World, create, new_device};
use crate::admin_policy_history_page_tests::{group_change, versions};
use crate::sync::SyncError;
use crate::test_support::TempTestDir;

fn is_denied(result: &Result<Value, SyncError>) -> bool {
    matches!(result, Err(SyncError::HttpStatus { status: 403, .. }))
}

/// Team is deleted, and a device has synced its last state without its history. The
/// server answers for a deleted group only up to the heads that a page names.
fn with_deleted_team(change: impl FnOnce(&mut World)) -> (World, Server) {
    let mut world = World::with_team();
    change(&mut world);
    world.commit("delete", &GroupCommitChange::Delete);
    let server = world.server();
    (world, server)
}

#[test]
fn a_deleted_group_leaves_out_only_its_own_details() {
    let (world, mut server) = with_deleted_team(|world| {
        world.commit_to(OTHER_TEAM, "create-other", &create());
    });
    let dir = TempTestDir::new("history-page-deleted");
    let mut device = new_device(&dir);
    server.sync_checkpoint(&mut device, TEAM);

    let page = server.read(&mut device, world.read(None)).unwrap();
    let own_policy = format!("/principals/group/{TEAM}/policy");
    assert!(
        server
            .asked
            .iter()
            .any(|path| path.starts_with(&own_policy))
    );
    assert_eq!(versions(&page), [6, 5, 4, 3, 2, 1]);
    let entry = |version: usize| &page["entries"][6 - version];
    // What the signed directories say of Team stays.
    for (version, kind) in [(2, "created"), (3, "updated"), (4, "updated")] {
        let team = group_change(entry(version), TEAM);
        assert_eq!(team["changeType"], kind);
        assert_eq!(team["changes"], Value::Null);
        assert_eq!(team["grantChanges"], Value::Null);
    }
    let deleted = group_change(entry(6), TEAM);
    assert_eq!(deleted["changeType"], "deleted");
    assert_eq!(deleted["changes"], json!([]));
    // The other groups on the page lose nothing.
    for (version, group_id) in [(1, ADMINS), (1, MEMBERS), (5, OTHER_TEAM)] {
        let change = group_change(entry(version), group_id);
        assert_eq!(change["changeType"], "created");
        assert_eq!(change["changes"].as_array().unwrap().len(), 1);
        assert_eq!(change["grantChanges"], json!([]));
    }
}

#[test]
fn an_older_page_shows_the_other_groups_as_well() {
    let (world, mut server) = with_deleted_team(|_| {});
    let dir = TempTestDir::new("history-page-deleted-older");
    let mut device = new_device(&dir);
    server.sync_checkpoint(&mut device, TEAM);

    let page = server.read(&mut device, world.read(Some(4))).unwrap();
    assert_eq!(versions(&page), [3, 2, 1]);
    let team = group_change(&page["entries"][0], TEAM);
    assert_eq!(team["changes"], Value::Null);
    let admins = group_change(&page["entries"][2], ADMINS);
    assert_eq!(admins["changes"].as_array().unwrap().len(), 1);
}

#[test]
fn a_reader_who_has_lost_access_is_told_so() {
    let mut world = World::with_team();
    // The page reads Admins first, or Team if the device holds Admins.
    for (before_version, holds_admins) in [(None, false), (None, true), (Some(4), true)] {
        let mut server = world.server();
        server.denied = Some("/principals/history".to_owned());
        let dir = TempTestDir::new("history-page-lost-access");
        let mut device = new_device(&dir);
        if holds_admins {
            world.copy_to(&mut device, "group", ADMINS);
        }
        let refused = server.read(&mut device, world.read(before_version));
        assert!(is_denied(&refused), "{refused:?}");
    }
}

/// Admins is never deleted, so its own policy is only refused to a reader who has
/// lost access.
#[test]
fn a_refused_policy_of_admins_is_lost_access() {
    let mut world = World::with_team();
    let read = world.read(None);
    let bob = world.org.bob.addition();
    world.commit_to(ADMINS, "promote", &bob);
    let mut server = world.server();
    let own_policy = format!("/principals/group/{ADMINS}/policy");
    server.denied = Some(own_policy.clone());
    let dir = TempTestDir::new("history-page-admins-denied");
    let mut device = new_device(&dir);
    // Sync has moved on to the newest Admins, which the page does not name.
    server.sync_checkpoint(&mut device, ADMINS);

    let refused = server.read(&mut device, read);
    assert!(server.asked.last().unwrap().starts_with(&own_policy));
    assert!(is_denied(&refused), "{refused:?}");
}

/// Bob created Team, and this device has never met Bob. If the request for Bob's key
/// fails, that says nothing about the history that Bob signed.
#[test]
fn a_signer_key_that_gets_no_answer_is_no_false_history() {
    let mut world = World::with_team_of_bob();
    let bobs_key = format!("/auth/user-identity/{BOB}");
    for before_version in [None, Some(4)] {
        let read = world.read(before_version);
        let mut answers = 0;
        let result = loop {
            let mut server = world.server();
            server.answers = answers;
            let dir = TempTestDir::new("history-page-signer");
            let result = server.read(&mut new_device(&dir), read.clone());
            if server.asked.last() == Some(&bobs_key) {
                break result;
            }
            answers += 1;
            assert!(answers < 16, "nobody asked for Bob's key");
        };
        match before_version {
            None => {
                let page = result.unwrap();
                assert_eq!(versions(&page), [3, 2, 1]);
                assert_eq!(page["entries"][0]["groupChanges"], Value::Null);
            }
            Some(_) => assert!(matches!(result, Err(err) if err.is_transport_failure())),
        }
    }
}
