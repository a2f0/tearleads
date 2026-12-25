//! Giving a person access to a folder. The page names only the two, and the engine reads who
//! the person is and the folder, as both are now.

use std::collections::BTreeMap;

use tearleads_engine::sync::mutations::CODE_CONTAINER_ANCESTOR_REKEYS_REQUIRED;

use super::*;
use crate::tests_remote_mutations_fixtures::build_share_ack;

impl Groups {
    /// Asks for a person to get or lose the container, as the page does. Alice signs that,
    /// unless `change` names somebody else.
    pub(in super::super) fn ask_access(&mut self, operation: &str, change: &Value) -> Value {
        let alice = live_actor(&self.fx.alice, ORG_ID);
        let mut params = json!({
            "operation": operation,
            "author": alice.credentials_json("seed")["author"],
            "containerId": CONTAINER_ID,
        });
        for (field, value) in change.as_object().unwrap() {
            params[field] = value.clone();
        }
        let method = "remoteContainerMutation";
        call_ok(&self.host, &mut self.state, method, &params)
    }

    /// Asks for the container to be shared with Bob as `change` says, and answers what the
    /// engine reads first.
    pub(super) fn share_with_bob(&mut self, folder: &Value, change: &Value) -> Value {
        let asked = self.ask_access("share", change);
        self.serve_bob_and(folder, asked)
    }

    /// Answers what the engine reads about groups and the organization from `next` on, as
    /// `server` has them. Returns its next other request, and whose policies it read.
    pub(super) fn serve_policies(
        &mut self,
        server: &NativeCallbackHost,
        mut next: Value,
    ) -> (Value, Vec<String>) {
        let mut read = Vec::new();
        while next["activeHttpRequestIds"] != json!([]) {
            let (id, _, url, _) = first_http(&next);
            // A read may name the state that it wants.
            let path = url.split_once('?').map_or(url.as_str(), |(path, _)| path);
            let Some(path) = path.strip_suffix("/policy") else {
                break;
            };
            let principal_id = path.rsplit('/').next().unwrap();
            let answer = served_policy(server, principal_id);
            read.push(principal_id.to_owned());
            next = deliver_json(&self.host, &mut self.state, id, 200, &answer);
        }
        (next, read)
    }

    /// Answers what the engine reads about Bob and the container, which is `folder`, from
    /// `next` on. Returns its next other request.
    pub(super) fn serve_bob_and(&mut self, folder: &Value, mut next: Value) -> Value {
        while next["activeHttpRequestIds"] != json!([]) {
            let bob = &self.fx.bob;
            let (id, _, url, _) = first_http(&next);
            let answer = if url.ends_with(&format!("/auth/user-identity/{BOB_ID}")) {
                bob.identity(BOB_ID)
            } else if url.contains(&format!("/auth/device-states/{BOB_ID}")) {
                let mut devices = bob.first_device(BOB_ID, bob.epoch_secret[0]).0;
                if url.contains("?afterVersion=1") {
                    devices["links"] = json!([]);
                }
                devices
            } else if url.ends_with("/writer-projections/query") {
                served(folder)
            } else {
                break;
            };
            next = deliver_json(&self.host, &mut self.state, id, 200, &answer);
        }
        next
    }
}

fn with_bob(access_level: &str) -> Value {
    json!({ "subjectId": BOB_ID, "accessLevel": access_level })
}

/// The request that `step` sends to share the container.
fn share_in(step: &Value) -> (u64, Value) {
    let (id, _, url, body) = first_http(step);
    assert!(
        url.ends_with(&format!("/containers/{CONTAINER_ID}/share")),
        "{url}"
    );
    (id, body)
}

#[test]
fn a_share_is_for_the_person_and_the_folder_as_the_server_has_them() {
    for (before, after) in [(None, "read"), (Some("read"), "write")] {
        let mut shared = Shared::new();
        let folder = match before {
            None => shared.projection.clone(),
            Some(_) => shared.shared_with_bob(),
        };
        let asked = shared.groups.share_with_bob(&folder, &with_bob(after));
        let (_, body) = share_in(&asked);
        let last = folder["path"].as_array().unwrap().last().unwrap();
        let signed_for = &body["event"]["previousManifestHash"];
        assert_eq!(signed_for, &last["manifestHash"], "{before:?}");
        assert_eq!(body["body"]["grant"]["accessLevel"], after);
        let wraps = body["wraps"].as_array().unwrap();
        let to_bob = wraps.iter().find(|wrap| wrap["recipientId"] == BOB_ID);
        let bob = live_actor(&shared.groups.fx.bob, ORG_ID).target;
        let key = &to_bob.unwrap()["recipientKeyFingerprint"];
        assert_eq!(key, &bob.key_fingerprint, "{before:?}");
    }
}

#[test]
fn nothing_is_sent_for_a_person_who_has_the_access_already() {
    let mut shared = Shared::new();
    let folder = shared.shared_with_bob();
    let done = shared.groups.share_with_bob(&folder, &with_bob("read"));
    let result = &done["lastWorkflowResult"];
    assert_eq!(result["ok"], true, "{done}");
    assert_eq!(result["data"], json!({ "outcome": "already_so" }));
    assert_eq!(done["activeHttpRequestIds"], json!([]), "{done}");
}

