#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! One page of policy history for display: what it shows, what it leaves out,
//! and what it refuses.

use serde_json::{Value, json};
use tearleads_client::repos::principal_policy::{
    get_current_principal_policy_bundle, save_current_principal_policy_bundle,
};

use crate::admin::group_commit::GroupCommitChange;
use crate::admin::policy_history::PolicyHistorySource;
use crate::admin_group_commit_fixtures::{
    ADMINS, ALICE, BOB, CAROL, CONTAINER, MEMBERS, ORG, SIGNED_AT, TEAM, User,
};
use crate::admin_policy_history_page_fixtures::{World, create, grant, new_device, query};
use crate::sync::SyncError;
use crate::sync::verified_read::is_rollback_refusal;
use crate::test_support::TempTestDir;

fn versions(page: &Value) -> Vec<u64> {
    let entries = page["entries"].as_array().unwrap();
    entries
        .iter()
        .map(|entry| entry["version"].as_u64().unwrap())
        .collect()
}

fn group_change<'a>(entry: &'a Value, group_id: &str) -> &'a Value {
    let changes = entry["groupChanges"].as_array().unwrap();
    changes
        .iter()
        .find(|change| change["groupId"] == group_id)
        .unwrap()
}

fn added(user_id: &str, role: &str) -> Value {
    json!({
        "changeType": "added",
        "userId": user_id,
        "previousRole": null,
        "nextRole": role,
    })
}

#[test]
fn a_new_organization_shows_who_founded_it() {
    let mut world = World::new();
    let mut server = world.server();
    let read = world.read(None);
    let page = server.read(&mut world.org.storage, read).unwrap();

    assert_eq!(versions(&page), [1]);
    assert_eq!(page["nextBeforeVersion"], Value::Null);
    let founding = &page["entries"][0];
    assert_eq!(founding["signerUserId"], ALICE);
    assert_eq!(
        founding["signerUserKeyFingerprint"],
        world.org.alice.signer_key().signing_key_fingerprint
    );
    assert_eq!(founding["signedAt"], SIGNED_AT);
    assert_eq!(founding["createdAt"], SIGNED_AT);
    assert_eq!(founding["memberCount"], 1);
    assert_eq!(founding["changes"], json!([added(ALICE, "admin")]));
    for group_id in [ADMINS, MEMBERS] {
        let change = group_change(founding, group_id);
        assert_eq!(change["changeType"], "created");
        assert_eq!(change["previousVersion"], Value::Null);
        assert_eq!(change["version"], 1);
        assert_eq!(change["changes"], json!([added(ALICE, "admin")]));
    }
    // The founder's device holds every state, so only directories are fetched.
    assert_eq!(server.asked.len(), 1);
    assert!(server.asked[0].starts_with("/organizations/"));
}

#[test]
fn each_version_shows_what_it_changed_in_its_groups() {
    let mut world = World::with_team();
    let mut server = world.server();
    let read = world.read(None);
    let page = server.read(&mut world.org.storage, read).unwrap();

    assert_eq!(versions(&page), [4, 3, 2, 1]);
    let granted = group_change(&page["entries"][0], TEAM);
    assert_eq!(granted["changes"], json!([]));
    assert_eq!(
        granted["grantChanges"],
        json!([{ "containerId": CONTAINER, "previousAccess": null, "nextAccess": "read" }])
    );
    let joined = &page["entries"][1];
    assert_eq!(joined["changes"], json!([]));
    for group_id in [TEAM, MEMBERS] {
        let change = group_change(joined, group_id);
        assert_eq!(change["changeType"], "updated");
        assert_eq!(change["previousVersion"], 1);
        assert_eq!(change["version"], 2);
        assert_eq!(change["changes"], json!([added(BOB, "member")]));
    }
    assert_eq!(joined["groupChanges"].as_array().unwrap().len(), 2);
    let created = group_change(&page["entries"][2], TEAM);
    assert_eq!(created["changeType"], "created");
}

#[test]
fn a_deleted_group_is_shown_at_the_version_it_had() {
    let mut world = World::with_team();
    world.commit("delete", &GroupCommitChange::Delete);
    let mut server = world.server();
    let read = world.read(None);
    let page = server.read(&mut world.org.storage, read).unwrap();

    let deleted = group_change(&page["entries"][0], TEAM);
    assert_eq!(deleted["changeType"], "deleted");
    assert_eq!(deleted["previousVersion"], 3);
    assert_eq!(deleted["version"], 3);
    assert_eq!(deleted["changes"], json!([]));
    assert_eq!(deleted["grantChanges"], json!([]));
}

