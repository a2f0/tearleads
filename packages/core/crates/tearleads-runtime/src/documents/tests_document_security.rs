//! What the engine says about the security of one document: the values that its rows
//! hold, and nothing for those that it does not have.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::documents::{DocumentRecord, get_document};
use tearleads_proto::engine::v1::{
    DocumentSecurity, LoadDocumentSummaryRequest, LoadDocumentSummaryResponse,
};

use crate::documents::tests_child_projection_fixtures::{
    Reader, build_container_fixture, build_shared_container_fixture, projection_batch,
};
use crate::documents::tests_foreign_doc_create::seed_local_doc;
use crate::documents::tests_moved_note_place::nothing_listed;
use crate::host_bridge::{HostRng, HostStoragePort};
use crate::remote::tests_mutations::{ROOT_ID, upsert_root};
use crate::remote::tests_remote_mutations_fixtures::build_doc_create_ack;
use crate::session_state::WasmEngineState;
use crate::sync::intents::tests_intent_replay_extra::upsert_synced_ctr;
use crate::sync::tests_live_sync::signed_updates::{note_written_by_peer, sign_remote_update};
use crate::sync::tests_live_sync::{
    CTR_ID, DOC_ID, ORG_ID, RUNTIME_SEED, USER_ID, empty_sync_ok_response, seed_synced_note,
    setup_authed_engine,
};
use crate::sync::tests_live_sync_fixtures::{
    DocProjectionFixture, LiveActor, build_doc_projection_for_container, call_ok,
    deliver_http_json, find_http_effect, install_credentials_with_foreign_signer,
};
use crate::test_host::{NativeCallbackHost, clear_remote_sync_state_proto};
use crate::tests_proto_dispatch::call_proto;

const NOTE: &str = "note-shared";
const HASH: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

const LOAD: &str = "tearleads.engine.v1.EngineQueryService/LoadDocumentSummary";

fn asked_for(local_id: &str) -> LoadDocumentSummaryRequest {
    LoadDocumentSummaryRequest {
        local_id: local_id.to_owned(),
        require_hydrated: false,
    }
}

/// Bob's device, with a note in a folder that Alice shares with him.
struct Device {
    host: NativeCallbackHost,
    state: WasmEngineState,
    alice: LiveActor,
    served: DocProjectionFixture,
}

impl Device {
    fn with_shared_note() -> Self {
        let (host, mut state, bob) = setup_authed_engine(false);
        let alice = LiveActor::new(19, ORG_ID, "alice-owner", "dev-alice");
        install_credentials_with_foreign_signer(&host, &mut state, &bob, &alice, RUNTIME_SEED);
        let served = {
            let mut rng = HostRng::new(&host);
            let writers = [Reader::Admin(&alice.target), Reader::Admin(&bob.target)];
            let folder = build_shared_container_fixture(
                &mut rng,
                ORG_ID,
                CTR_ID,
                None,
                None,
                &alice.author,
                &writers,
            );
            build_doc_projection_for_container(
                &mut rng, ORG_ID, CTR_ID, &folder, None, DOC_ID, &alice,
            )
        };
        seed_synced_note(&host, &mut state, NOTE, "Written on this device");
        Self {
            host,
            state,
            alice,
            served,
        }
    }

    fn call(&mut self, method: &str, params: &Value) -> Value {
        call_ok(&self.host, &mut self.state, method, params)
    }

    fn row(&self) -> DocumentRecord {
        let mut storage = HostStoragePort::new(&self.host);
        let row = get_document(&mut storage, "documents", NOTE).unwrap();
        row.expect("the note")
    }

    fn text(&mut self) -> String {
        crate::test_host::read_document_proto(&self.host, &mut self.state, NOTE)
            .unwrap()
            .text
            .clone()
    }

    /// The peer that this device writes the note with.
    fn own_peer(&self) -> u64 {
        let salt = self.row().peer_salt;
        let user = Some(USER_ID);
        tearleads_engine::sync::derive_record_peer_id(RUNTIME_SEED, user, NOTE, salt.as_deref())
            .unwrap()
    }

    /// A note that Alice wrote with the peer `peer_id`, signed by her.
    fn update_by_alice(&self, update_id: &str, peer_id: u64) -> Value {
        let text = note_written_by_peer(peer_id, BY_ALICE);
        sign_remote_update(
            &self.host,
            ORG_ID,
            DOC_ID,
            update_id,
            &text,
            &self.alice,
            &self.served,
        )
    }

