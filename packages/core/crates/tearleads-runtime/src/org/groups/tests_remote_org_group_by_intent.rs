//! A folder is taken away from a group by a request that names only the two. The engine reads
//! the policies and the people itself, and starts over if somebody else was faster.

use super::by_others::{CAROL_ID, made_on_the_phone, with_carol};
use super::returned::change_of;
use super::*;
use crate::sync::tests_sync_credentials_device::run_sql;

#[path = "tests_remote_org_group_creation_by_intent.rs"]
mod creation;
#[path = "tests_remote_org_group_removal_by_intent.rs"]
mod removal;
#[path = "tests_remote_org_group_share_by_intent.rs"]
mod share;

/// What the page asks for. It has read nothing.
fn revoke_from(group_id: &str, container_id: &str) -> Value {
    json!({
        "groupId": group_id, "containerId": container_id,
    })
}

impl SharedFolder {
    /// Asks for a revoke by intent, up to the change that the engine sends.
    fn revoke_plainly(&mut self, group_id: &str) -> Change {
        let asked = self
            .groups
            .ask_plainly("revokeGrant", &revoke_from(group_id, CONTAINER_ID));
        self.next_change(asked)
    }

    /// What the engine says in the end, if it only reads from `step` on.
    fn finish(&mut self, step: Value) -> Value {
        let (_, step) = self.answer_reads(step);
        assert_eq!(step["activeHttpRequestIds"], json!([]), "{step}");
        step["lastWorkflowResult"].clone()
    }

    fn refuse(&mut self, change: &Change, status: u16, code: Option<&str>) -> Value {
        let mut refusal = json!({ "error": "somebody was faster" });
        if let Some(code) = code {
            refusal["code"] = json!(code);
        }
        let Groups { host, state, .. } = &mut self.groups;
        deliver_json(host, state, change.id, status, &refusal)
    }

    /// The server accepts the change of another admin. This device has not heard of it.
    fn server_accepts(&mut self, made: &Change) {
        let (server, _) = setup_sync(true);
        let ids = [ORG_ID, ADMIN_GRP, MEMBER_GRP, GROUP_ID];
        for (kind, id) in ["organization", "group", "group", "group"].iter().zip(ids) {
            let storage = &mut HostStoragePort::new(&self.groups.host);
            let held = get_current_principal_policy_bundle(storage, kind, id);
            let held = held.unwrap().unwrap();
            let state: Value = serde_json::from_str(&held.current_state_json).unwrap();
            let version = state["version"].as_i64().unwrap();
            let storage = &mut HostStoragePort::new(&server);
            let _ = pin_principal_policy_owner(storage, kind, id, ORG_ID).unwrap();
            let saved =
                save_current_principal_policy_bundle(storage, &held, version, None, None, &[]);
            assert!(saved.unwrap());
        }
        for policy in ["initialGroupPolicy", "groupPolicy", "organizationPolicy"] {
            if made.body[policy].is_object() {
                cache_policy(&server, &made.body[policy]);
            }
        }
        self.server = Some(server);
    }

    /// The server says once who `user_id` is, and which devices they have.
    pub(super) fn server_knows(&mut self, user_id: &str, keys: &TestKeys) {
        let (devices, _) = keys.first_device(user_id, keys.epoch_secret[0]);
        let identity = keys.identity(user_id);
        for (kind, answer) in [("user-identity", identity), ("device-states", devices)] {
            let path = format!("/auth/{kind}/{user_id}");
            let _ = self.known_of_deleter.insert(path, answer);
        }
    }

    /// The first of `people` has renewed their key, as `devices` says. The server refuses
    /// `change`, which wraps for the older one, and names the people. Returns the next change.
    fn refuse_older_keys(&mut self, change: &Change, people: &[&str], devices: Value) -> Change {
        let path = format!("/auth/device-states/{}", people[0]);
        let _ = self.known_of_deleter.insert(path, devices);
        let refusal = json!({
            "error": "stale", "code": "user_key_epoch_stale", "userIds": people,
        });
        let Groups { host, state, .. } = &mut self.groups;
        let next = deliver_json(host, state, change.id, 409, &refusal);
        let second = self.next_change(next);
        assert_eq!(second.url, change.url);
        second
    }

