//! A folder that was deleted does not stop a change of the group it was shared with.
//! The device leaves it out only if somebody who might has signed that it was deleted.

use std::collections::BTreeMap;

use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::local_sync_notices::list_local_sync_notices;

use tearleads_engine::sync::mutations::{
    AccessEventSignInput, rebase_container_writer_projection, sign_access_event,
};

use super::names::cached_group;
use super::recipients::{policy_of, served};
use super::*;

#[path = "tests_remote_org_group_deleted_by_others.rs"]
mod by_others;
#[path = "tests_remote_org_group_returned_folders.rs"]
mod returned;

/// The root folder that the group's folder is in. Only Alice has it.
const HOME_ID: &str = "33333333-3333-4333-8333-333333333333";
/// Where the group's folder is on its path.
const LEVEL: usize = 1;
/// Another folder of Alice's.
const OTHER_ID: &str = "99999999-9999-4999-8999-999999999999";
/// The folder in the group's folder, if there is one.
const BELOW_ID: &str = "88888888-8888-4888-8888-888888888888";

/// A group that Alice shared a folder with. This device knows the folder by name.
struct SharedFolder {
    groups: Groups,
    /// The folder as the server has it. First with the first key of the group.
    folder: Value,
    /// The root folder as a deletion names it, if it has changed since: see
    /// [`Self::close_home`].
    home_before: Option<Value>,
    /// The folder [`BELOW_ID`], which hangs on the key of `folder`.
    below: Option<Value>,
    /// The folder [`OTHER_ID`], which the group does not have yet.
    other: ContainerFixture,
    /// The status and the code that the server refuses to show the folder with.
    refusal: Option<(u16, &'static str)>,
    /// Who deletes the folder. This device has met Alice only.
    deleter: LiveActor,
    /// The server's answers about the deleter, by the path that they are read at.
    known_of_deleter: BTreeMap<String, Value>,
}

/// A change that the engine asks the server for.
struct Change {
    id: u64,
    url: String,
    body: Value,
}

impl SharedFolder {
    fn new() -> Self {
        let mut groups = Groups::new();
        let actor = live_actor(&groups.fx.alice, ORG_ID);
        let home = container(&groups.host, HOME_ID, None, None, &actor);
        let parent = Some((HOME_ID, &home));
        groups.container = container(&groups.host, CONTAINER_ID, parent, None, &actor);
        groups.home = Some(home);
        // Another device commits what this one would have sent.
        let (id, commit, _) = ask_for_grant(&mut groups);
        let refused = json!({ "error": "kept what it was sent", "code": "forbidden" });
        let _ = deliver_json(&groups.host, &mut groups.state, id, 403, &refused);
        cache_policy(&groups.host, &commit["groupPolicy"]);
        cache_policy(&groups.host, &commit["organizationPolicy"]);
        let folder = groups.shared_with(&cached_group(&groups.host, GROUP_ID), &actor);
        let other = container(&groups.host, OTHER_ID, None, None, &actor);
        let mut storage = HostStoragePort::new(&groups.host);
        let row = ContainerRecord {
            id: CONTAINER_ID.to_owned(),
            organization_id: ORG_ID.to_owned(),
            parent_id: Some(HOME_ID.to_owned()),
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
        let mut shared = Self {
            groups,
            folder,
            home_before: None,
            below: None,
            other,
            refusal: None,
            deleter: actor,
            known_of_deleter: BTreeMap::new(),
        };
        shared.follow(&commit);
        shared
    }

    /// The page reloads the directory before its next change.
    fn follow(&mut self, commit: &Value) {
        let directory = &commit["organizationPolicy"];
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

    /// The server's answer once the folder was deleted, with the proof.
    fn deleted(&self) -> Value {
        let folder = match &self.home_before {
            Some(home) => rebase_container_writer_projection(&self.folder, home).unwrap(),
            None => self.folder.clone(),
        };
        let path = folder["path"].as_array().unwrap().iter();
        let hash_of = |state: &Value| state["manifestHash"].as_str().unwrap().to_owned();
        let hashes: Vec<String> = path.map(hash_of).collect();
        let mut sorted = hashes.clone();
        sorted.sort_unstable();
        let body = json!({
            "eventType": "container.delete",
            "authorizingContainerManifestHashes": hashes,
        });
        let input = AccessEventSignInput {
            object_kind: "container",
            object_id: CONTAINER_ID,
            organization_id: ORG_ID,
            event_type: "container.delete",
            previous_manifest_hash: hashes.last().map(String::as_str),
            dependency_manifest_hashes: &sorted,
            body: &body,
            event_id: "00000000-0000-4000-8000-0000000000d1",
            signed_at: NOW_ISO,
        };
        let mut rng = HostRng::new(&self.groups.host);
        let signed = sign_access_event(&mut rng, &input, &self.deleter.author).unwrap();
        let mut answer = served(&folder);
        let folder = answer["results"][0]["projection"].take();
        let levels = folder["containerKeks"].as_array().unwrap().iter();
        let earlier = levels.flat_map(|it| it["containerManifestHistory"].as_array().unwrap());
        let mut gone = failed(CONTAINER_ID, 404, "container_not_found");
        answer["results"][0] = gone["results"][0].take();
        answer["results"][0]["deletion"] = json!({
            "organizationId": ORG_ID, "event": signed.event, "body": body,
            "path": folder["path"], "containerManifestHistory": earlier.collect::<Vec<_>>(),
        });
        answer
    }

    /// Commits a change of the group once the folder was deleted. Returns the epoch of
    /// the group's key.
    fn commit_without_the_folder(&mut self, operation: &str, change: &Value) -> u64 {
        let asked = self.ask(operation, change, &self.deleted());
        let change = self.next_change(asked);
        let policy = &self.accept(&change, &[])["groupPolicy"];
        assert_eq!(rewritten_by(policy), 0, "{operation}");
        let kept = self.home_before.iter().map(|_| write_grant());
        assert_eq!(policy["grants"], kept.collect::<Value>(), "{operation}");
        policy["state"]["keyEpoch"].as_u64().unwrap()
    }

    /// What the server has of the folders `ids`.
    fn read(&self, ids: &Value) -> Value {
        let mut answer = json!({
            "bundles": {}, "omittedBundles": [], "results": [],
            "policyEvidenceByOrganization": { ORG_ID: { "organizationPayloads": [] } },
        });
        for id in ids.as_array().unwrap() {
            let mut one = match id.as_str().unwrap() {
                OTHER_ID => projection_batch(ORG_ID, &[&self.other]),
                BELOW_ID => match &self.below {
                    Some(below) => served(below),
                    None => failed(BELOW_ID, 404, "container_not_found"),
                },
                HOME_ID => failed(HOME_ID, 403, "forbidden"),
                _ => match self.refusal {
                    GONE => self.deleted(),
                    Some((status, code)) => failed(CONTAINER_ID, status, code),
                    None => served(&self.folder),
                },
            };
            let bundles = one["bundles"].as_object_mut().unwrap();
            answer["bundles"].as_object_mut().unwrap().append(bundles);
            let results = answer["results"].as_array_mut().unwrap();
            results.push(one["results"][0].take());
        }
        answer
    }

    /// What the server says at `url` if that is about the deleter. It says it once.
    fn about_deleter(&mut self, url: &str) -> Option<Value> {
        let path = self
            .known_of_deleter
            .keys()
            .find(|path| url.contains(*path));
        let path = path?.clone();
        self.known_of_deleter.remove(&path)
    }

    /// Answers what the engine reads from `step` on, until it asks for a change.
    fn next_change(&mut self, mut step: Value) -> Change {
        loop {
            assert_ne!(step["activeHttpRequestIds"], json!([]), "{step}");
            let (id, method, url, body) = first_http(&step);
            let answer = if url.ends_with("/writer-projections/query") {
                self.read(&body["containerIds"])
            } else if let Some(known) = self.about_deleter(&url) {
                known
            } else if method == "GET" {
                policy_of(&self.groups.host, url.rsplit('/').nth(1).unwrap())
            } else {
                return Change { id, url, body };
            };
            step = deliver_json(&self.groups.host, &mut self.groups.state, id, 200, &answer);
        }
    }

    /// Shares another folder with the group, whose key stays as it is.
    fn share_another(&mut self) -> Change {
        let change = json!({ "containerId": OTHER_ID, "accessLevel": "read" });
        let asked = self.groups.ask("setGrant", &change);
        self.next_change(asked)
    }

    /// The states of both folders.
    fn states(&self) -> [Value; 2] {
        [&self.folder["path"][LEVEL], &self.other.bundle].map(|newest| newest["state"].clone())
    }

    /// The server accepts `commit`, which rewrites folders that were in the states
    /// `before`. Returns what was sent.
    fn accept(&mut self, commit: &Change, before: &[&Value]) -> Value {
        let Change { id, url, body } = commit;
        assert!(url.ends_with("/policy-commit"), "{url}");
        let mut answer = json!({ "organizationPolicy": receipt(&body["organizationPolicy"]) });
        for name in ["memberPolicy", "groupPolicy"] {
            if body[name].is_object() {
                answer[name] = receipt(&body[name]);
            }
        }
        let rewritten = body["groupPolicy"]["containerMutations"].as_array();
        let acknowledged = rewritten.into_iter().flatten().map(|change| {
            let id = &change["event"]["objectId"];
            let state = before.iter().find(|state| state["containerId"] == *id);
            let mut change = change.clone();
            if change["keyring"].is_null() && *id == CONTAINER_ID {
                // A grant sends no earlier keys. The server confirms those that it has.
                change["keyring"] = self.folder["containerKeks"][LEVEL]["keyring"].clone();
            }
            build_share_ack(&change, state.unwrap())
        });
        answer["groupPolicy"]["containerMutations"] = acknowledged.collect();
        let Groups { host, state, .. } = &mut self.groups;
        let mut done = deliver_json(host, state, *id, 200, &answer);
        if done["activeHttpRequestIds"] != json!([]) {
            // The device signs a folder below again. The server keeps it as it was.
            let (id, _, url, _) = first_http(&done);
            assert!(url.ends_with(&format!("/{BELOW_ID}/recite")), "{url}");
            let refusal = json!({ "error": "kept as it was", "code": "forbidden" });
            done = deliver_json(host, state, id, 403, &refusal);
        }
        let outcome = &done["lastWorkflowResult"]["data"]["outcome"];
        assert_eq!(outcome, "committed", "{done}");
        self.follow(body);
        body.clone()
    }

    fn notices(&self) -> Vec<String> {
        let mut storage = HostStoragePort::new(&self.groups.host);
        let notices = list_local_sync_notices(&mut storage).unwrap();
        notices.into_iter().map(|notice| notice.message).collect()
    }

    /// Changes when `view` has to read again.
    fn revision(&mut self, view: &str) -> Value {
        let Groups { host, state, .. } = &mut self.groups;
        let revisions = call_ok(host, state, "listSliceRevisions", &json!({}));
        let mut views = revisions["revisions"].as_array().unwrap().iter();
        views.find(|it| it["slice"] == view).unwrap()["revision"].clone()
    }

    fn incidents(&self) -> usize {
        let mut storage = HostStoragePort::new(&self.groups.host);
        list_security_incidents(&mut storage, 10).unwrap().len()
    }
}

/// How many folders the commit of `policy` rewrites. It names none if the group has none.
fn rewritten_by(policy: &Value) -> usize {
    policy["containerMutations"].as_array().map_or(0, Vec::len)
}

/// The folder was deleted.
const GONE: Option<(u16, &str)> = Some((404, "container_not_found"));

/// The server's answer for the folder `id`, which it does not serve.
fn failed(id: &str, status: u16, code: &str) -> Value {
    json!({
        "bundles": {}, "omittedBundles": [], "policyEvidenceByOrganization": {},
        "results": [{
            "containerId": id,
            "failure": { "status": status, "code": code, "error": "not served" },
        }],
    })
}

fn remove_bob() -> Value {
    json!({ "userId": BOB_ID })
}

/// Alice deleted it and is an admin there. The first person in the group gets a new key.
#[test]
fn a_group_gives_up_the_grant_of_a_deleted_folder_with_its_next_key() {
    let mut shared = SharedFolder::new();
    let joined = shared.commit_without_the_folder("addUserToGroup", &add_bob());
    // No later change has to ask for the folder.
    let asked = shared.groups.ask("removeUserFromGroup", &remove_bob());
    let (id, _, url, body) = first_http(&asked);
    let left = shared.accept(&Change { id, url, body }, &[]);
    assert_eq!(left["groupPolicy"]["state"]["keyEpoch"], joined + 1);
    assert_eq!(shared.notices(), [""; 0]);
    assert_eq!(shared.incidents(), 0);
}

/// The folder would have kept its key anyway.
#[test]
fn a_change_without_a_new_key_reports_no_folder() {
    let mut shared = SharedFolder::new();
    shared.refusal = GONE;
    let commit = shared.share_another();
    let [_, other] = shared.states();
    let commit = shared.accept(&commit, &[&other]);
    assert_eq!(rewritten_by(&commit["groupPolicy"]), 1, "{commit}");
    // The server refuses a policy that drops a grant without a new key.
    let grants = commit["groupPolicy"]["grants"].as_array().unwrap();
    assert!(grants.contains(&write_grant()), "{commit}");
    assert_eq!(shared.notices(), [""; 0]);
}

#[test]
fn a_folder_that_the_server_only_refuses_to_show_stops_the_change() {
    for (status, code) in [(403, "forbidden"), (409, "conflict"), (404, "not_found")] {
        let mut shared = SharedFolder::new();
        let refused = shared.ask(
            "addUserToGroup",
            &add_bob(),
            &failed(CONTAINER_ID, status, code),
        );
        assert_eq!(refused["activeHttpRequestIds"], json!([]), "{refused}");
        assert_eq!(refused["lastWorkflowResult"]["ok"], false, "{refused}");
    }
}

/// Bob would keep reading the folder if a server could hide it from the change.
#[test]
fn a_folder_that_is_only_said_to_be_deleted_stops_the_change() {
    let mut shared = SharedFolder::new();
    let unproven = failed(CONTAINER_ID, 404, "container_not_found");
    let refused = shared.ask("addUserToGroup", &add_bob(), &unproven);
    assert_eq!(refused["activeHttpRequestIds"], json!([]), "{refused}");
    let result = &refused["lastWorkflowResult"];
    assert_eq!(result["ok"], false, "{refused}");
    let error = result["error"].as_str().unwrap();
    assert!(error.contains("does not show who deleted it"), "{error}");
    assert_eq!(shared.notices(), [""; 0]);
    assert_eq!(shared.incidents(), 0);
}

#[test]
fn a_false_proof_stops_the_change_and_is_reported() {
    let mut shared = SharedFolder::new();
    let mut forged = shared.deleted();
    forged["results"][0]["deletion"]["event"]["signedAt"] = json!("2026-04-01T12:00:01.000Z");
    let refused = shared.ask("addUserToGroup", &add_bob(), &forged);
    assert_eq!(refused["activeHttpRequestIds"], json!([]), "{refused}");
    assert_eq!(refused["lastWorkflowResult"]["ok"], false, "{refused}");
    assert_eq!(shared.notices(), [""; 0]);
    assert_eq!(shared.incidents(), 1);
}

/// The server may serve the folder again, or prove that it was deleted, at any time.
#[test]
fn the_change_goes_through_once_the_server_has_the_proof() {
    let mut shared = SharedFolder::new();
    let unproven = failed(CONTAINER_ID, 404, "container_not_found");
    let _ = shared.ask("addUserToGroup", &add_bob(), &unproven);
    let _ = shared.commit_without_the_folder("addUserToGroup", &add_bob());
    assert_eq!(shared.incidents(), 0);
}

/// A grant is about this very folder, so it does not go on without it.
#[test]
fn a_grant_of_the_deleted_folder_itself_stops() {
    let grant = json!({ "containerId": CONTAINER_ID, "accessLevel": "read" });
    for operation in ["setGrant", "revokeGrant"] {
        let mut shared = SharedFolder::new();
        let refused = shared.ask(operation, &grant, &shared.deleted());
        assert_eq!(refused["activeHttpRequestIds"], json!([]), "{refused}");
        assert_eq!(refused["lastWorkflowResult"]["ok"], false, "{refused}");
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
