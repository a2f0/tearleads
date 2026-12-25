//! A folder that a key change left out is back, with the key that Bob still has. It gets
//! a new key in a request of its own before anything else is done with it: the server
//! takes one change of each folder in a commit.

use tearleads_core::canonical::StringMap;
use tearleads_engine::admin::policy_snapshot::{load_cached_group_policy, opened_group_keys};
use tearleads_engine::sync::crypto_kek_wrap::unwrap_container_kek_from_wrap;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::mutations::{ContainerShareRecipient, UserEncryptionTarget};
use zeroize::Zeroizing;

use super::super::names::keys_of;
use super::super::recipients::{cited, pin_identity};
use super::*;
use crate::tests_remote_mutations_fixtures::bundle_after;

#[path = "tests_remote_org_group_folders_below.rs"]
mod below;

/// The group's version in [`SharedFolder::back`]: it was made, it got the folder, and Bob
/// came and went.
const WITHOUT_BOB: u64 = 4;

impl SharedFolder {
    /// Bob was in the group and has left it, and the folder kept its key and its grant.
    fn back() -> Self {
        let mut shared = Self::new();
        shared.commit_with_the_folder("addUserToGroup", &add_bob());
        shared.close_home();
        let _ = shared.commit_without_the_folder("removeUserFromGroup", &remove_bob());
        shared
    }

    /// [`Self::back`] with a copy of the folder in the lane, from before its new key.
    fn with_a_copy() -> Self {
        let mut shared = Self::back();
        pin_identity(&shared.groups.host, USER_ID, &shared.groups.fx.alice);
        shared.groups.sign_in();
        let copy = shared.folder.clone();
        let lane = shared.lane();
        lane.prime_verified_container_projection(CONTAINER_ID.to_owned(), copy);
        shared
    }

    fn lane(&mut self) -> &mut DefaultSyncLaneExecutor {
        let runtime = self.groups.state.sync.as_mut().unwrap();
        runtime.executor.as_mut().unwrap()
    }

    fn has_a_copy(&mut self) -> bool {
        let copy = self
            .lane()
            .cached_verified_container_projection(CONTAINER_ID);
        copy.is_some()
    }

    fn ask_for_grant(&mut self, group_id: &str, level: &str) -> Change {
        let grant = json!({
            "groupId": group_id, "containerId": CONTAINER_ID, "accessLevel": level,
        });
        let asked = self.groups.ask("setGrant", &grant);
        self.next_change(asked)
    }

    /// The server gives a folder the new key that `change` asks for. Returns what the
    /// engine asks for next.
    fn take_new_key(&mut self, change: &Change) -> Change {
        let Change { id, url, body } = change;
        let folder = body["event"]["objectId"].as_str().unwrap();
        assert!(url.ends_with(&format!("/{folder}/rekey")), "{url}");
        let ack = self.change_folder(body);
        let Groups { host, state, .. } = &mut self.groups;
        let step = deliver_json(host, state, *id, 200, &ack);
        self.next_change(step)
    }

    /// The server changes a folder as `body` asks, and confirms it.
    pub(super) fn change_folder(&mut self, body: &Value) -> Value {
        let (folder, depth) = if body["event"]["objectId"] == BELOW_ID {
            (self.below.as_mut().unwrap(), LEVEL + 1)
        } else {
            (&mut self.folder, LEVEL)
        };
        let before = folder["path"][depth].clone();
        let ack = build_share_ack(body, &before["state"]);
        let next = bundle_after(body, &before["state"]);
        let kek = &mut folder["containerKeks"][depth];
        for field in [
            "containerKeyEpoch",
            "containerKeyEpochId",
            "keyEpochHash",
            "keyTargetHash",
            "parentContainerKeyEpochId",
        ] {
            kek[field] = ack["containerKek"][field].clone();
        }
        for field in ["keyEpoch", "keyring", "wraps"] {
            // A grant sends no earlier keys. The server keeps those that it has.
            if !body[field].is_null() {
                kek[field] = body[field].clone();
            }
        }
        kek["accessManifestHash"] = next["manifestHash"].clone();
        // They were those of the old key, and the server need not send them.
        kek["recipientTargets"] = Value::Null;
        let history = kek["containerManifestHistory"].as_array_mut().unwrap();
        history.insert(0, before);
        folder["path"][depth] = next;
        if let Some(below) = self.below.as_mut() {
            for levels in ["path", "containerKeks"] {
                below[levels][LEVEL] = self.folder[levels][LEVEL].clone();
            }
        }
        ack
    }

