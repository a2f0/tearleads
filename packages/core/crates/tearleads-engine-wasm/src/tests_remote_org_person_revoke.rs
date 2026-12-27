//! Taking away a person's access to a folder. The page names only the two, and the engine
//! reads the folder as it is now.

use tearleads_client::repos::checkpoints::get_access_manifest_checkpoint;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::LocalIntentLane;

use super::person_share::BELOW_ID;
use super::*;
use crate::tests_remote_mutations_fixtures::{build_recite_ack, build_share_ack};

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

fn revoke_above(shared: &mut Shared) -> (Value, String, Value) {
    let folder = shared.shared_with_bob();
    let asked = shared.ask_revoke();
    let sent = shared.serve(&served(&folder), &asked);
    let (id, body) = revoke_in(&sent);
    let ack = build_share_ack(&body, &folder["path"][0]["state"]);
    let post_revoke_hash = ack["manifestHead"]["manifestHash"]
        .as_str()
        .unwrap()
        .to_owned();
    let below_bundle = {
        let mut storage = HostStoragePort::new(&shared.groups.host);
        let rows = tearleads_client::repos::verified_manifests::list_object_manifest_bundles(
            &mut storage,
            ORG_ID,
            "container",
            BELOW_ID,
            4,
        )
        .unwrap();
        tearleads_engine::sync::projections_wire::complete_served_access_manifest_bundle(
            &serde_json::from_str::<Value>(&rows[0].bundle_json).unwrap(),
        )
        .unwrap()
    };
    let Groups { host, state, .. } = &mut shared.groups;
    let exec = state.sync.as_mut().unwrap().executor.as_mut().unwrap();
    exec.prime_verified_container_projection(BELOW_ID.to_owned(), folder.clone());
    let next = deliver_json(host, state, id, 200, &ack);
    (next, post_revoke_hash, below_bundle)
}

#[test]
fn a_revoke_signs_the_folders_below_again() {
    let mut shared = Shared::new();
    shared.hold_a_folder_below();
    let (next, post_revoke_hash, below_bundle) = revoke_above(&mut shared);
    let (id, _, url, body) = first_http(&next);
    assert!(url.ends_with(&format!("/{BELOW_ID}/recite")), "{url}");
    let deps: Vec<&str> = body["event"]["dependencyManifestHashes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert!(
        deps.contains(&post_revoke_hash.as_str()),
        "descendant recite must cite post-revoke hash {post_revoke_hash}: {deps:?}"
    );
    let ack = build_recite_ack(&body, &below_bundle["state"], false);
    let Groups { host, state, .. } = &mut shared.groups;
    let done = deliver_json(host, state, id, 200, &ack);
    assert_eq!(done["lastWorkflowResult"]["ok"], true, "{done}");
    let mut storage = HostStoragePort::new(host);
    let cp = get_access_manifest_checkpoint(&mut storage, "container", ORG_ID, BELOW_ID)
        .unwrap()
        .unwrap();
    assert_eq!(cp.epoch, 2);
    let exec = state.sync.as_ref().unwrap().executor.as_ref().unwrap();
    assert!(
        exec.cached_verified_container_projection(BELOW_ID)
            .is_none(),
        "recited descendant must be evicted from projection cache"
    );
}

#[test]
fn a_local_move_between_recites_does_not_abort_a_committed_revoke() {
    const BELOW_TWO_ID: &str = "99999999-9999-4999-8999-999999999999";
    const DEST_ID: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    let mut shared = Shared::new();
    shared.hold_a_folder_below();
    let alice = live_actor(&shared.groups.fx.alice, ORG_ID);
    let below_two = container(
        &shared.groups.host,
        BELOW_TWO_ID,
        Some((CONTAINER_ID, &shared.groups.container)),
        None,
        &alice,
    );
    let dest = container(&shared.groups.host, DEST_ID, None, None, &alice);
    shared.pin_child_folder(BELOW_TWO_ID, Some(CONTAINER_ID), &below_two);
    shared.pin_child_folder(DEST_ID, None, &dest);

    let (first_recite, _, below_one_bundle) = revoke_above(&mut shared);
    let (id1, _, url1, body1) = first_http(&first_recite);
    assert!(url1.ends_with(&format!("/{BELOW_ID}/recite")), "{url1}");
    let ack1 = build_recite_ack(&body1, &below_one_bundle["state"], false);
    let Groups { host, state, .. } = &mut shared.groups;
    let second_recite = deliver_json(host, state, id1, 200, &ack1);
    let (id2, _, url2, body2) = first_http(&second_recite);
    assert!(url2.ends_with(&format!("/{BELOW_TWO_ID}/recite")), "{url2}");

    // Queue a local move of the already-recited descendant while the second recite is in flight.
    let _ = call_ok(
        host,
        state,
        "moveContainer",
        &json!({ "containerId": BELOW_ID, "targetParentId": DEST_ID }),
    );
    let ack2 = build_recite_ack(
        &body2,
        &tearleads_engine::sync::projections_wire::complete_served_access_manifest_bundle(
            &below_two.bundle,
        )
        .unwrap()["state"],
        false,
    );
    let done = deliver_json(host, state, id2, 200, &ack2);
    assert_eq!(done["lastWorkflowResult"]["ok"], true, "{done}");
    let mut storage = HostStoragePort::new(host);
    for cid in [BELOW_ID, BELOW_TWO_ID] {
        let cp = get_access_manifest_checkpoint(&mut storage, "container", ORG_ID, cid)
            .unwrap()
            .unwrap();
        assert_eq!(cp.epoch, 2, "{cid} recite must persist");
    }
    assert!(
        get_local_intent(&mut storage, LocalIntentLane::ContainerMove, BELOW_ID)
            .unwrap()
            .is_some(),
        "queued local move intent must survive committed revoke"
    );
}

