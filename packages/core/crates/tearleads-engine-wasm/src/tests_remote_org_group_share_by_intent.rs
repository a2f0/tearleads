//! A group gets a folder by a request that names the two, and the name by which the user
//! chose the group.

use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_engine::admin::group_commit::{
    GroupCommitChange, GroupCommitInput, author_group_commit,
};
use tearleads_engine::admin::group_metadata::{GroupMetadataKey, encrypt_group_metadata};
use tearleads_engine::blobs::PureRustBulkCrypto;

use super::*;
use crate::tests_child_projection_fixtures::ROOT_CONTAINER_KEK;

/// The signed name of the group.
const NAME: &str = "Family Care";
/// A group that somebody gave the name of a built-in one.
const FALSE_ADMINS: &str = "77777777-7777-4777-8777-777777777777";

/// What the page asks for. It has read nothing.
fn share_with(group_id: &str, container_id: &str, chosen: &str) -> Value {
    json!({
        "groupId": group_id, "containerId": container_id, "accessLevel": "write",
        "chosenGroupName": chosen, "organizationStateHash": null,
        "userTargets": [], "signerPublicKeys": [],
    })
}

impl SharedFolder {
    /// Asks for a share by intent, up to the change that the engine sends.
    fn share_plainly(&mut self, group_id: &str, chosen: &str) -> Change {
        let share = share_with(group_id, OTHER_ID, chosen);
        let asked = self.groups.ask("setGrant", &share);
        self.next_change(asked)
    }

    /// Another admin's app makes the group [`FALSE_ADMINS`], and calls it `name`.
    fn has_a_false_group(&self, name: &str) {
        let Groups {
            host, fx, folder, ..
        } = &self.groups;
        let rng = &mut HostRng::new(host);
        let key = GroupMetadataKey {
            organization_id: ORG_ID,
            container_id: FOLDER_ID,
            container_key_epoch_id: &folder.key_epoch_id,
            key_material: &ROOT_CONTAINER_KEK,
        };
        let sealed = encrypt_group_metadata(&PureRustBulkCrypto, rng, &key, FALSE_ADMINS, name);
        let change = GroupCommitChange::Create {
            payload_ciphertext: sealed.unwrap(),
        };
        let alice = live_actor(&fx.alice, ORG_ID);
        let mut storage = HostStoragePort::new(host);
        let signer = PrincipalSigner {
            user_id: USER_ID,
            device_id: "root",
            signing_public_key: &fx.alice.verify_key,
            signing_secret_key: &fx.alice.sign_key,
            checkpoints: RecipientCheckpoints::load_with_identities(&mut storage).unwrap(),
        };
        let directory = policy_of(host, ORG_ID)["currentState"]["stateHash"].clone();
        let input = GroupCommitInput {
            without_grant: &StringSet::new(),
            organization_id: ORG_ID,
            organization_state_hash: directory.as_str().unwrap(),
            group_id: FALSE_ADMINS,
            change: &change,
            user_targets: &StringMap::from([(USER_ID.to_owned(), alice.target.clone())]),
            caller_keys: &names::keys_of(&alice),
            signed_at: NOW_ISO,
        };
        let commit = author_group_commit(&mut storage, rng, &signer, &input).unwrap();
        for policy in ["initialGroupPolicy", "organizationPolicy"] {
            cache_policy(host, &commit.mutation.request()[policy]);
        }
    }

    /// Asks for a share by intent for which the engine sends nothing.
    fn share_without_a_change(&mut self, share: &Value) -> Value {
        let asked = self.groups.ask("setGrant", share);
        self.finish(asked)
    }
}

fn listed_folders(change: &Change) -> Vec<&str> {
    let grants = change.body["groupPolicy"]["grants"].as_array().unwrap();
    grants
        .iter()
        .map(|grant| grant["containerId"].as_str().unwrap())
        .collect()
}

#[test]
fn a_group_gets_a_folder_without_anything_from_the_page() {
    let mut shared = signed_in();
    let commit = shared.share_plainly(GROUP_ID, NAME);
    assert_eq!(listed_folders(&commit), [CONTAINER_ID, OTHER_ID]);
    let change = change_of(OTHER_ID, &commit, "groupPolicy");
    assert_eq!(change["event"]["eventType"], "container.grant");
    let [first, before] = shared.states();
    let _ = shared.accept(&commit, &[&first, &before]);
    assert_eq!(shared.incidents(), 0);
}

#[test]
fn a_group_that_has_the_folder_already_needs_no_change() {
    let mut shared = signed_in();
    let done = shared.share_without_a_change(&share_with(GROUP_ID, CONTAINER_ID, NAME));
    assert_eq!(done["data"]["outcome"], "already_so", "{done}");
}

/// Somebody took the group out of the folder, while its policy still lists it.
#[test]
fn a_folder_that_only_the_policy_lists_is_shared_alone() {
    let mut shared = signed_in();
    let commit = shared.share_plainly(GROUP_ID, NAME);
    // Another device commits it. This one has read the policies since, and not the folder.
    let _ = shared.refuse(&commit, 403, Some("forbidden"));
    for policy in ["groupPolicy", "organizationPolicy"] {
        cache_policy(&shared.groups.host, &commit.body[policy]);
    }
    let [_, before] = shared.states();

    let change = shared.share_plainly(GROUP_ID, NAME);
    let url = format!("/containers/{OTHER_ID}/share");
    assert!(change.url.ends_with(&url), "{}", change.url);
    let ack = build_share_ack(&change.body, &before);
    let Groups { host, state, .. } = &mut shared.groups;
    let done = deliver_json(host, state, change.id, 200, &ack);
    let data = &done["lastWorkflowResult"]["data"];
    assert_eq!(data["outcome"], "committed", "{done}");
    assert_eq!(data["groupHead"], Value::Null);
}

