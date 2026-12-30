//! The check of a root also reads the policies of the groups that the root names.
//! A policy that cannot be read says nothing about the root.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, StoragePort};
use tearleads_client::repos::checkpoints::pin_principal_policy_owner;
use tearleads_client::repos::containers::{
    ContainerRecord, upsert_container, upsert_verified_session_root,
};
use tearleads_client::repos::documents::get_document;
use tearleads_client::repos::identity_pins::IdentityPinProvenance;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::sync::mutations::GroupPrincipalPolicyRef;

use crate::WasmEngineState;
use crate::auth::tests_session_root::{
    answer_projection, ask_root, name_root, pin_identity, remote_root_row, replay_step, root_batch,
    root_incidents, selected_root, verified_root,
};
use crate::backup::tests_session_root_answers::{
    BOBS_ORG, SHARED, engine_that_lists_bobs_root, engine_without_own_pin,
};
use crate::documents::tests_child_projection_fixtures::{
    Reader, build_shared_container_fixture, projection_batch,
};
use crate::host_bridge::{EngineHostCallbacks, HostRng, HostStoragePort};
use crate::remote::tests_mutations::{ROOT_ID, upsert_root};
use crate::remote::tests_remote_reset::{enroll_test_device, pin_founder};
use crate::sync::tests_live_sync::{
    CTR_ID, DOC_ID, ORG_ID, RUNTIME_SEED, USER_ID, empty_sync_ok_response, seed_synced_note,
    setup_acknowledged_engine,
};
use crate::sync::tests_live_sync_fixtures::{
    LiveActor, build_doc_projection_fixture, call_ok, deliver_http_json, find_http_effect,
};
use crate::test_host::NativeCallbackHost;

const ORIGIN: &str = "https://api.example";
const GROUP_ID: &str = "88888888-8888-4888-8888-888888888888";
const NOTE: &str = "note-1";
const KNOWN_NOTE: &str = "known-note";

/// A root to check, and who signed it.
struct Check {
    host: NativeCallbackHost,
    state: WasmEngineState,
    founder: LiveActor,
    organization_id: &'static str,
    root_id: &'static str,
    owner: Option<&'static str>,
}

/// The user's own root, then that of the organization the page is in, then that
/// of another one.
fn checks() -> [Box<Check>; 3] {
    let (host, mut state, actor) = setup_acknowledged_engine();
    pin_identity(&host, &actor, IdentityPinProvenance::SelfPin);
    let row = remote_root_row(ROOT_ID, ORG_ID);
    upsert_container(&mut HostStoragePort::new(&host), &row).unwrap();
    name_root(&mut state, ROOT_ID);
    let own = Box::new(Check {
        host,
        state,
        founder: actor,
        organization_id: ORG_ID,
        root_id: ROOT_ID,
        owner: Some(USER_ID),
    });
    let listed = |declared| {
        let (host, state, founder) = engine_that_lists_bobs_root(declared);
        Box::new(Check {
            host,
            state,
            founder,
            organization_id: BOBS_ORG,
            root_id: SHARED,
            owner: None,
        })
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
            member_identities: tearleads_core::canonical::StringMap::new(),
            historical_heads: Vec::new(),
        };
        let root = build_shared_container_fixture(
            &mut HostRng::new(&self.host),
            self.organization_id,
            self.root_id,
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
        self.save_note(container_id, organization_id);
        replay_step(&self.host, &mut self.state)
    }

    fn save_note(&mut self, container_id: &str, organization_id: &str) {
        let note = json!({
            "localId": NOTE, "containerId": container_id, "organizationId": organization_id,
            "documentKind": "note", "title": "note", "text": "note", "userId": USER_ID,
            "runtimePeerSeed": RUNTIME_SEED,
        });
        let _ = call_ok(&self.host, &mut self.state, "saveDocument", &note);
    }

    /// The server's id of the note, which it has once it is uploaded.
    fn note_on_server(&self) -> Option<String> {
        let mut storage = HostStoragePort::new(&self.host);
        let note = get_document(&mut storage, "documents", NOTE).unwrap();
        note.expect("the note is not lost").document_id
    }

    /// Answers until an edit of the known note was uploaded, and asserts that
    /// nothing else is asked for before. No time passes.
    fn uploads_an_edit(&mut self, mut step: Value, projection: &Value) {
        let mut asked = Vec::new();
        while let Some((id, _, url, body)) = find_http_effect(&step) {
            asked.push(url.trim_start_matches(ORIGIN).to_owned());
            if url.ends_with(&format!("/documents/{DOC_ID}/sync")) {
                let updates = body["outgoingUpdates"].as_array().unwrap();
                let sent = updates.iter().map(|u| u["id"].as_str().unwrap().to_owned());
                let sent: Vec<String> = sent.collect();
                assert!(!sent.is_empty(), "{body}");
                let stored = empty_sync_ok_response(&sent);
                let _ = deliver_http_json(&self.host, &mut self.state, id, 200, &stored);
                return;
            }
            assert!(
                url.ends_with("/documents/writer-projections/query"),
                "{asked:?}"
            );
            step = deliver_http_json(&self.host, &mut self.state, id, 200, projection);
        }
        panic!("no edit was sent: {asked:?}, then {step}");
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
            let plain = root_batch(
                &check.host,
                check.organization_id,
                check.root_id,
                &check.founder,
            );
            let _ = answer_projection(&check.host, &mut check.state, &again, 200, &plain);
            assert_eq!(check.known_root().as_deref(), Some(check.root_id), "{case}");
        }
    }
}

