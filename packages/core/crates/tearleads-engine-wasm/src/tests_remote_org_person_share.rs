//! Giving a person access to a folder. The page names only the two, and the engine reads who
//! the person is and the folder, as both are now.

use super::*;

impl Groups {
    /// Asks for the container to be shared with a person, as the page does. Alice signs that,
    /// unless `author` says who does.
    pub(in super::super) fn ask_share(
        &mut self,
        recipient: &Value,
        author: Option<&Value>,
    ) -> Value {
        let alice = live_actor(&self.fx.alice, ORG_ID);
        let own = &alice.credentials_json("seed")["author"];
        let params = json!({
            "operation": "share",
            "author": author.unwrap_or(own),
            "containerId": CONTAINER_ID,
            "recipient": recipient,
        });
        let method = "remoteContainerMutation";
        call_ok(&self.host, &mut self.state, method, &params)
    }

    /// Asks for the container to be shared with Bob as `change` says, and answers what the
    /// engine reads first.
    pub(super) fn share_with_bob(&mut self, folder: &Value, change: &Value) -> Value {
        let asked = self.ask_share(&change["recipient"], change.get("author"));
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
    json!({ "recipient": { "kind": "user", "userId": BOB_ID, "accessLevel": access_level } })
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
