//! A deleted folder of whose deleter this device knows little: it has not met them, or it
//! cannot tell whether they are still an admin there. It reads what it can in the middle of
//! the change, which starts over after each answer.

use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};
use tearleads_engine::sync::mutations::{ContainerShareRecipient, ancestor_projection};

use super::returned::below::{deletion_proof, folder_in};
use super::returned::change_of;
use super::*;

pub(super) const CAROL_ID: &str = "77777777-7777-4777-8777-777777777777";

impl SharedFolder {
    /// The root folder has changed since the folder in it was deleted. This device has
    /// verified that, but the server does not show it the root any more. So it cannot tell
    /// whether whoever deleted the folder is still an admin there.
    pub(super) fn close_home(&mut self) {
        let mut carol = live_actor(&gen_keys(0xC1), ORG_ID).target;
        CAROL_ID.clone_into(&mut carol.user_id);
        let as_reader = ContainerShareRecipient::User {
            target: &carol,
            access_level: "read",
        };
        let _ = self.share_home(&as_reader);
    }

    /// The root folder was shared after the folder in it was deleted, and this device has
    /// verified that. Returns the root folder as it is now.
    fn share_home(&mut self, recipient: &ContainerShareRecipient<'_>) -> Value {
        let alice = live_actor(&self.groups.fx.alice, ORG_ID);
        let before = ancestor_projection(&self.folder, 0).unwrap();
        let now = self.groups.shared_further(&before, recipient, &alice);
        let newest = &now["path"][0];
        let pin = AccessManifestCheckpoint {
            object_kind: "container".to_owned(),
            organization_id: ORG_ID.to_owned(),
            object_id: HOME_ID.to_owned(),
            epoch: newest["state"]["epoch"].as_i64().unwrap(),
            manifest_hash: newest["manifestHash"].as_str().unwrap().to_owned(),
            updated_at: NOW_ISO.to_owned(),
        };
        let mut storage = HostStoragePort::new(&self.groups.host);
        let _ = advance_access_manifest_checkpoint(&mut storage, &pin).unwrap();
        for folder in [Some(&mut self.folder), self.below.as_mut()]
            .into_iter()
            .flatten()
        {
            *folder = rebase_container_writer_projection(folder, &now).unwrap();
        }
        self.home_before = Some(before);
        now
    }
}

/// The groups that Alice made on her phone, with `colleagues` in Members. Only the phone has
/// met them, each by the ID and as the holder of the keys that are given.
pub(super) fn made_on_the_phone(
    colleagues: &[GroupMember],
    known_as: &[(&str, &TestKeys)],
) -> Groups {
    let phone = setup_sync(true).0;
    for (user_id, keys) in known_as {
        keys.verify_as(&phone, user_id);
    }
    let fx = fixture_with(&phone, colleagues);
    let (host, state) = setup_sync(true);
    fx.alice.verify_as(&host, USER_ID);
    fx.bob.verify_as(&host, BOB_ID);
    Groups::with(host, state, fx)
}

/// Carol is in the organization, and this device has not met her. Also returns the keys that
/// she signs and reads with.
pub(super) fn with_carol() -> (SharedFolder, TestKeys) {
    with_carol_and(&[])
}

/// The same with `others` in the organization, too.
pub(super) fn with_carol_and(others: &[GroupMember]) -> (SharedFolder, TestKeys) {
    // She signs with one key, and what is sealed for her opens with that of her device.
    let (mut root, device) = (gen_keys(0xC1), gen_keys(0xC9));
    let (devices, device_hash) = root.first_device(CAROL_ID, device.epoch_secret[0]);
    let identity = root.identity(CAROL_ID);
    root.device_hash.clone_from(&device_hash);
    let keys = TestKeys {
        verify_key: root.verify_key.clone(),
        sign_key: root.sign_key.clone(),
        signing_fp: root.signing_fp.clone(),
        device_hash,
        ..device
    };
    let (entry, _) = root.group_member(CAROL_ID, "member");
    let (_, target) = keys.group_member(CAROL_ID, "member");
    let mut listed = vec![(entry, target)];
    listed.extend_from_slice(others);
    let groups = made_on_the_phone(&listed, &[(CAROL_ID, &root)]);
    let mut shared = SharedFolder::of(groups);
    shared.known_of_deleter = BTreeMap::from([
        (format!("/auth/user-identity/{CAROL_ID}"), identity),
        (format!("/auth/device-states/{CAROL_ID}"), devices),
    ]);
    (shared, keys)
}