#[test]
fn a_new_device_verifies_every_group_and_then_holds_them() {
    let mut world = World::with_team();
    let mut server = world.server();
    let dir = TempTestDir::new("history-page-new");
    let mut device = new_device(&dir);
    let page = server.read(&mut device, world.read(None)).unwrap();
    let read = world.read(None);
    let founder = world.server().read(&mut world.org.storage, read).unwrap();
    assert_eq!(page, founder);

    // Every other group's states cite Admins, so its history comes first.
    let grants: Vec<&str> = server
        .asked
        .iter()
        .filter(|path| path.starts_with("/principals/history"))
        .map(|path| query(path, "grant"))
        .collect();
    assert_eq!(grants.len(), 3);
    assert_eq!(grants[0], server.newest_hash(ADMINS));

    server.asked.clear();
    assert_eq!(server.read(&mut device, world.read(None)).unwrap(), page);
    let again = |path: &String| path.starts_with("/principals/history");
    assert!(!server.asked.iter().any(again));
}

#[test]
fn the_newest_page_leaves_out_what_gets_no_answer() {
    let mut world = World::with_team();
    let mut server = world.server();
    let dir = TempTestDir::new("history-page-offline");
    let mut device = new_device(&dir);

    server.answers = 0;
    let page = server.read(&mut device, world.read(None)).unwrap();
    assert_eq!(page["entries"], Value::Null);
    assert_eq!(page["principalId"], ORG);

    // The directories, then the second of three groups.
    for answers in [1, 3] {
        server.asked.clear();
        server.answers = answers;
        let page = server.read(&mut device, world.read(None)).unwrap();
        assert_eq!(versions(&page), [4, 3, 2, 1]);
        for entry in page["entries"].as_array().unwrap() {
            assert_eq!(entry["groupChanges"], Value::Null);
        }
    }

    // An older page can be asked for again, so it fails instead.
    server.asked.clear();
    server.answers = 0;
    let refused = server.read(&mut device, world.read(Some(3)));
    assert!(matches!(refused, Err(err) if err.is_transport_failure()));
}

#[test]
fn a_directory_must_be_the_one_its_version_signed() {
    let mut world = World::with_team();
    let mut server = world.server();
    let forged = server.directories[0].clone();
    let mut refusal = |alter: &dyn Fn(&mut Value)| {
        let read = world.read(None);
        server
            .read_with(&mut world.org.storage, read, alter)
            .unwrap_err()
            .to_string()
    };
    let payloads = "/evidence/organizationPayloads";
    let swapped = refusal(&|page| {
        page.pointer_mut(payloads).unwrap()[1]["payload"]["ciphertext"] = json!(forged);
    });
    assert!(swapped.contains("ciphertext"), "{swapped}");
    let reordered = refusal(&|page| {
        let payloads = page.pointer_mut(payloads).unwrap().as_array_mut();
        payloads.unwrap().swap(0, 1);
    });
    assert!(reordered.contains("names another version"), "{reordered}");
    let dropped = refusal(&|page| {
        let payloads = page.pointer_mut(payloads).unwrap().as_array_mut();
        let _ = payloads.unwrap().remove(0);
    });
    assert!(dropped.contains("missing a directory"), "{dropped}");
}

#[test]
fn a_group_history_that_fails_verification_is_refused() {
    let mut world = World::with_team();
    let mut server = world.server();
    let entries = server.histories.get_mut(TEAM).unwrap();
    entries[1]["projection"] = entries[0]["projection"].clone();
    let dir = TempTestDir::new("history-page-forged");
    let refused = server.read(&mut new_device(&dir), world.read(None));
    assert!(matches!(refused, Err(SyncError::Keying(_))), "{refused:?}");
}

#[test]
fn a_group_page_reads_the_admins_that_the_organization_names() {
    let mut world = World::with_team();
    let mut server = world.server();
    let dir = TempTestDir::new("history-page-group");
    let mut device = new_device(&dir);
    let read = world.group_read(&server, TEAM);

    // Without the organization there is nothing to check the group against.
    server.answers = 0;
    let page = server.read(&mut device, read.clone()).unwrap();
    assert_eq!(page["entries"], Value::Null);

    server.asked.clear();
    server.answers = usize::MAX;
    let page = server.read(&mut device, read).unwrap();
    assert_eq!(versions(&page), [3, 2, 1]);
    assert_eq!(page["principalType"], "group");
    assert_eq!(page["entries"][1]["changes"], json!([added(BOB, "member")]));
    assert!(page["entries"][0].get("groupChanges").is_none());
    for (path, id) in server.asked.iter().zip([ORG, ADMINS, TEAM]) {
        assert!(path.contains(id), "{path}");
    }
    assert_eq!(server.asked.len(), 3);
}