    /// Pulls the note. The answer brings `updates` and what `change` makes of it. The
    /// text of this device waits, since the user wrote it without knowing that Alice
    /// reads the folder.
    fn sync(&mut self, updates: &[Value], change: impl FnOnce(&mut Value)) {
        let step = self.call("syncStep", &json!({}));
        let (id, _, url, _) = find_http_effect(&step).expect("the query for the signed state");
        assert!(
            url.ends_with("/documents/writer-projections/query"),
            "{url}"
        );
        let served = self.served.projection.clone();
        let step = deliver_http_json(&self.host, &mut self.state, id, 200, &served);
        let (id, _, url, body) = find_http_effect(&step).expect("the note is pulled");
        assert!(url.ends_with(&format!("/documents/{DOC_ID}/sync")), "{url}");
        assert_eq!(body["outgoingUpdates"], json!([]));
        let mut answer = empty_sync_ok_response(&[]);
        answer["updates"] = json!(updates);
        answer["pullPage"]["throughUpdateCount"] = json!(updates.len());
        answer["pullPage"]["throughUpdateId"] =
            updates.last().map_or(Value::Null, |it| it["id"].clone());
        change(&mut answer);
        let _ = deliver_http_json(&self.host, &mut self.state, id, 200, &answer);
        // The last step of a pull stores the hash. One that is refused does not get there.
        let is_applied = self.row().access_state_hash.is_some();
        assert!(is_applied, "the pull was refused");
    }

    /// Lists the folder, in which the note has the signed state `HASH` of `epoch`.
    fn list_folder(&mut self, epoch: u64) {
        upsert_synced_ctr(&self.host, &mut self.state, CTR_ID, None, "Folder", None);
        let lane = format!("docs:{CTR_ID}");
        let _ = crate::test_host::sync_request_crawl_proto(
            &self.host,
            &mut self.state,
            None,
            Some(CTR_ID),
        );
        let mut step = self.call("syncStep", &json!({}));
        for _ in 0..8 {
            let (id, _, url, body) = find_http_effect(&step).expect("the folder is not listed");
            let is_listing = body["lanes"].is_array();
            assert!(is_listing, "{url}");
            let mut answer = nothing_listed(&body);
            let at = body["lanes"]
                .as_array()
                .unwrap()
                .iter()
                .position(|it| it["laneId"] == lane);
            if let Some(at) = at {
                answer["results"][at]["page"]["items"] = json!([{
                    "id": DOC_ID, "linkedContainerIds": [CTR_ID], "currentAccessEpoch": epoch,
                    "currentAccessStateHash": HASH, "effectiveAccessLevel": "admin",
                    "updateCount": 0, "createdAt": "2026-04-07T00:00:00.000Z",
                    "updatedAt": "2026-04-07T00:00:00.000Z",
                }]);
            }
            step = deliver_http_json(&self.host, &mut self.state, id, 200, &answer);
            if at.is_some() {
                return;
            }
        }
        panic!("the folder is not listed");
    }

    fn security_of(&mut self, local_id: &str) -> Option<DocumentSecurity> {
        let answer: LoadDocumentSummaryResponse =
            call_proto(&self.host, &mut self.state, LOAD, &asked_for(local_id)).unwrap();
        assert_eq!(answer.document.is_some(), answer.security.is_some());
        answer.security
    }

    fn security(&mut self) -> DocumentSecurity {
        self.security_of(NOTE).expect("the note")
    }
}

const BY_ALICE: &str = "Written by somebody else";
const FIRST: &str = "77777777-8888-4999-8aaa-bbbbbbbbbbb1";
const SECOND: &str = "77777777-8888-4999-8aaa-bbbbbbbbbbb2";

#[test]
fn updates_that_reuse_this_devices_peer_are_counted() {
    let mut device = Device::with_shared_note();
    assert_eq!(device.security().peer_preemption_count, 0);
    let peer = device.own_peer();
    let reused = [
        device.update_by_alice(FIRST, peer),
        device.update_by_alice(SECOND, peer),
    ];
    device.sync(&reused, |_| {});
    assert_eq!(device.security().peer_preemption_count, 2);
    // Notices of one note are not those of another.
    let _ = device.call(
        "saveDocument",
        &json!({ "localId": "other", "documentKind": "note", "containerId": CTR_ID,
            "organizationId": ORG_ID, "text": "Other", "runtimePeerSeed": RUNTIME_SEED }),
    );
    let other = device.security_of("other").expect("the other note");
    assert_eq!(other.peer_preemption_count, 0);
}

#[test]
fn an_update_with_a_peer_of_its_own_is_no_notice() {
    let mut device = Device::with_shared_note();
    let honest = device.update_by_alice(FIRST, 99_991);
    device.sync(&[honest], |_| {});
    let text = device.text();
    assert!(text.contains(BY_ALICE), "{text}");
    assert_eq!(device.security().peer_preemption_count, 0);
}