/// Carol was made an admin of the folder, and has deleted it.
fn deleted_by_carol() -> SharedFolder {
    let (mut shared, keys) = with_carol();
    let mut carol = live_actor(&keys, ORG_ID);
    CAROL_ID.clone_into(&mut carol.author.signer_user_id);
    CAROL_ID.clone_into(&mut carol.target.user_id);
    let as_admin = ContainerShareRecipient::User {
        target: &carol.target,
        access_level: "admin",
    };
    let alice = live_actor(&shared.groups.fx.alice, ORG_ID);
    let folder = shared
        .groups
        .shared_further(&shared.folder, &as_admin, &alice);
    shared.folder = folder;
    shared.deleter = carol;
    shared.refusal = GONE;
    shared
}

#[test]
fn the_admin_who_deleted_the_folder_may_be_new_to_this_device() {
    for is_kept in [false, true] {
        let mut shared = deleted_by_carol();
        if is_kept {
            shared.close_home();
        }
        // Alice is in Members already. To let anybody else in, she would need Carol's key.
        let herself = shared.groups.fx.alice.as_new_member(USER_ID);
        let asked = shared.groups.ask("addUserToGroup", &herself);
        let change = shared.next_change(asked);
        let policy = &shared.accept(&change, &[])["groupPolicy"];
        assert_eq!(rewritten_by(policy), 0);
        let grants = policy["grants"].as_array().unwrap();
        assert_eq!(grants.len(), usize::from(is_kept), "{grants:?}");
        // Each was read, and only once.
        assert_eq!(shared.known_of_deleter.len(), 0);
        assert_eq!(shared.incidents(), 0);

        // The next change knows her. If it asked again, the server would have no answer.
        let herself = json!({ "userId": USER_ID });
        let asked = shared.groups.ask("removeUserFromGroup", &herself);
        let _ = shared.next_change(asked);
    }
}

#[test]
fn a_grant_stays_if_nothing_shows_that_the_deleter_is_still_an_admin() {
    let mut shared = SharedFolder::new();
    shared.close_home();
    let joined = shared.commit_without_the_folder("addUserToGroup", &add_bob());
    let left = shared.commit_without_the_folder("removeUserFromGroup", &remove_bob());
    assert_eq!(left, joined + 1);
    let notices = shared.notices();
    assert_eq!(notices.len(), 1);
    assert!(notices[0].contains("\u{201c}Taxes\u{201d}"), "{notices:?}");
    assert_eq!(shared.incidents(), 0);
}

/// The device reads the root folder in the middle of the change, when the new state of the
/// group is signed and not sent. The folder names the state before.
#[test]
fn the_folder_above_may_name_the_group_that_gets_the_new_key() {
    let mut shared = SharedFolder::new();
    let group = cached_group(&shared.groups.host, GROUP_ID);
    let home = shared.share_home(&ContainerShareRecipient::Group {
        policy: &group,
        access_level: "read",
    });
    shared.home_now = Some(home);
    shared.refusal = GONE;
    let asked = shared.groups.ask("addUserToGroup", &add_bob());
    let commit = shared.next_change(asked);
    let sent = shared.accept(&commit, &[]);
    assert_eq!(sent["groupPolicy"]["grants"], json!([]));
    assert_eq!(shared.incidents(), 0);
}

