//! A deleted folder of whose deleter this device knows little: it has not met them, or it
//! cannot tell whether they are still an admin there. It reads what it can in the middle of
//! the change, which starts over after each answer.

use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};
use tearleads_engine::sync::mutations::{ContainerShareRecipient, ancestor_projection};

use super::returned::change_of;
use super::*;

const CAROL_ID: &str = "77777777-7777-4777-8777-777777777777";

impl SharedFolder {
    /// The root folder has changed since the folder in it was deleted. This device has
    /// verified that, but the server does not show it the root any more. So it cannot tell
    /// whether whoever deleted the folder is still an admin there.
    pub(super) fn close_home(&mut self) {
        let alice = live_actor(&self.groups.fx.alice, ORG_ID);
        let mut carol = live_actor(&gen_keys(0xC1), ORG_ID).target;
        CAROL_ID.clone_into(&mut carol.user_id);
        let as_reader = ContainerShareRecipient::User {
            target: &carol,
            access_level: "read",
        };
        let before = ancestor_projection(&self.folder, 0).unwrap();
        let now = self.groups.shared_further(&before, &as_reader, &alice);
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
    }
}

/// Carol was made an admin of the folder, and has deleted it.
fn deleted_by_carol() -> SharedFolder {
    let mut shared = SharedFolder::new();
    // She signs with one key, and what is sealed for her opens with that of her device.
    let (root, device) = (gen_keys(0xC1), gen_keys(0xC9));
    let (devices, device_hash) = root.first_device(CAROL_ID, device.epoch_secret[0]);
    let identity = root.identity(CAROL_ID);
    let keys = TestKeys {
        verify_key: root.verify_key,
        sign_key: root.sign_key,
        signing_fp: root.signing_fp,
        device_hash,
        ..device
    };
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
    shared.known_of_deleter = BTreeMap::from([
        (format!("/auth/user-identity/{CAROL_ID}"), identity),
        (format!("/auth/device-states/{CAROL_ID}"), devices),
    ]);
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
        let asked = shared.groups.ask("addUserToGroup", &add_bob());
        let change = shared.next_change(asked);
        let policy = &shared.accept(&change, &[])["groupPolicy"];
        assert_eq!(rewritten_by(policy), 0);
        let grants = policy["grants"].as_array().unwrap();
        assert_eq!(grants.len(), usize::from(is_kept), "{grants:?}");
        // Each was read, and only once.
        assert_eq!(shared.known_of_deleter.len(), 0);
        assert_eq!(shared.incidents(), 0);

        // The next change knows her. If it asked again, the server would have no answer.
        let asked = shared.groups.ask("removeUserFromGroup", &remove_bob());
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

#[test]
fn a_folder_that_the_group_never_had_cannot_be_taken_away() {
    let mut shared = SharedFolder::new();
    let mut step = shared
        .groups
        .ask("revokeGrant", &json!({ "containerId": OTHER_ID }));
    while step["activeHttpRequestIds"] != json!([]) {
        let (id, _, url, body) = first_http(&step);
        assert!(url.ends_with("/writer-projections/query"), "{url}");
        let answer = shared.read(&body["containerIds"]);
        let Groups { host, state, .. } = &mut shared.groups;
        step = deliver_json(host, state, id, 200, &answer);
    }
    let result = &step["lastWorkflowResult"];
    assert_eq!(result["ok"], false, "{result}");
    let error = result["error"].as_str().unwrap();
    assert!(
        error.contains("cannot revoke missing group grant"),
        "{error}"
    );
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