/// Another device changes Team while a page that lists its older state is open.
/// This device learns of the group and of the organization at different times.
#[test]
fn a_group_and_the_organization_may_be_known_to_different_states() {
    for ahead in [
        "group",
        "stored group",
        "organization",
        "stored organization",
    ] {
        let mut world = World::with_team();
        let mut server = world.server();
        let listed = world.group_read(&server, TEAM);
        let dir = TempTestDir::new("history-page-apart");
        let mut device = new_device(&dir);
        let page = server.read(&mut device, listed.clone()).unwrap();
        assert_eq!(versions(&page), [3, 2, 1]);

        // The new states cite the state of Admins in which Bob is one.
        world.move_on(true);
        for (step, level) in [("2nd", "read"), ("3rd", "write"), ("4th", "read")] {
            world.commit(step, &grant(level));
        }
        let mut server = world.server();
        if ahead.ends_with("group") {
            server.sync_checkpoint(&mut device, ADMINS);
            server.sync_checkpoint(&mut device, TEAM);
        } else {
            server.sync_checkpoint(&mut device, ORG);
        }
        match ahead {
            "stored group" => world.copy_to(&mut device, "group", TEAM),
            "stored organization" => world.copy_to(&mut device, "organization", ORG),
            _ => {}
        }
        for read in [listed, world.group_read(&server, TEAM)] {
            let page = server.read(&mut device, read).unwrap();
            assert_eq!(versions(&page), [7, 6, 5, 4, 3, 2, 1], "{ahead}");
        }
    }
}

#[test]
fn a_group_page_behind_the_local_checkpoints_is_no_rollback() {
    // Sync moves the checkpoint of Admins together with that of a group whose
    // newest state cites them.
    for (promoted, synced, expected) in [
        (false, &[TEAM][..], vec![4, 3, 2, 1]),
        (true, &[ADMINS][..], vec![4, 3, 2, 1]),
        (true, &[ADMINS, TEAM][..], vec![4, 3, 2, 1]),
    ] {
        let mut world = World::with_team();
        let read = {
            let server = world.server();
            world.group_read(&server, TEAM)
        };
        world.move_on(promoted);
        let mut server = world.server();
        let dir = TempTestDir::new("history-page-behind");
        let mut device = new_device(&dir);
        for group_id in synced {
            server.sync_checkpoint(&mut device, group_id);
        }
        let page = server.read(&mut device, read).unwrap();
        assert_eq!(versions(&page), expected, "{promoted} {synced:?}");
    }
}

#[test]
fn admins_held_from_before_the_checkpoint_are_read_again() {
    let mut world = World::with_team();
    let admins = get_current_principal_policy_bundle(&mut world.org.storage, "group", ADMINS);
    let admins = admins.unwrap().unwrap();
    let group = {
        let server = world.server();
        world.group_read(&server, TEAM)
    };
    let organization = world.read(None);
    world.move_on(true);
    let mut server = world.server();
    for (read, expected) in [(group, vec![4, 3, 2, 1]), (organization, vec![4, 3, 2, 1])] {
        let dir = TempTestDir::new("history-page-held-admins");
        let mut device = new_device(&dir);
        let _ =
            save_current_principal_policy_bundle(&mut device, &admins, 1, None, None, &[]).unwrap();
        server.sync_checkpoint(&mut device, ADMINS);
        server.sync_checkpoint(&mut device, TEAM);
        let page = server.read(&mut device, read).unwrap();
        assert_eq!(versions(&page), expected);
        let details = |entry: &Value| entry.get("groupChanges") != Some(&Value::Null);
        assert!(page["entries"].as_array().unwrap().iter().all(details));
    }
}

/// The server hides the newest policies from a device that knows Team's newest
/// state, which cites a state of Admins that the device has not read. Nothing is
/// wrong with Team, whichever admin created it.
#[test]
fn a_withheld_policy_is_the_servers_fault() {
    for (mut world, joins) in [
        (World::with_team(), User::new(BOB, 1)),
        (World::with_team_of_bob(), User::new(CAROL, 1)),
    ] {
        let mut withholding = world.server();
        let mut read = world.group_read(&withholding, TEAM);
        read.history.signers.push(world.org.bob.signer_key());
        let dir = TempTestDir::new("history-page-withheld");
        let mut device = new_device(&dir);
        world.copy_to(&mut device, "group", ADMINS);
        world.commit_to(ADMINS, "joins", &joins.addition());
        world.commit("regrant", &grant("write"));
        world.copy_to(&mut device, "group", TEAM);

        let refused = withholding.read(&mut device, read).unwrap_err();
        assert!(is_rollback_refusal(&refused), "{refused:?}");
    }
}