/// The group has given up the grant, so only the folder itself still names the group.
#[test]
fn a_folder_that_is_back_can_be_taken_away_without_a_grant_in_the_policy() {
    let mut shared = SharedFolder::new();
    let _ = shared.commit_without_the_folder("addUserToGroup", &add_bob());
    let revoke = |id| json!({ "containerId": id });
    let asked = shared.groups.ask("revokeGrant", &revoke(CONTAINER_ID));
    let commit = shared.next_change(asked);
    assert!(commit.url.ends_with("/policy-commit"), "{}", commit.url);
    let policy = &commit.body["groupPolicy"];
    assert_eq!(policy["grants"], json!([]));
    assert_eq!(rewritten_by(policy), 1);
    let change = &policy["containerMutations"][0]["event"];
    assert_eq!(change["objectId"], CONTAINER_ID);
    assert_eq!(change["eventType"], "container.revoke");
}

/// Bob joins Members in the change that gives the group its new key. Only the policy of the
/// group is signed again.
#[test]
fn members_keeps_its_grant_while_somebody_joins_it() {
    for is_in_group in [true, false] {
        let mut shared = SharedFolder::new();
        let mut changes = vec![("setGrant", MEMBER_GRP)];
        if !is_in_group {
            changes.push(("revokeGrant", GROUP_ID));
        }
        for (operation, group) in changes {
            let grant = json!({
                "groupId": group, "containerId": CONTAINER_ID, "accessLevel": "read",
            });
            let asked = shared.groups.ask(operation, &grant);
            let commit = shared.next_change(asked);
            let [before, _] = shared.states();
            let _ = shared.accept(&commit, &[&before]);
            let _ = shared.change_folder(change_of(CONTAINER_ID, &commit, "groupPolicy"));
        }
        shared.refusal = GONE;
        let asked = shared.groups.ask("addUserToGroup", &add_bob());
        let commit = shared.next_change(asked);
        let sent = shared.accept(&commit, &[]);
        assert_eq!(sent["groupPolicy"]["grants"], json!([]), "{is_in_group}");
        let kept = json!([{ "containerId": CONTAINER_ID, "accessLevel": "read" }]);
        assert_eq!(sent["memberPolicy"]["grants"], kept, "{is_in_group}");
        assert_eq!(shared.incidents(), 0);
    }
}

/// The answer to a commit can be lost. The next attempt only learns that it stands.
#[test]
fn a_commit_that_was_only_recovered_reports_its_folders_as_well() {
    let mut shared = SharedFolder::new();
    shared.close_home();
    shared.refusal = GONE;
    // Adding the first person makes a new key. Alice made the group as an admin of the
    // organization and is not in it, so she cannot open its key to hand it to Bob.
    let asked = shared.groups.ask("addUserToGroup", &add_bob());
    let commit = shared.next_change(asked);
    let lost = json!({ "error": "unavailable" });
    let Groups { host, state, .. } = &mut shared.groups;
    let unknown = deliver_json(host, state, commit.id, 503, &lost);
    let outcome = &unknown["lastWorkflowResult"]["data"]["outcome"];
    assert_eq!(outcome, "outcome_unknown", "{unknown}");
    assert_eq!(shared.notices(), [""; 0]);
    let shown = shared.revision("explorer");

    let key = encode_canonical_base64(&shared.groups.fx.alice.verify_key);
    let recover = json!({ "signingPublicKeyBase64": key });
    let asked = shared.groups.ask("policyJournalRecover", &recover);
    let (id, _, _, again) = first_http(&asked);
    assert_eq!(again, commit.body);
    let mut answer = json!({});
    for name in ["organizationPolicy", "memberPolicy", "groupPolicy"] {
        answer[name] = receipt(&again[name]);
    }
    let Groups { host, state, .. } = &mut shared.groups;
    let done = deliver_json(host, state, id, 200, &answer);
    let outcome = &done["lastWorkflowResult"]["data"]["outcome"];
    assert_eq!(outcome, "recovered", "{done}");
    assert_eq!(shared.notices().len(), 1);
    assert_ne!(shared.revision("explorer"), shown);
}