/// This install has verified the group as one of another organization. No
/// connection changes that, so the check is not repeated.
#[test]
fn a_root_that_names_a_group_of_another_organization_is_refused() {
    for mut check in checks() {
        let case = format!("{}, {:?}", check.organization_id, check.owner);
        let _ = pin_principal_policy_owner(
            &mut HostStoragePort::new(&check.host),
            "group",
            GROUP_ID,
            "org-of-somebody-else",
        )
        .unwrap();
        let root = check.root_with_a_group();
        let step = replay_step(&check.host, &mut check.state);
        let _ = answer_projection(&check.host, &mut check.state, &step, 200, &root);
        assert_eq!(check.known_root(), None, "{case}");
        assert_eq!(root_incidents(&check.host).len(), 1, "{case}");
        check.host.advance_ms(600_000);
        assert_eq!(selected_root(&check.host, &check.state), None, "{case}");
    }
}

/// The account was recovered into a new organization. The server names the old root all the
/// same, with the signed state that this install once accepted.
#[test]
fn a_root_that_the_account_has_left_is_refused() {
    for is_held in [true, false] {
        refuses_the_root_that_was_left(is_held);
    }
}

/// The listing may not have shown the root yet when the account is recovered.
fn refuses_the_root_that_was_left(is_held: bool) {
    let [mut check, ..] = checks();
    let root = root_batch(&check.host, ORG_ID, ROOT_ID, &check.founder);
    let step = replay_step(&check.host, &mut check.state);
    let _ = answer_projection(&check.host, &mut check.state, &step, 200, &root);
    assert_eq!(check.known_root().as_deref(), Some(ROOT_ID));
    if !is_held {
        let forget = SqlQuery {
            sql: "DELETE FROM containers".to_owned(),
            bindings: Vec::new(),
        };
        let _ = HostStoragePort::new(&check.host).exec(&forget).unwrap();
    }

    enroll_test_device(&check.host, USER_ID, &[0x42_u8; 32]);
    pin_founder(&check.host, BOBS_ORG, USER_ID);
    let _ = crate::test_host::clear_remote_sync_state_proto(
        &check.host,
        &mut check.state,
        ORG_ID,
        None,
        Some(tearleads_proto::engine::v1::RemoteSyncStateReplacement {
            organization_id: BOBS_ORG.to_owned(),
            root_container_id: GROUP_ID.to_owned(),
            user_id: USER_ID.to_owned(),
            identity_trust_domain: None,
        }),
    )
    .unwrap();
    name_root(&mut check.state, ROOT_ID);
    let step = replay_step(&check.host, &mut check.state);
    let _ = answer_projection(&check.host, &mut check.state, &step, 200, &root);

    assert_eq!(check.known_root(), None, "held: {is_held}");
    assert_eq!(root_incidents(&check.host).len(), 1);
    check.host.advance_ms(600_000);
    assert_eq!(selected_root(&check.host, &check.state), None);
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
        let step = check.write_note(check.root_id, organization_id);
        let asked = check.an_hour_without_policies(step);
        let [folder, _] = only_reads(&asked, &case);
        assert!(folder > 0, "{case}");
        assert_eq!(check.note_on_server(), None, "{case}: it is not sent");
    }
}