#[test]
fn a_head_that_the_organization_does_not_know_is_refused() {
    let mut world = World::with_team();
    let mut server = world.server();
    // Another history of Team, which parted from this one after it was created.
    let mut fork = World::new();
    fork.commit("create", &create());
    fork.commit("fork", &grant("write"));
    let forked = fork.server().histories[TEAM].clone();
    assert_eq!(forked[0], server.histories[TEAM][0]);
    let mut read = world.group_read(&server, TEAM);
    let forked_head = forked[1]["state"]["stateHash"].as_str().unwrap();
    read.history.source = PolicyHistorySource::Principal {
        pinned_state_hash: Some(forked_head.to_owned()),
        stage_id: None,
    };
    let _ = server.histories.insert("fork".to_owned(), forked.clone());

    let dir = TempTestDir::new("history-page-fork");
    let mut device = new_device(&dir);
    server.sync_checkpoint(&mut device, TEAM);
    let refused = server.read(&mut device, read).unwrap_err();
    assert!(
        refused
            .to_string()
            .contains("conflicts with the organization's policy"),
        "{refused}"
    );
}

#[test]
fn a_deleted_group_past_its_cited_head_leaves_out_group_details() {
    let mut world = World::with_team();
    world.commit("delete", &GroupCommitChange::Delete);
    let mut server = world.server();
    let dir = TempTestDir::new("history-page-deleted");
    let mut device = new_device(&dir);
    server.sync_checkpoint(&mut device, TEAM);

    // This page names Team from before that checkpoint, and the server answers
    // for a deleted group only up to the heads that a page names.
    let page = server.read(&mut device, world.read(Some(4))).unwrap();
    assert!(server.asked.last().unwrap().contains(TEAM));
    assert_eq!(versions(&page), [3, 2, 1]);
    for entry in page["entries"].as_array().unwrap() {
        assert_eq!(entry["groupChanges"], Value::Null);
    }
}

#[test]
fn a_group_held_whole_is_shown_without_asking_the_server() {
    let mut world = World::with_team();
    let mut server = world.server();
    let read = world.group_read(&server, TEAM);
    let dir = TempTestDir::new("history-page-offline");
    let mut device = new_device(&dir);
    world.copy_to(&mut device, "organization", ORG);
    world.copy_to(&mut device, "group", TEAM);
    let page = server.read(&mut device, read).unwrap();
    assert_eq!(versions(&page), [3, 2, 1]);
    assert!(server.asked.is_empty(), "{:?}", server.asked);
}

#[test]
fn older_versions_page_back_to_the_first() {
    let mut world = World::with_team();
    for version in 5..=35 {
        let level = if version % 2 == 0 { "read" } else { "write" };
        world.commit(&format!("grant-{version}"), &grant(level));
    }
    let mut server = world.server();
    let dir = TempTestDir::new("history-page-older");
    let mut device = new_device(&dir);
    // Sync has moved on to Team's newest head without its history.
    server.sync_checkpoint(&mut device, TEAM);

    // The oldest page names heads of Team from before that checkpoint.
    let oldest = server.read(&mut device, world.read(Some(4))).unwrap();
    assert_eq!(versions(&oldest), [3, 2, 1]);
    assert_eq!(oldest["nextBeforeVersion"], Value::Null);
    let joined = group_change(&oldest["entries"][0], TEAM);
    assert_eq!(joined["changes"], json!([added(BOB, "member")]));

    let newest = server.read(&mut device, world.read(None)).unwrap();
    assert_eq!(versions(&newest), (4..=35).rev().collect::<Vec<_>>());
    assert_eq!(newest["nextBeforeVersion"], 4);
    // The oldest row is compared with the version before it.
    let granted = group_change(&newest["entries"][31], TEAM);
    assert_eq!(granted["changeType"], "updated");
    assert_eq!(
        granted["grantChanges"],
        json!([{ "containerId": CONTAINER, "previousAccess": null, "nextAccess": "read" }])
    );
}

#[test]
fn a_cursor_outside_the_history_is_refused() {
    let mut world = World::new();
    let mut server = world.server();
    for before_version in [0, 1, 3] {
        let read = world.read(Some(before_version));
        let refused = server.read(&mut world.org.storage, read).unwrap_err();
        assert!(refused.to_string().contains("outside the history"));
    }
}