/// Members has two grants: `BELOW_ID` (inside returned `CONTAINER_ID`, whose key Bob
/// still holds) and `SECOND_ID` (a sibling under `HOME_ID`). Removing Bob from Members
/// therefore has to renew `CONTAINER_ID` via `/rekey` and re-read Members's folders.
fn with_returned_and_second_folder() -> (SharedFolder, LiveActor) {
    let mut shared = SharedFolder::new();
    shared.commit_with_the_folder("addUserToGroup", &add_bob());
    let alice = live_actor(&shared.groups.fx.alice, ORG_ID);
    shared.below = Some(shared.make_folder_below(&alice));
    shared.share_the_folder_below();
    let home = shared.groups.home.as_ref().unwrap();
    shared.second = Some(folder_in(
        &shared.groups.host,
        (HOME_ID, home),
        SECOND_ID,
        &alice,
    ));
    let grant_second = json!({
        "groupId": MEMBER_GRP, "containerId": SECOND_ID, "accessLevel": "read",
    });
    let asked = shared.groups.ask("setGrant", &grant_second);
    let commit = shared.next_change(asked);
    let below_state = shared.state_below();
    let second_state = shared.second.as_ref().unwrap()["path"][LEVEL]["state"].clone();
    let _ = shared.accept(&commit, &[&below_state, &second_state]);
    let _ = shared.change_folder(change_of(BELOW_ID, &commit, "groupPolicy"));
    let _ = shared.change_folder(change_of(SECOND_ID, &commit, "groupPolicy"));
    // Bob leaves `GROUP_ID` while `CONTAINER_ID` is left out, so `CONTAINER_ID` keeps
    // Bob's old key; `HOME_ID` stays at v1.
    let below = shared.below.take();
    let _ = shared.commit_without_the_folder("removeUserFromGroup", &remove_bob());
    shared.below = below;
    (shared, alice)
}

/// Asserts that only the expected rollback incident for returned ancestor [`CONTAINER_ID`]
/// was recorded (and no incident for any deletion proof).
fn assert_only_returned_ancestor_incident(shared: &SharedFolder) {
    let mut storage = HostStoragePort::new(&shared.groups.host);
    let incidents = list_security_incidents(&mut storage, 10).unwrap();
    assert_eq!(incidents.len(), 1, "{incidents:?}");
    assert_eq!(incidents[0].object_id.as_deref(), Some(CONTAINER_ID));
    assert_eq!(incidents[0].code, "rollback");
}

/// One key change can both renew a returned ancestor (`/rekey`) and drop the grant of a
/// deleted folder via `SignAgain` without renewing the ancestor a second time.
#[test]
fn one_change_renews_a_returned_folder_and_drops_a_deleted_grant() {
    let (mut shared, alice) = with_returned_and_second_folder();
    let second = shared.second.as_ref().unwrap().clone();
    shared.second_deleted = Some(deletion_proof(&shared.groups.host, &second, &alice));

    let asked = shared.groups.ask(
        "removeUserFromGroup",
        &json!({ "groupId": MEMBER_GRP, "userId": BOB_ID }),
    );
    let rekey = shared.next_change(asked);
    assert!(
        rekey.url.ends_with(&format!("/{CONTAINER_ID}/rekey")),
        "{}",
        rekey.url
    );
    let commit = shared.take_new_key(&rekey);
    assert!(commit.url.ends_with("/policy-commit"), "{}", commit.url);
    let state = shared.state_below();
    let sent = shared.accept(&commit, &[&state]);
    assert_eq!(
        sent["groupPolicy"]["grants"],
        json!([{ "containerId": BELOW_ID, "accessLevel": "read" }])
    );
    assert_eq!(rewritten_by(&sent["groupPolicy"]), 1);
    assert_eq!(shared.notices(), [""; 0]);
    assert_only_returned_ancestor_incident(&shared);
}

