#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Which Admins a page of policy history checks a group against, while sync moves on
//! and when the server or the device has others than the organization signed.

use serde_json::{Value, json};
use tearleads_client::repos::checkpoints::{
    advance_principal_policy_checkpoint, get_principal_policy_checkpoint,
};
use tearleads_client::repos::principal_policy::{
    get_current_principal_policy_bundle, save_current_principal_policy_bundle,
};
use tearleads_sqlite::NativeSqliteConnection;

use crate::admin::group_commit::GroupCommitChange;
use crate::admin::policy_mutations::compute_authored_policy_head;
use crate::admin_group_commit_fixtures::{ADMINS, BOB, ORG, SIGNED_AT, TEAM};
use crate::admin_policy_history_page_fixtures::{World, grant, head_of, new_device, query};
use crate::test_support::TempTestDir;

/// Sync stores newer states of Admins and of Team while the page waits for an answer.
/// Team's newest state cites the one of Admins that the page has not read.
#[test]
fn a_group_that_sync_moves_on_during_the_read_is_nobodys_fault() {
    let mut wrong = Vec::new();
    let cases = [ORG, ADMINS, TEAM].into_iter().flat_map(|awaited| {
        let cases = [(true, true), (true, false), (false, true), (false, false)];
        cases.map(|(about_team, stores)| (awaited, about_team, stores))
    });
    for (awaited, about_team, stores) in cases {
        let mut world = World::with_team();
        let mut server = world.server();
        let read = if about_team {
            world.group_read(&server, TEAM)
        } else {
            world.read(None)
        };
        world.move_on(true);
        let newer = world.server();
        let dir = TempTestDir::new("history-page-meanwhile");
        let mut device = new_device(&dir);
        let now = world.server();
        let page = server.read_while(&mut device, read, awaited, newer, |device| {
            for (kind, id) in [("group", ADMINS), ("group", TEAM), ("organization", ORG)] {
                if stores {
                    world.copy_to(device, kind, id);
                } else {
                    now.sync_checkpoint(device, id);
                }
            }
        });
        // A read that starts over shows the state that sync has moved on to. One that
        // sync has not got in the way of shows the version that it was asked for.
        let newest = page.map(|page| page["entries"][0]["version"].clone());
        let expected = match (about_team, awaited) {
            (true, _) | (false, ADMINS) => 4,
            (false, _) => 6,
        };
        if newest.as_ref().ok() != Some(&json!(expected)) {
            wrong.push(format!(
                "{awaited}, about team {about_team}, stores {stores}: {newest:?}"
            ));
        }
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
}

fn remove_bob() -> GroupCommitChange {
    GroupCommitChange::RemoveUser {
        user_id: BOB.to_owned(),
    }
}

/// The organization has changed so often that its newest page shows no change of
/// Admins, which has three states. The other one has another history of Admins, with
/// two states or with three.
fn a_long_history_and_another_one_of_admins(is_as_long: bool) -> (World, World) {
    let (mut world, mut other) = (World::with_team(), World::with_team());
    world.move_on(true);
    world.commit_to(ADMINS, "demote", &remove_bob());
    for step in 0..34 {
        let level = if step % 2 == 0 { "read" } else { "write" };
        world.commit(&format!("long {step}"), &grant(level));
    }
    let bob = other.org.bob.addition();
    other.commit_to(ADMINS, "another", &bob);
    if is_as_long {
        other.commit_to(ADMINS, "another again", &remove_bob());
    }
    (world, other)
}

/// Reads the newest page of `world` from a server that lists the Admins of `other`
/// beside the signed directories. Returns the refusal and the groups asked for.
fn refusal_of_listed_admins(
    device: &mut NativeSqliteConnection,
    world: &mut World,
    other: &mut World,
) -> (String, Vec<String>) {
    let mut server = world.server();
    let theirs = other.server().histories[ADMINS].clone();
    let newest = theirs.last().unwrap()["state"].clone();
    let _ = server.histories.insert("theirs".to_owned(), theirs);
    let page = server.read_with(device, world.read(None), |body| {
        for source in body["evidence"]["groups"].as_array_mut().unwrap() {
            if source["head"]["principalId"] == ADMINS {
                source["grant"] = newest["stateHash"].clone();
                for (name, value) in source["head"].as_object_mut().unwrap() {
                    *value = newest[name.as_str()].clone();
                }
            }
        }
    });
    let asked = server
        .asked
        .iter()
        .filter(|path| path.contains("/history?"));
    let asked = asked.map(|path| query(path, "grant").to_owned()).collect();
    (format!("{:?}", page.unwrap_err()), asked)
}

/// The stored history is refused if it is as long as the one that the organization
/// signed. A shorter one does not count as Admins, also if the server lists it.
#[test]
fn a_stored_false_history_of_admins_vouches_for_no_group() {
    for is_as_long in [true, false] {
        let (mut world, mut other) = a_long_history_and_another_one_of_admins(is_as_long);
        let dir = TempTestDir::new("history-page-false-admins");
        let mut device = new_device(&dir);
        other.copy_to(&mut device, "group", ADMINS);
        let (refused, asked) = refusal_of_listed_admins(&mut device, &mut world, &mut other);
        let is_named = refused.contains("FalseGroupPolicy") && refused.contains(ADMINS);
        assert_eq!(is_named, is_as_long, "{refused}");
        let of_team = world.server().newest_hash(TEAM);
        assert!(!asked.contains(&of_team), "{asked:?}");
    }
}

/// Bob has left Admins. He signed another state of it all the same, and cited the
/// one that he was an admin in, which an earlier version took. Neither the page of the
/// organization nor that of Team, which the device has not stored, goes on from there.
#[test]
fn a_stored_state_of_admins_that_cites_admins_vouches_for_no_group() {
    let (mut world, _) = a_long_history_and_another_one_of_admins(true);
    let held = get_current_principal_policy_bundle(&mut world.org.storage, "group", ADMINS);
    let mut held = held.unwrap().unwrap();
    let parse = |raw: &str| serde_json::from_str::<Value>(raw).unwrap();
    let mut state = parse(&held.current_state_json);
    let mut before = parse(&held.previous_states_json);
    let as_an_admin = head_of(&before[1]["state"]);
    before.as_array_mut().unwrap().push(json!({
        "state": state,
        "projection": parse(&held.current_projection_json),
        "grants": parse(&held.current_grants_json),
    }));
    state["version"] = json!(4);
    state["externalAuthority"] = as_an_admin;
    let signed = compute_authored_policy_head(&json!({ "state": state })).unwrap();
    held.state_hash = signed.state_hash;
    state["stateHash"] = json!(held.state_hash);
    held.current_state_json = state.to_string();
    held.previous_states_json = before.to_string();

    for about_team in [false, true] {
        let dir = TempTestDir::new("history-page-admins-cite-admins");
        let device = &mut new_device(&dir);
        let hash = &held.state_hash;
        let _ =
            advance_principal_policy_checkpoint(device, "group", ADMINS, ORG, 4, hash, SIGNED_AT)
                .unwrap();
        assert!(save_current_principal_policy_bundle(device, &held, 4, None, None, &[]).unwrap());
        let mut server = world.server();
        let read = if about_team {
            world.copy_to(device, "organization", ORG);
            world.group_read(&server, TEAM)
        } else {
            world.read(None)
        };
        let refused = format!("{:?}", server.read(device, read));
        assert!(
            refused.contains("FalseGroupPolicy"),
            "{about_team}: {refused}"
        );
        assert!(refused.contains(ADMINS), "{about_team}: {refused}");
    }
}

/// The device knows no Admins.
#[test]
fn a_listed_false_history_of_admins_is_not_stored() {
    let (mut world, mut other) = a_long_history_and_another_one_of_admins(true);
    let dir = TempTestDir::new("history-page-listed-admins");
    let mut device = new_device(&dir);
    let (refused, _) = refusal_of_listed_admins(&mut device, &mut world, &mut other);
    let known = get_principal_policy_checkpoint(&mut device, "group", ADMINS).unwrap();
    assert!(known.is_none(), "{refused} {known:?}");
}

/// Both Admins and Team changed within the newest page window. Whether the stored
/// false history is a fork at the same version or a higher-version forgery lacking a
/// needed entry, the page reports `FalseGroupPolicy` for that group.
#[test]
fn a_stored_false_group_on_the_newest_page_is_reported() {
    for (group_id, higher_version) in [(ADMINS, false), (ADMINS, true), (TEAM, false), (TEAM, true)]
    {
        let mut world = World::with_team();
        world.move_on(true);
        world.commit_to(ADMINS, "demote", &remove_bob());

        let mut other = World::with_team();
        let bob = other.org.bob.addition();
        other.commit_to(ADMINS, "another", &bob);
        other.commit_to(ADMINS, "another again", &remove_bob());
        other.commit("fork-team", &grant("admin"));
        if higher_version {
            other.commit_to(ADMINS, "higher", &bob);
            other.commit("higher-team", &grant("read"));
        }

        let dir = TempTestDir::new("history-page-false-group-newest");
        let mut device = new_device(&dir);
        other.copy_to(&mut device, "group", group_id);

        let mut server = world.server();
        let refused = format!("{:?}", server.read(&mut device, world.read(None)));
        assert!(
            refused.contains("FalseGroupPolicy") && refused.contains(group_id),
            "{group_id} higher={higher_version}: {refused}"
        );
        let asked_group = |path: &String| path.contains("/history?") || path.contains("/group/");
        assert!(
            !server.asked.iter().any(asked_group),
            "{group_id} higher={higher_version}: {:?}",
            server.asked
        );
    }
}
