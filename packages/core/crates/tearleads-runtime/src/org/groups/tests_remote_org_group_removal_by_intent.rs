//! A person leaves a group by a request that names the two, and the name by which the user
//! chose the group. The engine reads whoever stays.

use super::super::by_others::with_carol_and;
use super::super::names::metadata_folder;
use super::super::recipients::pin_identity;
use super::*;

/// The signed name of the group.
const NAME: &str = "Family Care";

/// What the page asks for. It has read nothing.
fn remove_from(group_id: &str, user_id: &str, chosen: &str) -> Value {
    json!({
        "groupId": group_id, "userId": user_id, "chosenGroupName": chosen,
    })
}

impl SharedFolder {
    /// Asks for a removal by intent, up to the change that the engine sends.
    fn remove_plainly(&mut self, group_id: &str, user_id: &str, chosen: &str) -> Change {
        let removal = remove_from(group_id, user_id, chosen);
        let asked = self.groups.ask_plainly("removeUserFromGroup", &removal);
        self.next_change(asked)
    }

    /// Asks for a removal by intent for which the engine sends nothing.
    fn remove_without_a_change(&mut self, removal: &Value) -> Value {
        let asked = self.groups.ask_plainly("removeUserFromGroup", removal);
        self.finish(asked)
    }
}

/// A group with Bob in it, on a device that has just signed in and not read his keys.
fn with_bob_in(group_id: &str) -> SharedFolder {
    let mut shared = SharedFolder::new();
    let mut joining = add_bob();
    joining["groupId"] = json!(group_id);
    let asked = shared.groups.ask("addUserToGroup", &joining);
    let commit = shared.next_change(asked);
    let [folder, _] = shared.states();
    let _ = shared.accept(&commit, &[&folder]);
    if rewritten_by(&commit.body["groupPolicy"]) > 0 {
        let _ = shared.change_folder(change_of(CONTAINER_ID, &commit, "groupPolicy"));
    }
    shared.groups.sign_in();
    shared
}

/// Bob was made an admin on the phone, and this device has not read his keys.
pub(super) fn with_bob_in_admins() -> SharedFolder {
    let mut joining = add_bob();
    joining["groupId"] = json!(ADMIN_GRP);
    let mut phone = SharedFolder::new();
    let asked = phone.groups.ask("addUserToGroup", &joining);
    let commit = phone.next_change(asked).body;
    let mut shared = signed_in();
    let host = &shared.groups.host;
    for name in ["memberPolicy", "groupPolicy", "organizationPolicy"] {
        cache_policy(host, &commit[name]);
    }
    let alice = live_actor(&shared.groups.fx.alice, ORG_ID);
    // The phone has shared this folder with him, in a state that this device has not seen.
    let forget = format!("DELETE FROM access_manifest_checkpoints WHERE object_id = '{FOLDER_ID}'");
    run_sql(host, &forget);
    shared.groups.folder = metadata_folder(host, &alice, &[]);
    shared
}

/// The server would have no answer about Bob, so a request about him ends the test.
#[test]
fn a_person_leaves_a_group_without_being_read() {
    // Bob is the only one in the group. Alice is in Members as well.
    for (group_id, chosen, left) in [
        (GROUP_ID, NAME, &[][..]),
        (MEMBER_GRP, "Members", &[USER_ID][..]),
    ] {
        let mut shared = with_bob_in(group_id);
        let commit = shared.remove_plainly(group_id, BOB_ID, chosen);
        assert_eq!(recipients(&commit), left, "{chosen}");
        let [folder, _] = shared.states();
        let _ = shared.accept(&commit, &[&folder]);
        assert_eq!(shared.incidents(), 0);

        // Asked again, it finds that he has left.
        let done = shared.remove_without_a_change(&remove_from(group_id, BOB_ID, chosen));
        assert_eq!(done["data"]["outcome"], "already_so", "{done}");
    }
}

/// Bob is no admin any more once he has left Admins, so nothing is wrapped for him there.
#[test]
fn an_admin_leaves_admins_without_being_read() {
    let mut shared = with_bob_in_admins();
    let commit = shared.remove_plainly(ADMIN_GRP, BOB_ID, "Admins");
    assert_eq!(recipients(&commit), [USER_ID]);
    assert_eq!(shared.incidents(), 0);
}

#[test]
fn whoever_stays_and_is_new_to_this_device_gets_the_new_key() {
    let bob = bobs_keys().group_member(BOB_ID, "member");
    let (mut shared, _) = with_carol_and(&[bob]);
    shared.groups.sign_in();
    let commit = shared.remove_plainly(MEMBER_GRP, BOB_ID, "Members");
    let given = recipients(&commit);
    assert!(given.contains(&CAROL_ID.to_owned()), "{given:?}");
    assert!(!given.contains(&BOB_ID.to_owned()), "{given:?}");
    assert_eq!(shared.known_of_deleter.len(), 0);
}