/// The app installs the credentials again whenever the user goes to another organization.
/// The server then has nothing new to say about Bob's devices.
#[test]
fn a_person_whose_devices_are_known_gets_a_share_under_new_credentials() {
    let mut shared = Shared::new();
    let folder = shared.shared_with_bob();
    let known = shared.groups.share_with_bob(&folder, &with_bob("read"));
    assert_eq!(known["lastWorkflowResult"]["ok"], true, "{known}");
    shared.groups.install_credentials();
    let asked = shared.groups.share_with_bob(&folder, &with_bob("write"));
    let (_, body) = share_in(&asked);
    assert_eq!(body["body"]["grant"]["accessLevel"], "write");
}

/// Somebody else was faster, and gave Bob what he was to get.
#[test]
fn a_share_starts_over_from_the_folder_that_somebody_else_changed() {
    let mut shared = Shared::new();
    let folder = shared.projection.clone();
    let asked = shared.groups.share_with_bob(&folder, &with_bob("read"));
    let (id, _) = share_in(&asked);
    let stale = json!({ "error": "refused", "code": "container_mutation_state_stale" });
    let Groups { host, state, .. } = &mut shared.groups;
    let read_again = deliver_json(host, state, id, 409, &stale);
    let by_then = served(&shared.shared_with_bob());
    let done = shared.serve(&by_then, &read_again);
    let result = &done["lastWorkflowResult"];
    assert_eq!(result["data"]["outcome"], "already_so", "{done}");
}

/// The states of folders that the engine would name to the server instead of asking for them.
fn known_states(shared: &mut Shared) -> &mut BTreeMap<String, Value> {
    let sync = shared.groups.state.sync.as_mut().unwrap();
    &mut sync.engine.held_citations_mut().bundles
}

/// What a share reads counts for the others only once it is done, and what sync learned in the
/// meantime stays. Nor does a new token of the session stop it.
#[test]
fn a_share_that_is_sent_again_keeps_what_was_learned_in_the_meantime() {
    let [forgotten, learned] = ["f", "e"].map(|digit| digit.repeat(64));
    let state_of = |hash: &String| json!({ "manifestHash": hash });
    let mut shared = Shared::new();
    let folder = shared.projection.clone();
    let _ = known_states(&mut shared).insert(forgotten.clone(), state_of(&forgotten));
    let asked = shared.groups.ask_access("share", &with_bob("read"));
    let workflow = first_http(&asked).0;
    let asked = shared.groups.serve_bob_and(&folder, asked);
    let (id, first) = share_in(&asked);

    let _ = known_states(&mut shared).insert(learned.clone(), state_of(&learned));
    let Groups { host, state, .. } = &mut shared.groups;
    let session = json!({
        "userId": USER_ID,
        "token": "tok-new",
        "issuedAtMs": 1_775_044_800_500_u64,
        "loginWsTicket": { "ticket": "ws-2", "issuedAtMs": 1_775_044_800_500_u64 },
    });
    let _ = call_ok(host, state, "syncSetSession", &session);
    let stale = json!({ "error": "stale", "code": CODE_CONTAINER_ANCESTOR_REKEYS_REQUIRED });
    let read_again = deliver_json(host, state, id, 409, &stale);
    let without = json!({
        "bundles": {},
        "omittedBundles": [forgotten],
        "policyEvidenceByOrganization": {},
        "results": [{ "containerId": CONTAINER_ID, "projection": { "bad": true } }],
    });
    let in_full = shared.serve(&without, &read_again);
    assert!(known_states(&mut shared).contains_key(&forgotten));
    let again = shared.serve(&served(&folder), &in_full);
    let (id, second) = share_in(&again);
    assert_ne!(
        first["wraps"], second["wraps"],
        "sealed with the same numbers"
    );
    assert!(known_states(&mut shared).contains_key(&forgotten));

    let before = &folder["path"][0]["state"];
    let ack = build_share_ack(&second, before);
    let Groups { host, state, .. } = &mut shared.groups;
    let done = deliver_json(host, state, id, 200, &ack);
    let result = &done["lastWorkflowResult"];
    assert_eq!(result["ok"], true, "{done}");
    assert_eq!(result["requestId"], workflow);
    let epoch = before["epoch"].as_u64().unwrap() + 1;
    assert_eq!(result["data"]["ack"]["manifestEpoch"], epoch);
    assert!(!known_states(&mut shared).contains_key(&forgotten));
    assert!(known_states(&mut shared).contains_key(&learned));
}

/// Nothing can be read before live sync has started.
#[test]
fn a_share_needs_live_sync() {
    let mut groups = Groups::signed_out();
    let folder = create(&[&groups.container])["metadataProjection"].clone();
    let refused = groups.share_with_bob(&folder, &with_bob("read"));
    assert_eq!(refused["activeHttpRequestIds"], json!([]), "{refused}");
    let error = refused["lastWorkflowResult"]["error"].as_str().unwrap();
    assert!(error.contains("installed sync credentials"), "{error}");
}