/// A new row holds the first epoch as a placeholder.
#[test]
fn an_access_epoch_is_only_named_with_the_signed_state_it_belongs_to() {
    let mut device = Device::with_shared_note();
    let row = device.row();
    assert_eq!((row.access_epoch, row.access_state_hash), (1, None));
    assert_eq!(device.security().access_epoch, None);

    device.sync(&[], |_| {});
    assert_eq!(device.security().access_epoch, Some(1));
    // A listing is not signed. It only makes this device ask for the signed state.
    device.list_folder(3);
    assert_eq!(device.security().access_epoch, Some(1));
}

#[test]
fn a_commit_position_is_only_named_if_the_server_keeps_one() {
    for (mode, sent, expected) in [("untracked", "0/0", None), ("tracked", "0/7", Some("0/7"))] {
        let mut device = Device::with_shared_note();
        device.sync(&[], |answer| {
            answer["commitLsn"] = json!(sent);
            answer["commitLsnMode"] = json!(mode);
        });
        assert_eq!(
            device.security().last_commit_lsn.as_deref(),
            expected,
            "{mode}"
        );
    }
}

/// Such a server says `0/0`, and the answer to a create is stored without its mode.
#[test]
fn a_note_made_here_has_no_commit_position_if_the_server_keeps_none() {
    for (mode, sent, expected) in [("untracked", "0/0", None), ("tracked", "0/7", Some("0/7"))] {
        let (host, mut state, actor) = setup_authed_engine(true);
        upsert_root(&host, &mut state);
        seed_local_doc(&host, &mut state, "local", "Written on this device");
        let root = build_container_fixture(&mut HostRng::new(&host), ORG_ID, ROOT_ID, &actor);
        let step = call_ok(&host, &mut state, "syncStep", &json!({}));
        let (id, _, url, _) = find_http_effect(&step).expect("the query for the folder");
        assert!(
            url.ends_with("/containers/writer-projections/query"),
            "{url}"
        );
        let served = projection_batch(ORG_ID, &[&root]);
        let step = deliver_http_json(&host, &mut state, id, 200, &served);
        let (id, _, url, body) = find_http_effect(&step).expect("the note is sent");
        assert!(url.ends_with("/documents"), "{url}");
        let mut answer = build_doc_create_ack(&body);
        assert!(answer["initialSync"].is_object(), "the text goes with it");
        answer["initialSync"]["commitLsn"] = json!(sent);
        answer["initialSync"]["commitLsnMode"] = json!(mode);
        let _ = deliver_http_json(&host, &mut state, id, 200, &answer);

        let answer: LoadDocumentSummaryResponse =
            call_proto(&host, &mut state, LOAD, &asked_for("local")).unwrap();
        assert!(answer.document.unwrap().document_id.is_some(), "{mode}");
        let security = answer.security.unwrap();
        assert_eq!(security.last_commit_lsn.as_deref(), expected, "{mode}");
    }
}

#[test]
fn a_note_that_was_never_sent_has_no_values() {
    let mut device = Device::with_shared_note();
    let _ = device.call(
        "saveDocument",
        &json!({ "localId": "local", "documentKind": "note", "containerId": CTR_ID,
            "organizationId": ORG_ID, "text": "Only here", "runtimePeerSeed": RUNTIME_SEED }),
    );
    assert_eq!(
        device.security_of("local"),
        Some(DocumentSecurity::default())
    );
    assert_eq!(device.security_of("no-such-note"), None);
}

#[test]
fn a_document_without_a_row_in_documents_has_no_values() {
    let mut device = super::seeded().unwrap();
    let answer: LoadDocumentSummaryResponse =
        device.call(LOAD, &asked_for("projection-only")).unwrap();
    assert!(answer.document.is_some());
    assert_eq!(answer.security, Some(DocumentSecurity::default()));
}

/// The values belong to the server copy that a reset takes away.
#[test]
fn a_reset_takes_the_values_away() {
    let mut device = Device::with_shared_note();
    let reused = device.update_by_alice(FIRST, device.own_peer());
    device.sync(&[reused], |answer| {
        answer["commitLsn"] = json!("0/7");
        answer["commitLsnMode"] = json!("tracked");
    });
    let before = device.security();
    assert_eq!(
        (
            before.access_epoch,
            before.last_commit_lsn.as_deref(),
            before.peer_preemption_count
        ),
        (Some(1), Some("0/7"), 1),
    );
    let _ = clear_remote_sync_state_proto(
        &device.host,
        &mut device.state,
        ORG_ID,
        Some("2026-04-08T00:00:00.000Z"),
        None,
    )
    .unwrap();
    assert_eq!(device.security(), DocumentSecurity::default());
}