    /// Shares the folder with Members as well.
    fn share_with_members(&mut self) {
        let grant = json!({
            "groupId": MEMBER_GRP, "containerId": CONTAINER_ID, "accessLevel": "read",
        });
        let asked = self.groups.ask("setGrant", &grant);
        let commit = self.next_change(asked);
        let [before, _] = self.states();
        let _ = self.accept(&commit, &[&before]);
        let _ = self.change_folder(change_of(CONTAINER_ID, &commit, "groupPolicy"));
    }
}

/// A signed-in device and the group that has the folder.
fn signed_in() -> SharedFolder {
    let mut shared = SharedFolder::new();
    shared.groups.sign_in();
    shared
}

#[test]
fn a_group_loses_a_folder_without_anything_from_the_page() {
    let mut shared = signed_in();
    let commit = shared.revoke_plainly(GROUP_ID);
    let policy = &commit.body["groupPolicy"];
    assert_eq!(policy["grants"], json!([]));
    assert_eq!(rewritten_by(policy), 1);
    let change = change_of(CONTAINER_ID, &commit, "groupPolicy").clone();
    assert_eq!(change["event"]["eventType"], "container.revoke");
    let [before, _] = shared.states();
    let _ = shared.accept(&commit, &[&before]);
    let _ = shared.change_folder(&change);

    // Asked again, it finds that the group has lost the folder.
    let asked = shared
        .groups
        .ask_plainly("revokeGrant", &revoke_from(GROUP_ID, CONTAINER_ID));
    let done = shared.finish(asked);
    assert_eq!(done["data"]["outcome"], "already_so", "{done}");
}

/// The policy of the group does not list the folder any more, but the folder names the group.
#[test]
fn a_group_loses_a_folder_that_only_names_the_group() {
    let mut shared = SharedFolder::new();
    let _ = shared.commit_without_the_folder("addUserToGroup", &add_bob());
    shared.groups.sign_in();
    shared.server_knows(BOB_ID, &gen_keys(0x91));
    let commit = shared.revoke_plainly(GROUP_ID);
    assert_eq!(rewritten_by(&commit.body["groupPolicy"]), 1);
}

#[test]
fn a_change_starts_over_when_somebody_else_was_faster() {
    for code in [None, Some("container_mutation_state_stale")] {
        let mut shared = creation::with_the_names_folder();
        let theirs = creation::made_by_another_admin(&mut shared, "Chess");
        let first = shared.revoke_plainly(GROUP_ID);
        shared.server_accepts(&theirs);
        let next = shared.refuse(&first, 409, code);
        let second = shared.next_change(next);
        assert_ne!(second.id, first.id);
        let theirs = head_json(&theirs.body["organizationPolicy"]);
        let mine = &second.body["organizationPolicy"]["state"];
        assert_eq!(mine["prevStateHash"], theirs["stateHash"]);
        let [before, _] = shared.states();
        let _ = shared.accept(&second, &[&before]);
    }
}

#[test]
fn a_change_gives_up_after_the_third_conflict() {
    let mut shared = signed_in();
    let mut change = shared.revoke_plainly(GROUP_ID);
    for _ in 0..3 {
        let next = shared.refuse(&change, 409, None);
        change = shared.next_change(next);
    }
    let done = shared.refuse(&change, 409, None);
    let data = &done["lastWorkflowResult"]["data"];
    assert_eq!(data["outcome"], "initial_refusal", "{done}");
    assert_eq!(done["activeHttpRequestIds"], json!([]));
}

/// Another try cannot help here.
#[test]
fn a_refusal_that_is_no_conflict_ends_the_change() {
    for (status, code) in [
        (403, Some("forbidden")),
        (409, Some("container_path_too_deep")),
    ] {
        let mut shared = signed_in();
        let change = shared.revoke_plainly(GROUP_ID);
        let done = shared.refuse(&change, status, code);
        let data = &done["lastWorkflowResult"]["data"];
        assert_eq!(data["outcome"], "initial_refusal", "{done}");
    }
}