#[test]
fn a_revoke_stands_whatever_becomes_of_the_folders_below() {
    let answers = [
        (200, "forged"),
        (401, "unauthorized"),
        (403, "forbidden"),
        (500, "internal"),
    ];
    for (status, code) in answers {
        let mut shared = Shared::new();
        shared.hold_a_folder_below();
        let (next, _, below_bundle) = revoke_above(&mut shared);
        let (id, _, url, body) = first_http(&next);
        assert!(url.ends_with(&format!("/{BELOW_ID}/recite")), "{url}");
        let answer = if status == 200 {
            build_recite_ack(&body, &below_bundle["state"], true)
        } else {
            json!({ "error": "refused", "code": code })
        };
        let Groups { host, state, .. } = &mut shared.groups;
        let done = deliver_json(host, state, id, status, &answer);
        assert_eq!(done["lastWorkflowResult"]["ok"], true, "{status}: {done}");
        let mut storage = HostStoragePort::new(host);
        let cp = get_access_manifest_checkpoint(&mut storage, "container", ORG_ID, BELOW_ID)
            .unwrap()
            .unwrap();
        assert_eq!(cp.epoch, 1, "{status}: failed recite must not advance pin");
        if status == 200 {
            let incidents = list_security_incidents(&mut storage, 10).unwrap();
            assert!(
                incidents.iter().any(|i| i.operation == "container.recite"),
                "expected container.recite incident on forged ack: {incidents:?}"
            );
        }
    }
}

#[test]
fn a_self_revoke_skips_reciting_the_folders_below_locally() {
    let mut shared = Shared::new();
    let alice = live_actor(&shared.groups.fx.alice, ORG_ID);
    let below = {
        let mut rng = HostRng::new(&shared.groups.host);
        crate::tests_child_projection_fixtures::build_shared_container_fixture(
            &mut rng,
            ORG_ID,
            BELOW_ID,
            Some((CONTAINER_ID, &shared.groups.container)),
            None,
            &alice.author,
            &[],
        )
    };
    shared.pin_below(&below);
    let bob = UserEncryptionTarget {
        user_id: BOB_ID.to_owned(),
        ..live_actor(&shared.groups.fx.bob, ORG_ID).target
    };
    let recipient = ContainerShareRecipient::User {
        target: &bob,
        access_level: "admin",
    };
    let base_root = create(&shared.groups.path())["metadataProjection"].clone();
    let with_bob_admin = shared
        .groups
        .share(&base_root, &recipient, &StringMap::new(), &alice);
    let asked = shared
        .groups
        .ask_access("revoke", &json!({ "subjectId": USER_ID }));
    let sent = shared.groups.serve_bob_and(&with_bob_admin, asked);
    let (id, _, url, body) = first_http(&sent);
    assert!(
        url.ends_with(&format!("/containers/{CONTAINER_ID}/revoke")),
        "{url}"
    );
    let ack = build_share_ack(&body, &with_bob_admin["path"][0]["state"]);
    let Groups { host, state, .. } = &mut shared.groups;
    let done = deliver_json(host, state, id, 200, &ack);
    assert_eq!(
        done["activeHttpRequestIds"],
        json!([]),
        "self-revocation must skip reciting descendants locally: {done}"
    );
    assert_eq!(done["lastWorkflowResult"]["ok"], true, "{done}");
}