    /// The present key of the group `id`, which `member` is in.
    fn group_key(&self, id: &str, member: &LiveActor) -> SecretKey {
        let group = cached_group(&self.groups.host, id);
        let mut storage = HostStoragePort::new(&self.groups.host);
        let policy = load_cached_group_policy(&mut storage, id, &group.state_hash).unwrap();
        let (_, secret) = opened_group_keys(&policy, &keys_of(member)).remove(0);
        (group.key_fingerprint, secret)
    }

    /// The keys that Bob has while he is in the group: the group's, and his own.
    fn keys_of_bob(&self) -> [SecretKey; 2] {
        let bob = live_actor(&self.groups.fx.bob, ORG_ID);
        let group = self.group_key(GROUP_ID, &bob);
        [group, (bob.target.key_fingerprint, bob.kem_sk)]
    }

    /// Asks for the group's folder to be shared with Bob.
    fn ask_to_share_with_bob(&mut self) -> Change {
        let with_bob = json!({
            "subjectId": BOB_ID, "accessLevel": "read",
        });
        let folder = self.folder.clone();
        let asked = self.groups.ask_container("share", &folder, &with_bob);
        self.next_change(asked)
    }
}

/// What `commit` does to the folder `id`.
pub(super) fn change_of<'a>(id: &str, commit: &'a Change, policy: &str) -> &'a Value {
    let changes = commit.body[policy]["containerMutations"].as_array();
    let mut changes = changes.unwrap().iter();
    changes
        .find(|change| change["event"]["objectId"] == id)
        .unwrap()
}

/// The folder `id`, which Alice has made in the folder `above`.
fn folder_in(
    host: &NativeCallbackHost,
    above: (&str, &ContainerFixture),
    id: &str,
    alice: &LiveActor,
) -> Value {
    let made = container(host, id, Some(above), None, alice);
    let mut folder = made.proj_wire;
    let mut path = above.1.above.clone();
    path.extend([above.1.bundle.clone(), made.bundle]);
    folder["path"] = Value::Array(path);
    folder["policyEvidence"] = json!({ "organizationPayloads": [] });
    folder
}

/// A secret key and its fingerprint.
type SecretKey = (String, Zeroizing<Vec<u8>>);

/// The folder keys in `wraps` that one of `keys` opens.
fn opened_with(keys: &[SecretKey], wraps: &Value) -> Vec<Zeroizing<[u8; 32]>> {
    let mut opened = Vec::new();
    for wrap in wraps.as_array().unwrap() {
        let [cipher_text, wrapped] =
            ["kemCipherText", "wrappedKey"].map(|name| wrap[name].as_str().unwrap());
        for (fingerprint, secret) in keys {
            opened.extend(unwrap_container_kek_from_wrap(
                secret,
                fingerprint,
                cipher_text,
                wrapped,
            ));
        }
    }
    opened
}

/// The page has the folder from before, and the live executor has read no group yet.
#[test]
fn a_folder_is_not_shared_under_its_old_key_after_a_restart() {
    let mut shared = SharedFolder::back();
    pin_identity(&shared.groups.host, USER_ID, &shared.groups.fx.alice);
    shared.groups.sign_in();
    let with_bob = json!({ "subjectId": BOB_ID, "accessLevel": "read" });
    let folder = shared.folder.clone();
    let asked = shared.groups.ask_container("share", &folder, &with_bob);
    let new_key = shared.next_change(asked);
    let share = shared.take_new_key(&new_key);
    assert_eq!(*cited(&new_key.body), WITHOUT_BOB);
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
    assert_eq!(*cited(&new_key.body), WITHOUT_BOB);
    assert!(!new_key.body.to_string().contains(MEMBER_GRP));

    let given = change_of(CONTAINER_ID, &commit, "groupPolicy");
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
    assert_eq!(*cited(&new_key.body), WITHOUT_BOB);
    let given = change_of(CONTAINER_ID, &commit, "groupPolicy");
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
        let change = change_of(CONTAINER_ID, &commit, "groupPolicy");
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
    let change = change_of(CONTAINER_ID, &commit, "groupPolicy");
    assert_eq!(change["event"]["eventType"], "container.rekey");
    let [folder, _] = shared.states();
    let _ = shared.accept(&commit, &[&folder]);
    assert_eq!(shared.incidents(), 1);
}

