//! A group gets a folder by a request that names the two, and the name by which the user
//! chose the group.

use super::*;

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

/// The list of the server can call a group whatever it wants, and so can whoever made it.
#[test]
fn a_group_that_is_only_called_admins_gets_nothing() {
    for name in ["Admins", "ADMINS", "members"] {
        let mut shared = signed_in();
        let mut create = create(&[&shared.groups.folder]);
        create["groupId"] = json!(FALSE_ADMINS);
        create["name"] = json!(name);
        let (id, _, _, body) = first_http(&shared.groups.ask("createGroup", &create));
        let kept = json!({ "error": "kept what it was sent", "code": "forbidden" });
        let Groups { host, state, .. } = &mut shared.groups;
        let _ = deliver_json(host, state, id, 403, &kept);
        cache_policy(host, &body["initialGroupPolicy"]);
        cache_policy(host, &body["organizationPolicy"]);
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
