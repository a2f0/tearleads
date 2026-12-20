//! A group belongs to the one organization that this device verified it for.

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};

use super::super::names::cached_group;
use super::*;

/// Changes what this device has recorded.
fn record(host: &NativeCallbackHost, sql: &str, values: [&str; 2]) {
    let _ = HostStoragePort::new(host)
        .exec(&SqlQuery {
            sql: sql.to_owned(),
            bindings: values.map(|it| SqlValue::Text(it.to_owned())).into(),
        })
        .unwrap();
}

fn record_owner(host: &NativeCallbackHost, organization_id: &str) {
    let sql = "UPDATE principal_policy_checkpoints SET organization_id = ?1 \
               WHERE principal_id = ?2";
    record(host, sql, [organization_id, GROUP_ID]);
}

/// Alice signs in on a new device, opens a folder and shares it with Bob. The
/// answer to the query has nothing about the group that the folder names.
#[test]
fn a_new_device_shares_a_folder_of_a_group_that_it_has_not_read() {
    let elsewhere = Shared::new();
    let mut groups = Groups::live();
    pin_identity(&groups.host, USER_ID, &groups.fx.alice);
    let query = json!({ "containerIds": [CONTAINER_ID] });
    let asked = call_ok(
        &groups.host,
        &mut groups.state,
        "syncQueryContainerProjections",
        &query,
    );
    let (id, _, url, _) = first_http(&asked);
    assert!(url.ends_with("/writer-projections/query"), "{url}");
    let answer = served(&elsewhere.projection);
    let found = deliver_json(&groups.host, &mut groups.state, id, 200, &answer);
    let folder = &found["lastWorkflowResult"]["results"][0]["projection"];
    assert_eq!(folder["containerId"], CONTAINER_ID, "{found}");

    let with_bob =
        json!({ "recipient": { "kind": "user", "userId": BOB_ID, "accessLevel": "read" } });
    let next = groups.ask_container("share", folder, &with_bob);
    assert_ne!(next["effects"], json!([]), "{next}");
    let (_, _, url, _) = first_http(&next);
    assert!(url.ends_with("/share"), "{url}");
}

/// The page leaves out whoever only a folder below is shared with.
#[test]
fn people_whom_the_page_left_out_come_from_the_lane() {
    let mut shared = Shared::new();
    let projection = shared.projection.clone();
    let change = json!({ "claimToken": "0123456789abcdef", "userTargets": [] });
    let asked = shared.groups.ask_container("rekey", &projection, &change);
    assert!(first_http(&asked).2.ends_with("/rekey"));
}

/// More than `MAX_ROUNDS_OF_UNREAD` (4) omitted direct-share recipients across separate
/// folders are aggregated in a single `PeopleUnread` batch.
#[test]
fn five_omitted_people_across_subfolders_are_collected_at_once() {
    use tearleads_engine::sync::SyncError;
    use tearleads_engine::sync::mutations::check_unread_people_of_folders;
    use tearleads_engine::sync::recipient_checkpoints::RecipientCheckpoints;

    let groups = Groups::new();
    let actor = live_actor(&groups.fx.alice, ORG_ID);
    let ids = ["u-o1", "u-o2", "u-o3", "u-o4", "u-o5"];
    let folders: Vec<Value> = ids
        .iter()
        .enumerate()
        .map(|(i, uid)| {
            let target = LiveActor::new(0x40 + u8::try_from(i).unwrap(), ORG_ID, uid, "d").target;
            let recipient = ContainerShareRecipient::User {
                target: &target,
                access_level: "read",
            };
            groups.shared_to(&recipient, &actor)
        })
        .collect();
    let checkpoints = RecipientCheckpoints::load(&mut HostStoragePort::new(&groups.host)).unwrap();
    let targets = tearleads_core::canonical::StringMap::from([(USER_ID.to_owned(), actor.target)]);
    let err =
        check_unread_people_of_folders(&folders, USER_ID, &targets, &checkpoints).unwrap_err();
    let SyncError::PeopleUnread(people) = err else {
        panic!("expected PeopleUnread, got {err:?}");
    };
    assert_eq!(people.len(), 5, "{people:?}");
    for uid in ids {
        assert!(people.contains_key(uid), "missing {uid} in {people:?}");
    }
}

