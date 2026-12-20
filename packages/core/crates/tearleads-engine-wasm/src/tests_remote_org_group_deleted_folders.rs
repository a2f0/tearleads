//! A folder that was deleted does not stop a change of the group it was shared with.
//! Deleting it is no signed event, so the group's policy grants it for good.

use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::local_sync_notices::list_local_sync_notices;

use super::names::cached_group;
use super::recipients::served;
use super::*;

/// Another folder of Alice's.
const OTHER_ID: &str = "99999999-9999-4999-8999-999999999999";

/// A group that Alice shared a folder with. This device knows the folder by name.
struct SharedFolder {
    groups: Groups,
    /// The folder as it was shared, with the first key of the group.
    folder: Value,
}

impl SharedFolder {
    fn new() -> Self {
        let mut groups = Groups::new();
        // Another device commits what this one would have sent.
        let (id, commit, _) = ask_for_grant(&mut groups);
        let refused = json!({ "error": "kept what it was sent", "code": "forbidden" });
        let _ = deliver_json(&groups.host, &mut groups.state, id, 403, &refused);
        cache_policy(&groups.host, &commit["groupPolicy"]);
        let actor = live_actor(&groups.fx.alice, ORG_ID);
        let folder = groups.shared_with(&cached_group(&groups.host, GROUP_ID), &actor);
        let mut storage = HostStoragePort::new(&groups.host);
        let row = ContainerRecord {
            id: CONTAINER_ID.to_owned(),
            organization_id: ORG_ID.to_owned(),
            parent_id: None,
            metadata_document_id: Some("metadata".to_owned()),
            system_slot: None,
            display_name: Some("Taxes".to_owned()),
            icon: None,
            effective_access_level: "admin".to_owned(),
            root_lane_member: false,
            local_created_at: NOW_ISO.to_owned(),
            local_updated_at: NOW_ISO.to_owned(),
            server_created_at: Some(NOW_ISO.to_owned()),
            server_updated_at: Some(NOW_ISO.to_owned()),
        };
        upsert_container(&mut storage, &row).unwrap();
        let mut shared = Self { groups, folder };
        shared.follow(&commit);
        shared
    }

    /// The page reloads the directory before its next change.
    fn follow(&mut self, commit: &Value) {
        let directory = &commit["organizationPolicy"];
        cache_policy(&self.groups.host, directory);
        let head = compute_authored_policy_head(directory).unwrap();
        self.groups.directory_hash = head.state_hash;
    }

    /// Asks for a change of the group. The server answers `answer` when the engine
    /// reads the folder.
    fn ask(&mut self, operation: &str, change: &Value, answer: &Value) -> Value {
        let asked = self.groups.ask(operation, change);
        let (id, _, url, body) = first_http(&asked);
        assert!(url.ends_with("/writer-projections/query"), "{url}");
        assert_eq!(body["containerIds"], json!([CONTAINER_ID]));
        deliver_json(&self.groups.host, &mut self.groups.state, id, 200, answer)
    }

    /// Commits a change of the group while the server says that the folder is gone.
    /// Returns the epoch of the group's key.
    fn commit_without_the_folder(&mut self, operation: &str, change: &Value) -> u64 {
        let asked = self.ask(operation, change, &failed(404, "container_not_found"));
        let policy = &self.accept(&asked, &[])["groupPolicy"];
        assert_eq!(policy["containerMutations"], json!([]), "{operation}");
        // The server refuses a policy that drops a grant on the side.
        assert_eq!(policy["grants"], json!([write_grant()]), "{operation}");
        policy["state"]["keyEpoch"].as_u64().unwrap()
    }

    /// Shares another folder with the group, whose key stays as it is. `first` is the
    /// server's answer for the folder that the group has already. Returns the commit.
    fn share_another(&mut self, first: &Value) -> Value {
        let groups = &mut self.groups;
        let actor = live_actor(&groups.fx.alice, ORG_ID);
        let other = container(&groups.host, OTHER_ID, None, None, &actor);
        let change = json!({ "containerId": OTHER_ID, "accessLevel": "read" });
        let (id, _, url, body) = first_http(&groups.ask("setGrant", &change));
        assert!(url.ends_with("/writer-projections/query"), "{url}");

        let mut answer = projection_batch(ORG_ID, &[&other]);
        let bundles = first["bundles"].as_object().unwrap().clone();
        answer["bundles"].as_object_mut().unwrap().extend(bundles);
        let both = [&answer["results"][0], &first["results"][0]];
        let asked = body["containerIds"].as_array().unwrap().iter();
        let in_order = asked.map(|id| both.iter().find(|one| one["containerId"] == *id).unwrap());
        answer["results"] = in_order.map(|&one| one.clone()).collect();
        let asked = deliver_json(&groups.host, &mut groups.state, id, 200, &answer);
        let before = [
            &other.bundle["state"],
            &self.folder["path"][0]["state"].clone(),
        ];
        self.accept(&asked, &before)
    }