/// Whom the new key of `change` is wrapped for.
fn recipients(change: &Change) -> Vec<String> {
    let wrapped = change.body["groupPolicy"]["memberEnvelopes"].as_array();
    let ids = wrapped.unwrap().iter().map(|it| it["userId"].as_str());
    let mut ids: Vec<String> = ids.map(|id| id.unwrap().to_owned()).collect();
    ids.sort_unstable();
    ids
}

#[test]
fn a_member_whom_this_device_has_not_met_gets_the_new_key() {
    let (mut shared, _) = with_carol();
    shared.groups.sign_in();
    shared.share_with_members();
    let commit = shared.revoke_plainly(MEMBER_GRP);
    assert!(recipients(&commit).contains(&CAROL_ID.to_owned()));
    // Both answers were read.
    assert_eq!(shared.known_of_deleter.len(), 0);
    assert_eq!(shared.incidents(), 0);
}

/// The key of `user_id` that `policy` wraps its own for.
fn wrapped_for<'a>(policy: &'a Value, user_id: &str) -> &'a Value {
    let mut wrapped = policy["memberEnvelopes"].as_array().unwrap().iter();
    &wrapped.find(|it| it["userId"] == user_id).unwrap()["memberKeyFingerprint"]
}

/// The key that somebody's `devices` share.
fn key_in(devices: &Value) -> Value {
    devices["links"][0]["state"]["userEncryptionKeyFingerprint"].clone()
}

/// Carol renews her key after this device has read of it. The server refuses what is wrapped
/// for the older one, and says whose it is.
#[test]
fn a_member_with_a_newer_key_is_read_again_after_the_refusal() {
    let (mut shared, _) = with_carol();
    shared.groups.sign_in();
    shared.share_with_members();
    let older = key_in(&shared.known_of_deleter[&format!("/auth/device-states/{CAROL_ID}")]);
    let first = shared.revoke_plainly(MEMBER_GRP);
    assert_eq!(*wrapped_for(&first.body["groupPolicy"], CAROL_ID), older);

    let epoch_secret = gen_keys(0xC9).epoch_secret[0];
    let devices = gen_keys(0xC1).renewed_key(CAROL_ID, epoch_secret);
    let newest = key_in(&devices);
    assert_ne!(newest, older);
    // Nobody asks about Bob, for whom nothing was wrapped.
    let second = shared.refuse_older_keys(&first, &[CAROL_ID, BOB_ID], devices);
    assert_eq!(*wrapped_for(&second.body["groupPolicy"], CAROL_ID), newest);
}

/// The signed list of Members says who Carol is. A server that names somebody else's keys as
/// hers would read the folders of the group from then on.
#[test]
fn a_member_gets_no_key_under_another_identity_than_the_group_names() {
    let (mut shared, _) = with_carol();
    shared.groups.sign_in();
    shared.share_with_members();
    let mallory = gen_keys(0xD1);
    let (devices, _) = mallory.first_device(CAROL_ID, 0xD9);
    shared.known_of_deleter = BTreeMap::from([
        (
            format!("/auth/user-identity/{CAROL_ID}"),
            mallory.identity(CAROL_ID),
        ),
        (format!("/auth/device-states/{CAROL_ID}"), devices),
    ]);
    let asked = shared
        .groups
        .ask_plainly("revokeGrant", &revoke_from(MEMBER_GRP, CONTAINER_ID));
    let done = shared.finish(asked);
    assert_eq!(done["ok"], false, "{done}");
    let why = done["error"].as_str().unwrap();
    assert!(
        why.contains("not the ones that the signed policy names"),
        "{why}"
    );
}

