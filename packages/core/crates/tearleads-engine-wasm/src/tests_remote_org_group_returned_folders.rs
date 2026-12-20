//! A folder that a key change left out is back, with the key that Bob still has. It gets
//! a new key in a request of its own before anything else is done with it: the server
//! takes one change of each folder in a commit.

use super::super::recipients::{cited, pin_identity};
use super::*;
use crate::tests_remote_mutations_fixtures::bundle_after;

impl SharedFolder {
    /// Bob was in the group and has left it, and the folder kept its key.
    fn back() -> Self {
        let mut shared = Self::new();
        let _ = shared.commit_without_the_folder("addUserToGroup", &add_bob());
        let _ = shared.commit_without_the_folder("removeUserFromGroup", &remove_bob());
        shared
    }

    fn ask_for_grant(&mut self, group_id: &str, level: &str) -> Change {
        let grant = json!({
            "groupId": group_id, "containerId": CONTAINER_ID, "accessLevel": level,
        });
        let asked = self.groups.ask("setGrant", &grant);
        self.next_change(asked)
    }

    /// The server gives the folder the new key that `change` asks for. Returns what the
    /// engine asks for next.
    fn take_new_key(&mut self, change: &Change) -> Change {
        let Change { id, url, body } = change;
        assert!(url.ends_with(&format!("/{CONTAINER_ID}/rekey")), "{url}");
        let before = self.folder["path"][0].clone();
        let ack = build_share_ack(body, &before["state"]);
        let next = bundle_after(body, &before["state"]);
        let kek = &mut self.folder["containerKeks"][0];
        for field in [
            "containerKeyEpoch",
            "containerKeyEpochId",
            "keyEpochHash",
            "keyTargetHash",
        ] {
            kek[field] = ack["containerKek"][field].clone();
        }
        for field in ["keyEpoch", "keyring", "wraps"] {
            kek[field] = body[field].clone();
        }
        kek["accessManifestHash"] = next["manifestHash"].clone();
        let history = kek["containerManifestHistory"].as_array_mut().unwrap();
        history.insert(0, before);
        self.folder["path"][0] = next;
        let Groups { host, state, .. } = &mut self.groups;
        let step = deliver_json(host, state, *id, 200, &ack);
        self.next_change(step)
    }

    /// What `commit` does to the folder.
    fn change_in<'a>(&self, commit: &'a Change, policy: &str) -> &'a Value {
        let changes = commit.body[policy]["containerMutations"].as_array();
        let mut changes = changes.unwrap().iter();
        changes
            .find(|change| change["event"]["objectId"] == CONTAINER_ID)
            .unwrap()
    }
}

/// The page has the folder from before, and the live executor has read no group yet.
#[test]
fn a_folder_is_not_shared_under_its_old_key_after_a_restart() {
    let mut shared = SharedFolder::back();
    pin_identity(&shared.groups.host, USER_ID, &shared.groups.fx.alice);
    shared.groups.sign_in();
    let with_bob =
        json!({ "recipient": { "kind": "user", "userId": BOB_ID, "accessLevel": "read" } });
    let folder = shared.folder.clone();
    let asked = shared.groups.ask_container("share", &folder, &with_bob);
    let new_key = shared.next_change(asked);
    let share = shared.take_new_key(&new_key);
    assert_eq!(cited(&new_key.body), 3);
    assert!(share.url.ends_with("/share"), "{}", share.url);
    let used = &share.body["body"]["containerKeyEpochId"];
    assert_eq!(used, &new_key.body["keyEpoch"]["id"]);
}

/// Only the group that has the folder already gets the new key itself.
#[test]
fn another_group_gets_the_folder_after_its_new_key() {
    let mut shared = SharedFolder::back();
    let new_key = shared.ask_for_grant(MEMBER_GRP, "read");
    let commit = shared.take_new_key(&new_key);
    assert_eq!(cited(&new_key.body), 3);
    assert!(!new_key.body.to_string().contains(MEMBER_GRP));

    let given = shared.change_in(&commit, "groupPolicy");
    assert_eq!(given["event"]["eventType"], "container.grant");
    assert_eq!(given["body"]["grant"]["subjectId"], MEMBER_GRP);
    assert_eq!(given["keyEpoch"]["id"], new_key.body["keyEpoch"]["id"]);
    let [folder, _] = shared.states();
    let _ = shared.accept(&commit, &[&folder]);
    assert_eq!(shared.incidents(), 1);
    assert_eq!(shared.notices(), [""; 0]);
}