    /// The server accepts the commit that `asked` sends, which rewrites folders that were
    /// in the states `before`. Returns the commit.
    fn accept(&mut self, asked: &Value, before: &[&Value]) -> Value {
        let (id, _, url, body) = first_http(asked);
        assert!(url.ends_with("/policy-commit"), "{url}");
        let mut answer = json!({ "organizationPolicy": receipt(&body["organizationPolicy"]) });
        for name in ["memberPolicy", "groupPolicy"] {
            if body[name].is_object() {
                answer[name] = receipt(&body[name]);
            }
        }
        let rewritten = body["groupPolicy"]["containerMutations"].as_array();
        let acknowledged = rewritten.unwrap().iter().map(|change| {
            let id = &change["event"]["objectId"];
            let state = before.iter().find(|state| state["containerId"] == *id);
            build_share_ack(change, state.unwrap())
        });
        answer["groupPolicy"]["containerMutations"] = acknowledged.collect();
        let done = deliver_json(&self.groups.host, &mut self.groups.state, id, 200, &answer);
        let outcome = &done["lastWorkflowResult"]["data"]["outcome"];
        assert_eq!(outcome, "committed", "{done}");
        self.follow(&body);
        body
    }

    fn notices(&self) -> Vec<String> {
        let mut storage = HostStoragePort::new(&self.groups.host);
        let notices = list_local_sync_notices(&mut storage).unwrap();
        notices.into_iter().map(|notice| notice.message).collect()
    }

    fn incidents(&self) -> usize {
        let mut storage = HostStoragePort::new(&self.groups.host);
        list_security_incidents(&mut storage, 10).unwrap().len()
    }
}

/// The server's answer for a folder that it does not serve.
fn failed(status: u16, code: &str) -> Value {
    json!({
        "bundles": {}, "omittedBundles": [], "policyEvidenceByOrganization": {},
        "results": [{
            "containerId": CONTAINER_ID,
            "failure": { "status": status, "code": code, "error": "not served" },
        }],
    })
}

fn remove_bob() -> Value {
    json!({ "userId": BOB_ID })
}

#[test]
fn people_join_and_leave_a_group_whose_folder_was_deleted() {
    let mut shared = SharedFolder::new();
    let joined = shared.commit_without_the_folder("addUserToGroup", &add_bob());
    let left = shared.commit_without_the_folder("removeUserFromGroup", &remove_bob());
    assert_eq!(left, joined + 1);
    let notices = shared.notices();
    assert_eq!(notices.len(), 1);
    assert!(notices[0].contains("\u{201c}Taxes\u{201d}"), "{notices:?}");
    assert_eq!(shared.incidents(), 0);
}

/// The folder would have kept its key anyway.
#[test]
fn a_change_without_a_new_key_reports_no_folder() {
    let mut shared = SharedFolder::new();
    let commit = shared.share_another(&failed(404, "container_not_found"));
    let rewritten = commit["groupPolicy"]["containerMutations"].as_array();
    assert_eq!(rewritten.unwrap().len(), 1, "{commit}");
    assert_eq!(shared.notices(), [""; 0]);
}

#[test]
fn a_folder_that_the_server_only_refuses_to_show_stops_the_change() {
    for (status, code) in [(403, "forbidden"), (409, "conflict"), (404, "not_found")] {
        let mut shared = SharedFolder::new();
        let refused = shared.ask("addUserToGroup", &add_bob(), &failed(status, code));
        assert_eq!(refused["activeHttpRequestIds"], json!([]), "{refused}");
        assert_eq!(refused["lastWorkflowResult"]["ok"], false, "{refused}");
    }
}

/// Every other change of the group would have written the group's new head into it,
/// after which nobody could tell that its key is the old one.
#[test]
fn a_folder_that_is_back_gets_a_new_key_with_the_next_change_of_the_group() {
    for left_out in [false, true] {
        let mut shared = SharedFolder::new();
        if left_out {
            let _ = shared.commit_without_the_folder("addUserToGroup", &add_bob());
            let _ = shared.commit_without_the_folder("removeUserFromGroup", &remove_bob());
        }
        let folder = served(&shared.folder);
        let commit = shared.share_another(&folder);
        let rewritten = commit["groupPolicy"]["containerMutations"].as_array();
        let mut events = rewritten.unwrap().iter().map(|change| &change["event"]);
        let event = events
            .find(|event| event["objectId"] == CONTAINER_ID)
            .unwrap();
        let expected = if left_out {
            "container.rekey"
        } else {
            "container.grant"
        };
        assert_eq!(event["eventType"], expected, "{event}");
        assert_eq!(shared.incidents(), usize::from(left_out));
        // It has the group's key now.
        assert_eq!(shared.notices(), [""; 0]);
    }
}