/// Reading somebody takes two requests, and a run may send only so many.
#[test]
fn a_change_of_a_large_group_takes_several_runs() {
    let people: Vec<(String, TestKeys)> = (0..24_u8)
        .map(|at| {
            let mut keys = gen_keys(0xA0 + at);
            keys.device_hash = keys.first_device(&person(at), keys.epoch_secret[0]).1;
            (person(at), keys)
        })
        .collect();
    let listed: Vec<GroupMember> = people
        .iter()
        .map(|(id, keys)| keys.group_member(id, "member"))
        .collect();
    let known: Vec<(&str, &TestKeys)> = people
        .iter()
        .map(|(id, keys)| (id.as_str(), keys))
        .collect();
    let mut shared = SharedFolder::of(made_on_the_phone(&listed, &known));
    shared.groups.sign_in();
    shared.share_with_members();
    for (id, keys) in &people {
        shared.server_knows(id, keys);
    }
    let revoke = revoke_from(MEMBER_GRP, CONTAINER_ID);
    let asked = shared.groups.ask_plainly("revokeGrant", &revoke);
    let done = shared.finish(asked);
    assert_eq!(done["data"]["outcome"], "continue", "{done}");
    let unread = shared.known_of_deleter.len();
    assert!((1..24).contains(&unread), "{unread}");

    // The server answers about each of them only once.
    let commit = shared.revoke_plainly(MEMBER_GRP);
    assert_eq!(recipients(&commit).len(), 25);
    assert_eq!(shared.known_of_deleter.len(), 0);
}

fn person(at: u8) -> String {
    format!("55555555-5555-4555-8555-0000000000{at:02}")
}

impl SharedFolder {
    /// Asks for the deletion of a group by intent.
    fn delete_plainly(&mut self, group_id: &str) -> Value {
        let nothing_read = json!({
            "groupId": group_id,
        });
        self.groups.ask_plainly("deleteGroup", &nothing_read)
    }