/// A folder that was live on the first read of a change can be deleted before the second
/// read that follows an ancestor renewal; the change drops its grant cleanly.
#[test]
fn a_folder_deleted_between_two_reads_of_the_same_change() {
    let (mut shared, alice) = with_returned_and_second_folder();
    let second = shared.second.as_ref().unwrap().clone();
    let asked = shared.groups.ask(
        "removeUserFromGroup",
        &json!({ "groupId": MEMBER_GRP, "userId": BOB_ID }),
    );
    let rekey = shared.next_change(asked);
    assert!(
        rekey.url.ends_with(&format!("/{CONTAINER_ID}/rekey")),
        "{}",
        rekey.url
    );

    // `SECOND_ID` is deleted after read 1, before read 2 runs after the `/rekey` ack.
    shared.second_deleted = Some(deletion_proof(&shared.groups.host, &second, &alice));
    let commit = shared.take_new_key(&rekey);
    assert!(commit.url.ends_with("/policy-commit"), "{}", commit.url);
    let state = shared.state_below();
    let sent = shared.accept(&commit, &[&state]);
    assert_eq!(
        sent["groupPolicy"]["grants"],
        json!([{ "containerId": BELOW_ID, "accessLevel": "read" }])
    );
    assert_eq!(rewritten_by(&sent["groupPolicy"]), 1);
    assert_eq!(shared.notices(), [""; 0]);
    assert_only_returned_ancestor_incident(&shared);
}

/// A folder above (`HOME_ID`) changes between read 1 and read 2, while `SECOND_ID` is
/// deleted citing `HOME_ID` v1. Read 2 verifies `HOME_ID` v2 on `BELOW_ID`'s path first,
/// so `SECOND_ID`'s proof checks `HOME_ID` v2: keeping the grant (with a notice) when
/// `HOME_ID` v2 is unreadable, and dropping it when `HOME_ID` v2 confirms standing.
#[test]
fn a_folder_above_changed_between_two_reads_of_the_same_change() {
    for shows_home in [false, true] {
        let (mut shared, alice) = with_returned_and_second_folder();
        let second = shared.second.as_ref().unwrap().clone();
        let asked = shared.groups.ask(
            "removeUserFromGroup",
            &json!({ "groupId": MEMBER_GRP, "userId": BOB_ID }),
        );
        let rekey = shared.next_change(asked);
        assert!(
            rekey.url.ends_with(&format!("/{CONTAINER_ID}/rekey")),
            "{}",
            rekey.url
        );

        // Between read 1 and read 2, `HOME_ID` advances to v2 (learned via `BELOW_ID` on
        // read 2, not pre-pinned locally) and `SECOND_ID` is deleted citing `HOME_ID` v1.
        let mut carol = live_actor(&gen_keys(0xC1), ORG_ID).target;
        CAROL_ID.clone_into(&mut carol.user_id);
        let home_v1 = ancestor_projection(&shared.folder, 0).unwrap();
        let home_v2 = shared.groups.shared_further(
            &home_v1,
            &ContainerShareRecipient::User {
                target: &carol,
                access_level: "read",
            },
            &alice,
        );
        let ack = shared.change_folder(&rekey.body);
        shared.below = Some(
            rebase_container_writer_projection(shared.below.as_ref().unwrap(), &home_v2).unwrap(),
        );
        shared.home_now = shows_home.then_some(home_v2);
        shared.second_deleted = Some(deletion_proof(&shared.groups.host, &second, &alice));
        let Groups { host, state, .. } = &mut shared.groups;
        let step = deliver_json(host, state, rekey.id, 200, &ack);
        let commit = shared.next_change(step);
        assert!(commit.url.ends_with("/policy-commit"), "{}", commit.url);
        let state = shared.state_below();
        let sent = shared.accept(&commit, &[&state]);
        let grants = sent["groupPolicy"]["grants"].as_array().unwrap();
        let has_second = grants.iter().any(|g| g["containerId"] == SECOND_ID);
        assert_eq!(
            has_second, !shows_home,
            "shows_home={shows_home}: {grants:?}"
        );
        assert_eq!(shared.notices().len(), usize::from(!shows_home));
        assert_only_returned_ancestor_incident(&shared);
    }
}
