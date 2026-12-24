//! Taking away a person's access to a folder. The page names only the two, and the engine
//! reads the folder as it is now.

use super::*;

const STALE: &str = "container_mutation_state_stale";

impl Shared {
    /// Asks for Bob to lose the folder, as the page does.
    fn ask_revoke(&mut self) -> Value {
        let bob = json!({ "subjectId": BOB_ID });
        self.groups.ask_access("revoke", &bob)
    }

    /// The server refuses the revoke that `step` sends.
    fn refuse_revoke(&mut self, step: &Value, status: u16, code: &str) -> Value {
        let (id, _) = revoke_in(step);
        let refusal = json!({ "error": "refused", "code": code });
        let Groups { host, state, .. } = &mut self.groups;
        deliver_json(host, state, id, status, &refusal)
    }

    /// `folder` with another key, which somebody else gave it.
    fn rekeyed(&self, folder: &Value) -> Value {
        let alice = live_actor(&self.groups.fx.alice, ORG_ID);
        self.groups.rekeyed(folder, self.older.clone(), &alice)
    }
}

/// The request that `step` sends to revoke Bob's access.
fn revoke_in(step: &Value) -> (u64, Value) {
    let (id, _, url, body) = first_http(step);
    let endpoint = format!("/containers/{CONTAINER_ID}/revoke");
    assert!(url.ends_with(&endpoint), "{url}");
    assert_eq!(body["event"]["eventType"], "container.revoke");
    let to_bob = |wrap: &Value| wrap["recipientId"] == BOB_ID;
    assert!(!body["wraps"].as_array().unwrap().iter().any(to_bob));
    (id, body)
}

fn hash_of(folder: &Value) -> &Value {
    &folder["path"].as_array().unwrap().last().unwrap()["manifestHash"]
}

fn refused(step: &Value) -> String {
    let result = &step["lastWorkflowResult"];
    assert_eq!(result["ok"], false, "{step}");
    assert!(!result["error"].is_null(), "{step}");
    result.to_string()
}

#[test]
fn the_engine_reads_the_folder_that_a_person_loses() {
    let mut shared = Shared::new();
    let folder = shared.shared_with_bob();
    let asked = shared.ask_revoke();
    let sent = shared.serve(&served(&folder), &asked);
    let (_, body) = revoke_in(&sent);
    assert_eq!(&body["event"]["previousManifestHash"], hash_of(&folder));
}

#[test]
fn nothing_is_sent_for_a_person_who_has_lost_the_folder_already() {
    let mut shared = Shared::new();
    let without_bob = served(&shared.projection);
    let asked = shared.ask_revoke();
    let done = shared.serve(&without_bob, &asked);
    let result = &done["lastWorkflowResult"];
    assert_eq!(result["ok"], true, "{done}");
    assert_eq!(result["data"], json!({ "outcome": "already_so" }));
    assert_eq!(done["activeHttpRequestIds"], json!([]), "{done}");
}

/// Somebody else was faster, so the server made no change.
#[test]
fn a_revoke_starts_over_from_the_folder_that_somebody_else_changed() {
    for code in [STALE, "container_manifest_already_exists"] {
        let mut shared = Shared::new();
        let folder = shared.shared_with_bob();
        let newer = shared.rekeyed(&folder);
        let asked = shared.ask_revoke();
        let sent = shared.serve(&served(&folder), &asked);
        let read_again = shared.refuse_revoke(&sent, 409, code);
        let sent = shared.serve(&served(&newer), &read_again);
        let (_, body) = revoke_in(&sent);
        assert_eq!(&body["event"]["previousManifestHash"], hash_of(&newer));
    }
}

#[test]
fn a_revoke_gives_up_if_somebody_else_is_always_faster() {
    let mut shared = Shared::new();
    let folder = served(&shared.shared_with_bob());
    let mut step = shared.ask_revoke();
    for _ in 0..4 {
        let sent = shared.serve(&folder, &step);
        step = shared.refuse_revoke(&sent, 409, STALE);
    }
    assert!(refused(&step).contains(STALE), "{step}");
}

#[test]
fn another_refusal_ends_the_revoke() {
    for (status, code) in [(403, "forbidden"), (409, "container_path_too_deep")] {
        let mut shared = Shared::new();
        let folder = served(&shared.shared_with_bob());
        let asked = shared.ask_revoke();
        let sent = shared.serve(&folder, &asked);
        let step = shared.refuse_revoke(&sent, status, code);
        let _ = refused(&step);
    }
}

/// Bob would keep a key that this device has seen replaced.
#[test]
fn a_revoke_is_not_signed_for_an_older_folder() {
    let mut shared = Shared::new();
    let folder = shared.shared_with_bob();
    let newer = shared.rekeyed(&folder);
    let asked = shared.ask_revoke();
    let sent = shared.serve(&served(&newer), &asked);
    let mut step = shared.refuse_revoke(&sent, 409, STALE);
    while !step["activeHttpRequestIds"].as_array().unwrap().is_empty() {
        step = shared.serve(&served(&folder), &step);
    }
    assert!(
        refused(&step).contains("older than the local checkpoint"),
        "{step}"
    );
}

/// The page shows a folder until a change of it finds that it is refused.
#[test]
fn a_refused_folder_makes_the_page_read_its_folders_again() {
    let mut shared = Shared::new();
    let folder = served(&shared.shared_with_bob());
    let known = json!({
        "id": CONTAINER_ID, "organizationId": BOB_ID, "displayName": "Team",
        "serverCreatedAt": "2026-04-01T00:00:00.000Z",
    });
    let Groups { host, state, .. } = &mut shared.groups;
    let _ = call_ok(host, state, "upsertContainer", &known);
    let asked = shared.ask_revoke();
    let done = shared.serve(&folder, &asked);
    let _ = refused(&done);
    let read_again = json!({ "type": "invalidateSlices", "sliceKeys": ["containers"] });
    let effects = done["effects"].as_array().unwrap();
    assert!(effects.contains(&read_again), "{done}");
}