/// The policy lists the folder when this device reads it. Another admin gives the group less
/// access before the share arrives.
#[test]
fn a_folder_that_is_shared_alone_starts_over_when_the_policy_has_changed() {
    let mut shared = signed_in();
    let listed = shared.share_plainly(GROUP_ID, NAME);
    let _ = shared.refuse(&listed, 403, Some("forbidden"));
    for policy in ["groupPolicy", "organizationPolicy"] {
        cache_policy(&shared.groups.host, &listed.body[policy]);
    }
    let mut less = share_with(GROUP_ID, OTHER_ID, NAME);
    less["accessLevel"] = json!("read");
    let asked = shared.groups.ask("setGrant", &less);
    let theirs = shared.next_change(asked);
    let _ = shared.refuse(&theirs, 403, Some("forbidden"));

    let alone = shared.share_plainly(GROUP_ID, NAME);
    assert!(alone.url.ends_with("/share"), "{}", alone.url);
    shared.server_accepts(&theirs);
    let next = shared.refuse(&alone, 409, None);
    let again = shared.next_change(next);
    assert!(again.url.ends_with("/policy-commit"), "{}", again.url);
    assert_eq!(listed_folders(&again), [CONTAINER_ID, OTHER_ID]);
    let version = |of: &Change| of.body["groupPolicy"]["state"]["version"].as_u64();
    assert_eq!(version(&again), version(&theirs).map(|it| it + 1));
}

#[test]
fn a_group_of_another_name_gets_nothing_and_the_user_is_told() {
    for (group_id, chosen) in [
        (GROUP_ID, "Executives"),
        // The user would have seen another spelling.
        (GROUP_ID, "family care"),
        (GROUP_ID, "Admins"),
        (ADMIN_GRP, NAME),
        (ADMIN_GRP, "Members"),
        (MEMBER_GRP, "Admins"),
    ] {
        let mut shared = signed_in();
        let done = shared.share_without_a_change(&share_with(group_id, OTHER_ID, chosen));
        assert_eq!(
            done["data"]["outcome"], "other_group_name",
            "{chosen}: {done}"
        );
        assert_eq!(shared.incidents(), 1, "{chosen}");
    }
}

#[test]
fn what_is_recorded_about_another_name_says_which_folder_was_to_be_shared() {
    let mut shared = signed_in();
    let share = share_with(GROUP_ID, OTHER_ID, "Executives");
    let _ = shared.share_without_a_change(&share);
    let storage = &mut HostStoragePort::new(&shared.groups.host);
    let [incident] = &list_security_incidents(storage, 10).unwrap()[..] else {
        panic!("one incident");
    };
    let about = [&incident.code, &incident.operation, &incident.object_kind];
    assert_eq!(
        about,
        ["object_mismatch", "container.share.group", "container"]
    );
    assert_eq!(incident.object_id.as_deref(), Some(OTHER_ID));
    assert_eq!(incident.organization_id.as_deref(), Some(ORG_ID));
    assert_eq!(
        incident.trust_domain.as_deref(),
        Some("https://api.tearleads.test")
    );
}

#[test]
fn the_user_is_told_about_another_name_even_if_nothing_can_be_recorded() {
    let mut shared = signed_in();
    let full = r#"CREATE TRIGGER "full" BEFORE INSERT ON "security_incidents"
        BEGIN SELECT RAISE(ABORT, 'full'); END;"#;
    run_sql(&shared.groups.host, full);
    let share = share_with(GROUP_ID, OTHER_ID, "Executives");
    let done = shared.share_without_a_change(&share);
    assert_eq!(done["data"]["outcome"], "other_group_name", "{done}");
    assert_eq!(shared.incidents(), 0);
}

/// The list of the server can call a group whatever it wants, and so can whoever made it: the
/// engine creates no group of such a name, but another app might.
#[test]
fn a_group_that_is_only_called_admins_gets_nothing() {
    for name in ["Admins", "ADMINS", "members"] {
        let mut shared = signed_in();
        shared.has_a_false_group(name);
        let done = shared.share_without_a_change(&share_with(FALSE_ADMINS, OTHER_ID, name));
        assert_eq!(
            done["data"]["outcome"], "other_group_name",
            "{name}: {done}"
        );
        assert_eq!(shared.incidents(), 1, "{name}");
    }
}

/// The name is checked again: the group may be another one by now.
#[test]
fn a_share_starts_over_when_somebody_else_was_faster() {
    let mut shared = signed_in();
    let first = shared.share_plainly(GROUP_ID, &format!(" {NAME} "));
    let next = shared.refuse(&first, 409, None);
    let second = shared.next_change(next);
    assert_ne!(second.id, first.id);
    assert_eq!(listed_folders(&second), listed_folders(&first));
}

/// The key of the group stays as it is, so nobody in it has to be known.
#[test]
fn the_people_of_the_group_are_not_read() {
    let (mut shared, _) = with_carol();
    shared.groups.sign_in();
    let unread = shared.known_of_deleter.len();
    let commit = shared.share_plainly(MEMBER_GRP, "Members");
    assert_eq!(listed_folders(&commit), [OTHER_ID]);
    assert_eq!(shared.known_of_deleter.len(), unread);
}

#[test]
fn a_share_without_the_chosen_name_is_refused() {
    let mut shared = signed_in();
    let mut share = share_with(GROUP_ID, OTHER_ID, NAME);
    share["chosenGroupName"] = Value::Null;
    let done = shared.share_without_a_change(&share);
    assert_eq!(done["ok"], false, "{done}");
    assert_eq!(shared.incidents(), 0);
}