/// Sets up a returned folder whose old key Bob can still open; `extra` may grant a second
/// recipient before Bob leaves.
fn returned_with_bob(
    extra: impl FnOnce(&mut SharedFolder, &LiveActor),
) -> (SharedFolder, [SecretKey; 2]) {
    let mut shared = SharedFolder::new();
    shared.commit_with_the_folder("addUserToGroup", &add_bob());
    let alice = live_actor(&shared.groups.fx.alice, ORG_ID);
    let keys = shared.keys_of_bob();
    extra(&mut shared, &alice);
    shared.close_home();
    let _ = shared.commit_without_the_folder("removeUserFromGroup", &remove_bob());
    (shared, keys)
}

/// Taking the folder away from the group makes a new key in the commit as well. It is
/// for Alice and her folder above, and nothing that Bob has opens it.
#[test]
fn a_revoked_folder_needs_no_request_of_its_own() {
    let (mut shared, keys) = returned_with_bob(|_, _| {});
    let before = &shared.folder["containerKeks"][LEVEL]["wraps"];
    assert_eq!(opened_with(&keys, before).len(), 1);

    let asked = shared
        .groups
        .ask("revokeGrant", &json!({ "containerId": CONTAINER_ID }));
    let commit = shared.next_change(asked);
    assert!(commit.url.ends_with("/policy-commit"), "{}", commit.url);
    let change = change_of(CONTAINER_ID, &commit, "groupPolicy");
    assert_eq!(change["event"]["eventType"], "container.revoke");
    let old_key = &shared.folder["containerKeks"][LEVEL]["containerKeyEpochId"];
    assert_ne!(change["keyEpoch"]["id"], *old_key);
    let recipients: Vec<_> = change["wraps"]
        .as_array()
        .unwrap()
        .iter()
        .map(|wrap| &wrap["recipientId"])
        .collect();
    assert_eq!(recipients, [HOME_ID, USER_ID]);
    assert_eq!(opened_with(&keys, &change["wraps"]).len(), 0);
}

/// Revoking a person keeps the folder's group references, so a folder behind one of its
/// groups gets a new key first and then revokes the person under the newer group head.
#[test]
fn a_person_loses_a_returned_folder_after_it_gets_a_new_key() {
    let (mut shared, keys) = returned_with_bob(|shared, alice| {
        let group = cached_group(&shared.groups.host, GROUP_ID);
        let bob = UserEncryptionTarget {
            user_id: BOB_ID.to_owned(),
            ..live_actor(&shared.groups.fx.bob, ORG_ID).target
        };
        let with_bob = ContainerShareRecipient::User {
            target: &bob,
            access_level: "read",
        };
        let groups_map = StringMap::from([(GROUP_ID.to_owned(), group)]);
        shared.folder = shared
            .groups
            .share(&shared.folder, &with_bob, &groups_map, alice);
    });
    pin_identity(&shared.groups.host, USER_ID, &shared.groups.fx.alice);
    shared.groups.sign_in();
    // He has the folder himself as well until the revoke, so its new key is his too.
    shared.server_knows(BOB_ID, &gen_keys(0x91));

    let revoke = json!({ "subjectId": BOB_ID });
    let folder = shared.folder.clone();
    let asked = shared.groups.ask_container("revoke", &folder, &revoke);
    let new_key = shared.next_change(asked);
    assert!(new_key.url.ends_with("/rekey"), "{}", new_key.url);
    assert_eq!(*cited(&new_key.body), WITHOUT_BOB);
    let revoked = shared.take_new_key(&new_key);
    assert!(revoked.url.ends_with("/revoke"), "{}", revoked.url);
    assert_eq!(*cited(&revoked.body), WITHOUT_BOB);
    assert_eq!(opened_with(&keys, &revoked.body["wraps"]).len(), 0);
}