    /// The server does not say anything about the group, and this device has forgotten it.
    fn forget_the_group(&self) {
        let forget =
            format!(r#"DELETE FROM "principal_policy_bundles" WHERE principal_id = '{GROUP_ID}';"#);
        run_sql(&self.groups.host, &forget);
    }
}

/// Only the directory changes, so the policy of the group is not needed.
#[test]
fn a_group_is_deleted_without_being_read() {
    let mut shared = signed_in();
    shared.forget_the_group();
    let asked = shared.delete_plainly(GROUP_ID);
    let change = shared.next_change(asked);
    let url = format!("/groups/{GROUP_ID}");
    assert!(change.url.ends_with(&url), "{}", change.url);
    let directory = &change.body["organizationPolicy"];
    let answer = json!({
        "deleted": true, "groupId": GROUP_ID, "organizationId": ORG_ID,
        "organizationPolicy": receipt(directory),
    });
    let Groups { host, state, .. } = &mut shared.groups;
    let done = deliver_json(host, state, change.id, 200, &answer);
    let data = &done["lastWorkflowResult"]["data"];
    assert_eq!(data["outcome"], "committed", "{done}");

    // Asked again, it finds no such group.
    let asked = shared.delete_plainly(GROUP_ID);
    let done = shared.finish(asked);
    assert_eq!(done["data"]["outcome"], "already_so", "{done}");
}

#[test]
fn a_group_that_somebody_else_deleted_first_is_gone() {
    let mut shared = signed_in();
    let asked = shared.delete_plainly(GROUP_ID);
    let change = shared.next_change(asked);
    // The other admin's deletion looks like this one, and so does their device.
    let elsewhere = signed_in().groups.host;
    cache_policy(&elsewhere, &change.body["organizationPolicy"]);
    let newer = policy_of(&elsewhere, ORG_ID);
    let _ = shared.known_of_deleter.insert(format!("/{ORG_ID}/"), newer);
    let next = shared.refuse(&change, 409, None);
    let done = shared.finish(next);
    assert_eq!(done["data"]["outcome"], "already_so", "{done}");
}

/// Somebody else has created a group in the meantime.
#[test]
fn a_deletion_starts_over_with_the_newer_directory() {
    let mut elsewhere = signed_in();
    elsewhere.add_unread_groups(1);
    let newer = policy_of(&elsewhere.groups.host, ORG_ID);
    let theirs = newer["currentState"]["stateHash"].clone();

    let mut shared = signed_in();
    let asked = shared.delete_plainly(GROUP_ID);
    let first = shared.next_change(asked);
    let _ = shared.known_of_deleter.insert(format!("/{ORG_ID}/"), newer);
    let next = shared.refuse(&first, 409, None);
    let second = shared.next_change(next);
    assert_ne!(second.id, first.id);
    assert_eq!(second.url, first.url);
    let mine = &second.body["organizationPolicy"]["state"];
    assert_eq!(mine["prevStateHash"], theirs);
}

/// The server refuses it without a code, such as while a folder is still shared with the
/// group. Nobody was faster, so it would refuse the next one as well.
#[test]
fn a_deletion_is_not_sent_again_if_nobody_was_faster() {
    let mut shared = signed_in();
    let asked = shared.delete_plainly(GROUP_ID);
    let change = shared.next_change(asked);
    let next = shared.refuse(&change, 409, None);
    let done = shared.finish(next);
    assert_eq!(done["data"]["outcome"], "initial_refusal", "{done}");
}

/// An organization cannot do without them.
#[test]
fn admins_and_members_are_not_deleted() {
    for group_id in [ADMIN_GRP, MEMBER_GRP] {
        let mut shared = signed_in();
        let asked = shared.delete_plainly(group_id);
        let done = shared.finish(asked);
        assert_eq!(done["ok"], false, "{done}");
    }
}

impl SharedFolder {
    /// There are `count` more groups, whose policies this device has not read. The server
    /// says once what they are.
    fn add_unread_groups(&mut self, count: u8) {
        let mut new = create(&[&self.groups.folder]);
        for at in 0..count {
            let id = format!("66666666-6666-4666-8666-0000000000{at:02}");
            new["groupId"] = json!(id);
            new["name"] = json!(format!("Team {at}"));
            let _ = self.groups.commit("createGroup", &new);
            let policy = policy_of(&self.groups.host, &id);
            let _ = self.known_of_deleter.insert(format!("/{id}/"), policy);
        }
        let forget =
            r#"DELETE FROM "principal_policy_bundles" WHERE principal_id LIKE '66666666-%';"#;
        run_sql(&self.groups.host, forget);
    }
}

/// Reading a group takes a request, and what a run has read is lost if it sends too many.
#[test]
fn a_change_in_an_organization_with_many_groups_takes_several_runs() {
    let mut shared = signed_in();
    shared.add_unread_groups(58);
    let mut unread = 58;
    // The first run stops at its limit. The second one has read too many to go on.
    for left in [1..58, 0..1] {
        let asked = shared
            .groups
            .ask_plainly("revokeGrant", &revoke_from(GROUP_ID, CONTAINER_ID));
        let done = shared.finish(asked);
        assert_eq!(done["data"]["outcome"], "continue", "{done}");
        assert!(shared.known_of_deleter.len() < unread);
        unread = shared.known_of_deleter.len();
        assert!(left.contains(&unread), "{unread}");
    }
    let commit = shared.revoke_plainly(GROUP_ID);
    assert_eq!(rewritten_by(&commit.body["groupPolicy"]), 1);
}

/// Another run would count its conflicts from zero.
#[test]
fn a_change_that_met_a_conflict_asks_for_no_other_run() {
    let mut elsewhere = signed_in();
    elsewhere.add_unread_groups(58);
    let theirs = policy_of(&elsewhere.groups.host, ORG_ID);

    let mut shared = signed_in();
    let change = shared.revoke_plainly(GROUP_ID);
    shared.known_of_deleter = elsewhere.known_of_deleter;
    let _ = shared
        .known_of_deleter
        .insert(format!("/{ORG_ID}/"), theirs);
    let next = shared.refuse(&change, 409, None);
    let done = shared.finish(next);
    assert_eq!(done["data"]["outcome"], "initial_refusal", "{done}");
    assert!(shared.known_of_deleter.len() < 58);
}