/// Bob is new in the organization, so he joins Members with the same change. Its new key goes
/// to Carol as well, whom this device has not read.
#[test]
fn whoever_is_in_members_gets_its_new_key_when_somebody_joins_a_group() {
    let (mut shared, _) = with_carol();
    shared.groups.sign_in();
    pin_identity(&shared.groups.host, BOB_ID, &shared.groups.fx.bob);
    shared.server_knows(BOB_ID, &bobs_keys());
    let asked = shared
        .groups
        .ask("addUserToGroup", &remove_from(GROUP_ID, BOB_ID, NAME));
    let commit = shared.next_change(asked);
    let given = commit.body["memberPolicy"]["memberEnvelopes"].to_string();
    for user_id in [USER_ID, BOB_ID, CAROL_ID] {
        assert!(given.contains(user_id), "{user_id}: {given}");
    }
    assert_eq!(recipients(&commit), [BOB_ID]);
}

#[test]
fn nobody_leaves_a_group_of_another_name() {
    for (group_id, chosen) in [(GROUP_ID, "Executives"), (MEMBER_GRP, "Admins")] {
        let mut shared = with_bob_in(group_id);
        let removal = remove_from(group_id, BOB_ID, chosen);
        let done = shared.remove_without_a_change(&removal);
        assert_eq!(done["data"]["outcome"], "other_group_name", "{done}");
        let storage = &mut HostStoragePort::new(&shared.groups.host);
        let [incident] = &list_security_incidents(storage, 10).unwrap()[..] else {
            panic!("one incident");
        };
        assert_eq!(incident.object_kind, "principal");
        assert_eq!(incident.object_id.as_deref(), Some(group_id));
    }
}

#[test]
fn a_removal_without_the_chosen_name_is_refused() {
    let mut shared = with_bob_in(GROUP_ID);
    let mut removal = remove_from(GROUP_ID, BOB_ID, NAME);
    removal["chosenGroupName"] = Value::Null;
    let done = shared.remove_without_a_change(&removal);
    assert_eq!(done["ok"], false, "{done}");
    assert_eq!(shared.incidents(), 0);
}

#[test]
fn a_removal_starts_over_when_somebody_else_was_faster() {
    let mut shared = with_bob_in(MEMBER_GRP);
    let first = shared.remove_plainly(MEMBER_GRP, BOB_ID, "Members");
    let next = shared.refuse(&first, 409, None);
    let second = shared.next_change(next);
    assert_ne!(second.id, first.id);
    assert_eq!(recipients(&second), [USER_ID]);
}

/// An `OrgWorkflow` group commit that verifies a folder directly through
/// `accept_container_projection` (without `FetchVerifiedProjectionStep`) must
/// propagate `SignedAccessSideEffects` through `finish_tape_workflow` to wake
/// parked refused moves and invalidate the `containers` and `sync-queues` slices.
#[test]
fn group_commit_accept_container_projection_wakes_refused_move() {
    use tearleads_client::repos::containers::{get_container, upsert_container};
    use tearleads_client::repos::intents::{
        LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
        upsert_local_intent,
    };

    let mut shared = SharedFolder::new();
    store_folder(&shared.groups.host, OTHER_ID, None, None);
    {
        let mut storage = HostStoragePort::new(&shared.groups.host);
        let mut ctr = get_container(&mut storage, CONTAINER_ID).unwrap().unwrap();
        "read".clone_into(&mut ctr.effective_access_level);
        upsert_container(&mut storage, &ctr).unwrap();
        upsert_local_intent(
            &mut storage,
            &LocalIntentRecord {
                id: "move-wake-1".to_owned(),
                lane: LocalIntentLane::ContainerMove,
                subject_id: CONTAINER_ID.to_owned(),
                intent_type: "container.move".to_owned(),
                local_id: None,
                source_container_id: Some(HOME_ID.to_owned()),
                target_container_id: OTHER_ID.to_owned(),
                replace_linked_containers: false,
                remote_container_id: None,
                remote_metadata_document_id: None,
                remote_metadata_access_state_hash: None,
                sync_status: LocalIntentSyncStatus::Denied,
                failure_code: Some("move_access_denied".to_owned()),
                last_error: Some("denied".to_owned()),
                last_attempted_at: Some(NOW_ISO.to_owned()),
                hold: LocalIntentHold::None,
                created_at: NOW_ISO.to_owned(),
                updated_at: NOW_ISO.to_owned(),
            },
        )
        .unwrap();
    }

    let asked = shared.groups.ask("addUserToGroup", &add_bob());
    let commit = shared.next_change(asked);
    let [folder, _] = shared.states();
    let (_, done) = shared.accept_with_step(&commit, &[&folder]);
    let has_slice = |key: &str| {
        done["effects"].as_array().into_iter().flatten().any(|e| {
            e["sliceKeys"]
                .as_array()
                .is_some_and(|ks| ks.iter().any(|k| k == key))
        })
    };
    assert!(has_slice("containers"), "missing containers slice: {done}");
    assert!(
        has_slice("sync-queues"),
        "missing sync-queues slice: {done}"
    );
    assert_ne!(
        done["activeHttpRequestIds"],
        json!([]),
        "accept_container_projection wake must schedule local intents replay: {done}"
    );
    let mut storage = HostStoragePort::new(&shared.groups.host);
    assert_eq!(
        get_container(&mut storage, CONTAINER_ID)
            .unwrap()
            .unwrap()
            .effective_access_level,
        "admin"
    );
    assert_eq!(
        tearleads_client::repos::intent_ops::get_local_intent(
            &mut storage,
            LocalIntentLane::ContainerMove,
            CONTAINER_ID,
        )
        .unwrap()
        .unwrap()
        .sync_status,
        LocalIntentSyncStatus::Pending
    );
}