/// Revoking another group also keeps the remaining group's reference, so the folder
/// gets a new key in a request of its own before that group's commit.
#[test]
fn another_group_loses_a_returned_folder_after_it_gets_a_new_key() {
    let (mut shared, keys) = returned_with_bob(|shared, _| {
        let grant = shared.ask_for_grant(MEMBER_GRP, "read");
        assert!(grant.url.ends_with("/policy-commit"), "{}", grant.url);
        let [before_grant, _] = shared.states();
        let _ = shared.accept(&grant, &[&before_grant]);
        let _ = shared.change_folder(change_of(CONTAINER_ID, &grant, "groupPolicy"));
    });

    let revoke = json!({ "groupId": MEMBER_GRP, "containerId": CONTAINER_ID });
    let asked = shared.groups.ask("revokeGrant", &revoke);
    let new_key = shared.next_change(asked);
    assert!(new_key.url.ends_with("/rekey"), "{}", new_key.url);
    assert_eq!(*cited(&new_key.body), WITHOUT_BOB);
    let commit = shared.take_new_key(&new_key);
    assert!(commit.url.ends_with("/policy-commit"), "{}", commit.url);
    let change = change_of(CONTAINER_ID, &commit, "groupPolicy");
    assert_eq!(change["event"]["eventType"], "container.revoke");
    assert_eq!(*cited(change), WITHOUT_BOB);
    assert_eq!(opened_with(&keys, &change["wraps"]).len(), 0);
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
    let given = change_of(CONTAINER_ID, &again, "groupPolicy");
    assert_eq!(given["keyEpoch"]["id"], new_key.body["keyEpoch"]["id"]);
}

/// The lane has a copy from before the folder's new key. What the change has verified is
/// undone when it fails, so nothing would tell that the copy is an older one.
#[test]
fn a_failed_change_leaves_no_copy_from_before_the_new_key() {
    for (is_share, is_taken) in [(false, true), (false, false), (true, true), (true, false)] {
        let mut shared = SharedFolder::with_a_copy();
        let mut asked = if is_share {
            shared.ask_to_share_with_bob()
        } else {
            shared.ask_for_grant(MEMBER_GRP, "read")
        };
        assert!(asked.url.ends_with("/rekey"), "{}", asked.url);
        if is_taken {
            let ack = shared.change_folder(&asked.body);
            let Groups { host, state, .. } = &mut shared.groups;
            let step = deliver_json(host, state, asked.id, 200, &ack);
            let (id, _, url, body) = first_http(&step);
            asked = Change { id, url, body };
            assert!(asked.url.ends_with("/query"), "{}", asked.url);
        }
        let refusal = json!({ "error": "not now", "code": "conflict" });
        let Groups { host, state, .. } = &mut shared.groups;
        let failed = deliver_json(host, state, asked.id, 409, &refusal);
        assert_eq!(failed["lastWorkflowResult"]["ok"], false, "{failed}");
        assert_eq!(shared.has_a_copy(), !is_taken, "share {is_share}");
    }
}

/// The folder has its new key. The grant itself is refused, or its answer is lost.
#[test]
fn a_change_that_is_not_confirmed_leaves_no_older_copy_either() {
    for (status, outcome) in [(403, "initial_refusal"), (503, "outcome_unknown")] {
        let mut shared = SharedFolder::with_a_copy();
        let new_key = shared.ask_for_grant(MEMBER_GRP, "read");
        let commit = shared.take_new_key(&new_key);
        assert!(commit.url.ends_with("/policy-commit"), "{}", commit.url);
        let views = ["explorer", "system-monitor"];
        let shown = views.map(|view| shared.revision(view));
        let error = json!({ "error": "not now", "code": "forbidden" });
        let Groups { host, state, .. } = &mut shared.groups;
        let ended = deliver_json(host, state, commit.id, status, &error);
        let data = &ended["lastWorkflowResult"]["data"];
        assert_eq!(data["outcome"], outcome, "{ended}");
        assert!(!shared.has_a_copy(), "{outcome}");
        assert_eq!(shared.incidents(), 1);
        for (view, shown) in views.into_iter().zip(shown) {
            assert_ne!(shared.revision(view), shown, "{outcome} {view}");
        }
    }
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