/// The new key cites the group as it is before the commit, which the server has not seen.
#[test]
fn a_group_gets_another_access_level_after_the_folders_new_key() {
    let mut shared = SharedFolder::back();
    let new_key = shared.ask_for_grant(GROUP_ID, "read");
    let commit = shared.take_new_key(&new_key);
    assert_eq!(cited(&new_key.body), 3);
    let given = shared.change_in(&commit, "groupPolicy");
    assert_eq!(given["event"]["eventType"], "container.grant");
    assert_eq!(given["body"]["grant"]["accessLevel"], "read");
}

/// Every other change of the group writes the group's new head into the folder, after
/// which nobody could tell that its key is the old one.
#[test]
fn the_folder_gets_a_new_key_before_any_other_change_of_the_group() {
    for left_out in [false, true] {
        let mut shared = if left_out {
            SharedFolder::back()
        } else {
            SharedFolder::new()
        };
        let mut commit = shared.share_another();
        if left_out {
            commit = shared.take_new_key(&commit);
        }
        let change = shared.change_in(&commit, "groupPolicy");
        assert_eq!(change["event"]["eventType"], "container.grant");
        let before = shared.states();
        let _ = shared.accept(&commit, &before.each_ref());
        assert_eq!(shared.incidents(), usize::from(left_out));
        // It has the group's key now.
        assert_eq!(shared.notices(), [""; 0]);
    }
}

/// The commit gives the folder a new key anyway.
#[test]
fn a_removal_needs_no_request_of_its_own_for_the_folder() {
    let mut shared = SharedFolder::back();
    let _ = shared.commit_without_the_folder("addUserToGroup", &add_bob());
    let asked = shared.groups.ask("removeUserFromGroup", &remove_bob());
    let commit = shared.next_change(asked);
    assert!(commit.url.ends_with("/policy-commit"), "{}", commit.url);
    let change = shared.change_in(&commit, "groupPolicy");
    assert_eq!(change["event"]["eventType"], "container.rekey");
    let [folder, _] = shared.states();
    let _ = shared.accept(&commit, &[&folder]);
    assert_eq!(shared.incidents(), 1);
}

/// The folder has its new key, but the server refuses the commit.
#[test]
fn a_refused_grant_is_reported_and_the_next_attempt_needs_no_other_key() {
    let mut shared = SharedFolder::back();
    let new_key = shared.ask_for_grant(MEMBER_GRP, "read");
    let commit = shared.take_new_key(&new_key);
    let refusal = json!({ "error": "not now", "code": "forbidden" });
    let Groups { host, state, .. } = &mut shared.groups;
    let refused = deliver_json(host, state, commit.id, 403, &refusal);
    let result = &refused["lastWorkflowResult"];
    assert_eq!(result["data"]["outcome"], "initial_refusal", "{refused}");
    assert_eq!(shared.incidents(), 1);

    let again = shared.ask_for_grant(MEMBER_GRP, "read");
    assert!(again.url.ends_with("/policy-commit"), "{}", again.url);
    let given = shared.change_in(&again, "groupPolicy");
    assert_eq!(given["keyEpoch"]["id"], new_key.body["keyEpoch"]["id"]);
}

/// Another device gave the folder a new key in between.
#[test]
fn nothing_is_shared_if_the_new_key_comes_too_late() {
    let mut shared = SharedFolder::back();
    let late = shared.ask_for_grant(MEMBER_GRP, "read");
    let refusal = json!({ "error": "the folder has changed", "code": "conflict" });
    let Groups { host, state, .. } = &mut shared.groups;
    let refused = deliver_json(host, state, late.id, 409, &refusal);
    assert_eq!(refused["activeHttpRequestIds"], json!([]), "{refused}");
    assert_eq!(refused["lastWorkflowResult"]["ok"], false, "{refused}");
}
