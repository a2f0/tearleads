//! The check of a root also reads the policies of the groups that the root names.
//! A policy that cannot be read says nothing about the root.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::containers::{upsert_container, upsert_verified_session_root};
use tearleads_client::repos::documents::get_document;
use tearleads_client::repos::identity_pins::IdentityPinProvenance;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::sync::mutations::GroupPrincipalPolicyRef;

use crate::WasmEngineState;
use crate::host_bridge::{HostRng, HostStoragePort};
use crate::test_host::NativeCallbackHost;
use crate::tests_child_projection_fixtures::{
    Reader, build_shared_container_fixture, projection_batch,
};
use crate::tests_live_sync::{ORG_ID, RUNTIME_SEED, USER_ID, setup_authed_engine};
use crate::tests_live_sync_fixtures::{LiveActor, call_ok, deliver_http_json, find_http_effect};
use crate::tests_mutations::{ROOT_ID, upsert_root};
use crate::tests_session_root::{
    answer_projection, ask_root, name_root, pin_identity, remote_root_row, replay_step, root_batch,
    root_incidents, verified_root,
};
use crate::tests_session_root_answers::{
    BOBS_ORG, SHARED, engine_that_lists_bobs_root, engine_without_own_pin,
};

const ORIGIN: &str = "https://api.example";
const GROUP_ID: &str = "88888888-8888-4888-8888-888888888888";
const NOTE: &str = "note-1";

/// A root to check, and who signed it.
struct Check {
    host: NativeCallbackHost,
    state: WasmEngineState,
    founder: LiveActor,
    organization_id: &'static str,
    owner: Option<&'static str>,
}

/// The user's own root, then that of the organization the page is in, then that
/// of another one.
fn checks() -> [Check; 3] {
    let (host, mut state, actor) = setup_authed_engine(true);
    pin_identity(&host, &actor, IdentityPinProvenance::SelfPin);
    let row = remote_root_row(SHARED, ORG_ID);
    upsert_container(&mut HostStoragePort::new(&host), &row).unwrap();
    name_root(&mut state, SHARED);
    let own = Check {
        host,
        state,
        founder: actor,
        organization_id: ORG_ID,
        owner: Some(USER_ID),
    };
    let listed = |declared| {
        let (host, state, founder) = engine_that_lists_bobs_root(declared);
        Check {
            host,
            state,
            founder,
            organization_id: BOBS_ORG,
            owner: None,
        }
    };
    [own, listed(BOBS_ORG), listed(ORG_ID)]
}

impl Check {
    /// The root, shared with a group whose policy this install has not read.
    fn root_with_a_group(&self) -> Value {
        let key = &self.founder.target;
        let group = GroupPrincipalPolicyRef {
            principal_id: GROUP_ID.to_owned(),
            version: 1,
            key_epoch: 1,
            state_hash: "c".repeat(64),
            key_fingerprint: key.key_fingerprint.clone(),
            encapsulation_public_key_b64: encode_canonical_base64(&key.public_key),
            member_user_ids: vec![key.user_id.clone()],
            historical_heads: Vec::new(),
        };
        let root = build_shared_container_fixture(
            &mut HostRng::new(&self.host),
            self.organization_id,
            SHARED,
            None,
            None,
            &self.founder.author,
            &[Reader::Admin(key), Reader::Group(&group, "admin")],
        );
        projection_batch(self.organization_id, &[&root])
    }

    fn known_root(&self) -> Option<String> {
        ask_root(&self.host, self.organization_id, self.owner).root_container_id
    }

    /// Writes a note, as the page does.
    fn write_note(&mut self, container_id: &str, organization_id: &str) -> Value {
        let note = json!({
            "localId": NOTE, "containerId": container_id, "organizationId": organization_id,
            "documentKind": "note", "title": "note", "text": "note", "userId": USER_ID,
            "runtimePeerSeed": RUNTIME_SEED,
        });
        let _ = call_ok(&self.host, &mut self.state, "saveDocument", &note);
        replay_step(&self.host, &mut self.state)
    }

    /// Lets an hour pass in which the server hands out the root and refuses
    /// everything else. Returns what it was asked for.
    fn an_hour_without_policies(&mut self, mut step: Value) -> Vec<String> {
        let root = self.root_with_a_group();
        let refusal = json!({ "error": "no" });
        let mut asked = Vec::new();
        for _ in 0..720 {
            while let Some((id, method, url, _)) = find_http_effect(&step) {
                let (status, answer) = if url.ends_with("/containers/writer-projections/query") {
                    (200, &root)
                } else {
                    (403, &refusal)
                };
                asked.push(format!("{method} {}", url.trim_start_matches(ORIGIN)));
                assert!(asked.len() < 1_000, "asked without a pause");
                step = deliver_http_json(&self.host, &mut self.state, id, status, answer);
            }
            self.host.advance_ms(5_000);
            step = call_ok(&self.host, &mut self.state, "syncStep", &json!({}));
        }
        asked
    }
}

/// How often `asked` holds a read of the folder and of the policy. Fails when the
/// server was asked for anything else, above all to store something.
fn only_reads(asked: &[String], case: &str) -> [usize; 2] {
    let policy = format!("GET /principals/group/{GROUP_ID}/policy");
    let reads = ["POST /containers/writer-projections/query", policy.as_str()]
        .map(|read| asked.iter().filter(|request| *request == read).count());
    assert_eq!(reads[0] + reads[1], asked.len(), "{case}: {asked:?}");
    reads
}