/// Only work that shares the lane of the check waits with it, and the sync status
/// says so: a page takes a new note for finished when no lane reports an error.
/// Edits of a note that the server has go out between two tries of the check.
#[test]
fn edits_of_a_known_note_go_out_while_the_users_own_root_keeps_failing() {
    let [mut check, _, _] = checks();
    let folder = ContainerRecord {
        parent_id: Some("a-folder-out-of-sight".to_owned()),
        ..remote_root_row(CTR_ID, ORG_ID)
    };
    upsert_container(&mut HostStoragePort::new(&check.host), &folder).unwrap();
    let known = build_doc_projection_fixture(&check.host, ORG_ID, CTR_ID, DOC_ID, &check.founder);
    let mut step = replay_step(&check.host, &mut check.state);
    check.save_note(CTR_ID, ORG_ID);
    seed_synced_note(&check.host, &mut check.state, KNOWN_NOTE, "first");
    let session = json!({
        "appKind": "documents", "localId": KNOWN_NOTE, "runtimePeerSeed": RUNTIME_SEED,
    });
    let _ = call_ok(
        &check.host,
        &mut check.state,
        "openDocumentSession",
        &session,
    );

    for text in ["second", "third", "fourth"] {
        let edit = json!({
            "localId": KNOWN_NOTE, "commitMode": "immediate",
            "edit": { "kind": "setText", "text": text },
        });
        let _ = call_ok(
            &check.host,
            &mut check.state,
            "applyDocumentSessionEdit",
            &edit,
        );
        let later = json!({ "error": "later" });
        let failed = answer_projection(&check.host, &mut check.state, &step, 503, &later);
        check.uploads_an_edit(failed, &known.projection);

        assert_eq!(check.known_root(), None, "{text}");
        assert_eq!(check.note_on_server(), None, "{text}: the new note waits");
        let status = call_ok(&check.host, &mut check.state, "syncStatus", &json!({}));
        let failure = &status["lastLaneErrors"]["struct:intents"];
        assert!(failure.to_string().contains("503"), "{text}: {status}");
        // The check is due again.
        check.host.advance_ms(60_000);
        step = call_ok(&check.host, &mut check.state, "syncStep", &json!({}));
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

/// A refreshed session (for example after 2FA) wakes a listed-root check that
/// was waiting in backoff, without waiting for manual retry or the next minute.
#[test]
fn a_session_refresh_wakes_a_backed_off_listed_root_check() {
    let [_, _, mut check] = checks();
    let step = replay_step(&check.host, &mut check.state);
    let refused = json!({ "error": "2fa", "code": "organization_two_factor_required" });
    let _ = answer_projection(&check.host, &mut check.state, &step, 403, &refused);
    assert_eq!(selected_root(&check.host, &check.state), None);

    let session = json!({
        "userId": USER_ID,
        "token": "bearer-live-2",
        "issuedAtMs": check.host.now_ms(),
        "loginWsTicket": { "ticket": "ws-live-2", "issuedAtMs": check.host.now_ms() },
    });
    let _ = call_ok(&check.host, &mut check.state, "syncSetSession", &session);
    let resumed = call_ok(&check.host, &mut check.state, "syncStep", &json!({}));
    let (_, _, url, body) = find_http_effect(&resumed).expect("woken without waiting");
    assert!(
        url.contains("/containers/writer-projections/query"),
        "{url}"
    );
    assert!(body.to_string().contains(SHARED), "{body}");
}

#[path = "tests_shared_root_at_sign_in.rs"]
mod shared_root_at_sign_in;