/// The device may have verified the group for another organization first. Then the
/// container that names it is not taken, and the change is not sent.
#[test]
fn a_group_change_gives_no_key_to_a_group_of_another_organization() {
    for (owner, is_sent) in [(ORG_ID, true), (BOB_ID, false)] {
        let mut shared = Shared::new();
        let container = served(&shared.projection);
        record_owner(&shared.groups.host, owner);
        let grant = json!({
            "groupId": MEMBER_GRP, "containerId": CONTAINER_ID, "accessLevel": "read",
        });
        let asked = shared.groups.ask("setGrant", &grant);
        let next = shared.serve(&container, &asked);
        if is_sent {
            let (_, _, url, _) = first_http(&next);
            assert!(url.ends_with("/policy-commit"), "{url}");
        } else {
            let error = next["lastWorkflowResult"]["error"].as_str().unwrap();
            let reason = format!("group {GROUP_ID} was not verified as one of");
            assert!(error.contains(&reason), "{error}");
            assert_eq!(next["effects"], json!([]));
        }
    }
}

impl Groups {
    /// Another device has added Bob and Alice to the group, and shared the container
    /// with it. Returns the container as the server answers a request for it.
    fn with_members_and_a_container(&mut self) -> Value {
        let _ = self.create();
        let _ = self.commit("addUserToGroup", &add_bob());
        let add_alice = self.fx.alice.as_new_member(USER_ID);
        let _ = self.commit("addUserToGroup", &add_alice);
        let (id, _, _, body) = first_http(&self.ask_for_grant());
        let refused = json!({ "error": "kept what it was sent", "code": "forbidden" });
        let _ = deliver_json(&self.host, &mut self.state, id, 403, &refused);
        for policy in ["groupPolicy", "organizationPolicy"] {
            cache_policy(&self.host, &body[policy]);
        }
        let directory = compute_authored_policy_head(&body["organizationPolicy"]);
        self.directory_hash = directory.unwrap().state_hash;
        let actor = live_actor(&self.fx.alice, ORG_ID);
        served(&self.shared_with(&cached_group(&self.host, GROUP_ID), &actor))
    }
}

/// When Alice leaves the group, it and its container get a new key each. The group's
/// goes only to the identity that its policy names for Bob, who stays, and the
/// container's only to a group of the organization. Neither check stands in for the
/// other.
#[test]
fn a_removal_checks_the_members_and_the_owner_of_the_group() {
    for (is_member_known, is_owner_known) in [(true, true), (false, true), (true, false)] {
        let mut groups = Groups::new();
        let container = groups.with_members_and_a_container();
        let before = cached_group(&groups.host, GROUP_ID);
        if !is_member_known {
            let another = encode_canonical_base64(&groups.fx.alice.encap_key);
            let sql = "UPDATE trusted_user_identity_pins SET encapsulation_public_key = ?1 \
                       WHERE user_id = ?2";
            record(&groups.host, sql, [&another, BOB_ID]);
        }
        if !is_owner_known {
            record_owner(&groups.host, BOB_ID);
        }

        let mut step = groups.ask("removeUserFromGroup", &json!({ "userId": USER_ID }));
        if is_member_known {
            let (id, _, url, _) = first_http(&step);
            assert!(url.ends_with("/writer-projections/query"), "{url}");
            step = deliver_json(&groups.host, &mut groups.state, id, 200, &container);
        }
        if is_member_known && is_owner_known {
            let (_, _, url, commit) = first_http(&step);
            assert!(url.ends_with("/policy-commit"), "{url}");
            let policy = &commit["groupPolicy"];
            assert_eq!(policy["state"]["keyEpoch"], before.key_epoch + 1);
            let envelopes = policy["memberEnvelopes"].as_array().unwrap();
            let given = envelopes.iter().map(|envelope| &envelope["userId"]);
            assert_eq!(given.collect::<Vec<_>>(), [BOB_ID]);
            let rewritten = policy["containerMutations"].as_array().unwrap();
            assert_eq!(rewritten.len(), 1);
            assert_eq!(rewritten[0]["body"]["eventType"], "container.rekey");
            continue;
        }
        let reason = if is_member_known {
            format!("group {GROUP_ID} was not verified as one of")
        } else {
            format!("the keys held for user {BOB_ID} are not the ones")
        };
        let error = step["lastWorkflowResult"]["error"].as_str().unwrap();
        assert!(error.contains(&reason), "{error}");
        assert_eq!(step["effects"], json!([]), "{step}");
    }
}