#[test]
fn a_policy_that_cannot_be_read_leaves_the_root_to_be_checked_again() {
    for status in [Some(403), Some(404), Some(503), None] {
        for mut check in checks() {
            let case = format!("{status:?} in {}, {:?}", check.organization_id, check.owner);
            let root = check.root_with_a_group();
            let step = replay_step(&check.host, &mut check.state);
            let asked = answer_projection(&check.host, &mut check.state, &step, 200, &root);
            let (id, _, url, _) = find_http_effect(&asked).expect(&case);
            assert!(url.contains(&format!("/principals/group/{GROUP_ID}/policy")));
            let _ = match status {
                Some(status) => {
                    let refusal = json!({ "error": "not now" });
                    deliver_http_json(&check.host, &mut check.state, id, status, &refusal)
                }
                None => call_ok(
                    &check.host,
                    &mut check.state,
                    "syncDeliverHttpError",
                    &json!({ "requestId": id, "message": "Failed to fetch" }),
                ),
            };
            assert_eq!(check.known_root(), None, "{case}");
            assert_eq!(root_incidents(&check.host).len(), 0, "{case}");

            // Nobody signs in, restarts or switches.
            check.host.advance_ms(60_000);
            let again = call_ok(&check.host, &mut check.state, "syncStep", &json!({}));
            let plain = root_batch(&check.host, check.organization_id, SHARED, &check.founder);
            let _ = answer_projection(&check.host, &mut check.state, &again, 200, &plain);
            assert_eq!(check.known_root().as_deref(), Some(SHARED), "{case}");
        }
    }
}

/// The server could otherwise say who the user is, and name a root to match.
#[test]
fn a_listed_root_is_not_checked_before_the_users_own_identity_is_pinned() {
    for declared in [BOBS_ORG, ORG_ID] {
        let (host, mut state, member, founder) = engine_without_own_pin(declared);
        let step = replay_step(&host, &mut state);
        assert!(find_http_effect(&step).is_none(), "{declared}: {step}");

        pin_identity(&host, &member, IdentityPinProvenance::SelfPin);
        let batch = root_batch(&host, BOBS_ORG, SHARED, &founder);
        let step = replay_step(&host, &mut state);
        let _ = answer_projection(&host, &mut state, &step, 200, &batch);
        let root = ask_root(&host, BOBS_ORG, None).root_container_id;
        assert_eq!(root.as_deref(), Some(SHARED), "{declared}");
    }
}

/// Such a root is never in use, and the server is not asked for it all the time.
#[test]
fn a_policy_that_stays_unreadable_is_read_at_most_once_a_minute() {
    for mut check in checks() {
        let case = format!("{}, {:?}", check.organization_id, check.owner);
        let step = replay_step(&check.host, &mut check.state);
        let asked = check.an_hour_without_policies(step);
        let [folder, policy] = only_reads(&asked, &case);
        assert_eq!(folder, policy, "{case}");
        // Six in the first two minutes, as each waits twice as long as the last.
        assert!((50..=65).contains(&folder), "{case}: {folder}");
        assert_eq!(check.known_root(), None, "{case}");
        assert_eq!(root_incidents(&check.host).len(), 0, "{case}");
    }
}

/// The user can pick the folder itself, whatever the page takes for its root.
#[test]
fn no_key_is_wrapped_for_a_root_whose_policy_is_unreadable() {
    for mut check in checks() {
        let case = format!("{}, {:?}", check.organization_id, check.owner);
        let organization_id = check.organization_id;
        let step = check.write_note(SHARED, organization_id);
        let asked = check.an_hour_without_policies(step);
        let [folder, _] = only_reads(&asked, &case);
        assert!(folder > 0, "{case}");
        let mut storage = HostStoragePort::new(&check.host);
        let note = get_document(&mut storage, "documents", NOTE)
            .unwrap()
            .unwrap();
        assert_eq!(
            note.document_id, None,
            "{case}: it is not sent, and not lost"
        );
    }
}

#[test]
fn the_users_own_root_stays_in_use_while_another_policy_is_unreadable() {
    let [_, selected, background] = checks();
    for mut check in [selected, background] {
        upsert_root(&check.host, &mut check.state);
        let own = verified_root(ORG_ID, ROOT_ID, USER_ID);
        upsert_verified_session_root(&mut HostStoragePort::new(&check.host), &own).unwrap();
        let root = check.root_with_a_group();
        let step = replay_step(&check.host, &mut check.state);
        let asked = answer_projection(&check.host, &mut check.state, &step, 200, &root);
        let (id, _, _, _) = find_http_effect(&asked).unwrap();
        let refusal = json!({ "error": "no" });
        let refused = deliver_http_json(&check.host, &mut check.state, id, 403, &refusal);
        assert_eq!(refused["lastLaneErrors"], json!({}));

        let known = ask_root(&check.host, ORG_ID, Some(USER_ID)).root_container_id;
        assert_eq!(known.as_deref(), Some(ROOT_ID));
        // Without any time passing: the note does not wait for the other root.
        let next = check.write_note(ROOT_ID, ORG_ID);
        let (_, _, _, body) = find_http_effect(&next).expect("the note is on its way");
        assert!(body.to_string().contains(ROOT_ID), "{body}");
    }
}
