//! Before something is written in a folder shared with Bob, the engine asks him for his
//! devices. That counts for one connection only, so whatever starts a write has to know which
//! one there is.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::identity_pins::IdentityPinProvenance;
use tearleads_core::hash::sha256_bytes;
use tearleads_engine::auth::device_enrollment::decode_key_epoch_secrets;
use tearleads_engine::sync::crypto::derive_user_encryption_key_pair;
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::mutations::UserEncryptionTarget;

use crate::auth::tests_remote_org_removed_device::enroll_and_remove;
use crate::auth::tests_remote_pairing_fixtures::{
    MockAuthServer, RootKeys, TEST_USER_ID as BOB_ID,
};
use crate::auth::tests_session_root::pin_identity;
use crate::documents::tests_child_projection_fixtures::{
    Reader, build_shared_container_fixture, projection_batch,
};
use crate::documents::tests_moved_note_place::nothing_listed;
use crate::host_bridge::HostRng;
use crate::remote::tests_remote_mutations_fixtures::build_doc_create_ack;
use crate::session_state::WasmEngineState;
use crate::sync::intents::tests_intent_replay_extra::upsert_synced_ctr;
use crate::sync::tests_live_sync::{
    CTR_ID, DOC_ID, ORG_ID, RUNTIME_SEED, empty_sync_ok_response, seed_synced_note,
    setup_authed_engine,
};
use crate::sync::tests_live_sync_fixtures::{
    ContainerFixture, LiveActor, build_doc_projection_for_container, call_ok,
};
use crate::test_host::{
    NativeCallbackHost, find_send_http_effect, remote_container_mutation_proto, sync_step_proto,
};

const NOTE: &str = "known-note";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Write {
    /// The live sync of a note.
    Edit,
    /// A change that waits in the queue.
    NewNote,
    /// A change that the page waits for.
    Share,
}

/// Bob removed a device on his phone, so he has two keys. The folder names the first one.
struct Bob {
    /// What the server has of his devices.
    server: MockAuthServer,
    first: LiveActor,
}

impl Bob {
    fn new() -> Self {
        let mut server = MockAuthServer::new(BOB_ID);
        let devices = enroll_and_remove(&mut server, &RootKeys::new());
        let secrets = decode_key_epoch_secrets(&devices[1].key_epoch_secrets).unwrap();
        let public_key = derive_user_encryption_key_pair(&secrets[0])
            .unwrap()
            .public_key;
        let target = UserEncryptionTarget {
            user_id: BOB_ID.to_owned(),
            user_device_state_hash: devices[0].chain_state_hash.clone(),
            user_key_epoch: 1,
            key_fingerprint: hex_lower(&sha256_bytes(&public_key)),
            public_key,
        };
        Self {
            server,
            first: LiveActor {
                target,
                ..Self::root()
            },
        }
    }

    /// Bob with his root keys, which are those of [`RootKeys`].
    fn root() -> LiveActor {
        LiveActor::new(0x41, ORG_ID, BOB_ID, "bobs-phone")
    }
}

/// Alice's device with a folder that she shares with Bob, a note in it, and the server. That
/// one takes edits, says who Bob is, and fails to answer whatever else is not a read of the
/// folder or the note. So the folder gets no new key.
struct Device {
    host: NativeCallbackHost,
    state: WasmEngineState,
    actor: LiveActor,
    bob: Bob,
    folder: ContainerFixture,
    note: Value,
    requests: Vec<String>,
    notes_made: usize,
    /// Whether no new connection can be made.
    stays_disconnected: bool,
    /// Whether the server takes new notes.
    takes_new_notes: bool,
}

impl Device {
    fn new() -> Self {
        Self::sharing_with_strangers(0)
    }

    /// The folder is shared with so many people more, of whom the server says nothing.
    fn sharing_with_strangers(count: usize) -> Self {
        let (host, mut state, actor) = setup_authed_engine(true);
        upsert_synced_ctr(&host, &mut state, CTR_ID, None, "Shared", None);
        let bob = Bob::new();
        pin_identity(&host, &Bob::root(), IdentityPinProvenance::Link);
        let strangers = (0..count).map(|number| UserEncryptionTarget {
            user_id: format!("stranger-{number}"),
            ..bob.first.target.clone()
        });
        let strangers = Vec::from_iter(strangers);
        let mut readers = vec![
            Reader::Admin(&actor.target),
            Reader::Admin(&bob.first.target),
        ];
        readers.extend(strangers.iter().map(Reader::Read));
        let (folder, note) = {
            let rng = &mut HostRng::new(&host);
            let author = &actor.author;
            let folder =
                build_shared_container_fixture(rng, ORG_ID, CTR_ID, None, None, author, &readers);
            let note = build_doc_projection_for_container(
                rng, ORG_ID, CTR_ID, &folder, None, DOC_ID, &actor,
            );
            (folder, note)
        };
        let mut device = Self {
            host,
            state,
            actor,
            bob,
            folder,
            note: note.projection,
            requests: Vec::new(),
            notes_made: 0,
            stays_disconnected: false,
            takes_new_notes: false,
        };
        device.reconnect();
        seed_synced_note(&device.host, &mut device.state, NOTE, "first");
        device.open(NOTE);
        device
    }

    fn open(&mut self, local_id: &str) {
        let req = crate::test_host::open_session_req(local_id, RUNTIME_SEED, None, false);
        let _ = crate::test_host::open_session_proto(&self.host, &mut self.state, &req);
        self.run();
    }

    fn call(&mut self, method: &str, params: &Value) -> Value {
        call_ok(&self.host, &mut self.state, method, params)
    }

    fn disconnect(&mut self) {
        let _ = crate::test_host::sync_on_ws_close_proto(&self.host, &mut self.state, Some(1006));
    }

    fn reconnect(&mut self) {
        self.disconnect();
        self.host.advance_ms(60_000);
        self.run();
    }

    /// No new connection can be made after this.
    fn lose_connection(&mut self) {
        self.stays_disconnected = true;
        self.disconnect();
        // The server failed to answer the first new note, so the next one waits for a while.
        self.host.advance_ms(60_000);
    }

    /// Runs the engine until it has nothing left to do, while no time passes.
    fn run(&mut self) {
        for _ in 0..60 {
            let step = crate::test_host::sync_step_proto(&self.host, &mut self.state);
            if !self.go_on(step) {
                return;
            }
        }
        panic!("the engine never came to rest: {:?}", self.requests);
    }

    /// Does what the engine asks for in `step` and in what follows. Returns whether that was
    /// anything.
    fn go_on(&mut self, step: tearleads_proto::engine::v1::SyncStatus) -> bool {
        let mut steps = vec![step];
        let mut is_busy = false;
        while let Some(step) = steps.pop() {
            for eff in step.effects {
                let next = match eff.effect {
                    Some(tearleads_proto::engine::v1::host_effect::Effect::SendHttp(http)) => {
                        self.answer(&http)
                    }
                    Some(tearleads_proto::engine::v1::host_effect::Effect::ConnectWebSocket(_)) => {
                        crate::test_host::sync_on_ws_open_proto(&self.host, &mut self.state)
                    }
                    Some(tearleads_proto::engine::v1::host_effect::Effect::SendWebSocket(ws)) => {
                        let Some(tearleads_proto::engine::v1::send_web_socket_effect::Frame::Text(
                            ref text,
                        )) = ws.frame
                        else {
                            continue;
                        };
                        self.confirm(text)
                    }
                    _ => continue,
                };
                is_busy = true;
                steps.push(next);
            }
        }
        is_busy
    }

    fn answer(
        &mut self,
        http: &tearleads_proto::engine::v1::SendHttpEffect,
    ) -> tearleads_proto::engine::v1::SyncStatus {
        let body = crate::test_host::decode_send_http_body(http);
        let path = http.url.trim_start_matches("https://api.example");
        self.requests.push(path.to_owned());
        let (status, answer) = match path {
            "/auth/ws-ticket" if !self.stays_disconnected => (200, json!({ "ticket": "ws-again" })),
            "/containers/writer-projections/query" => {
                (200, projection_batch(ORG_ID, &[&self.folder]))
            }
            "/documents/writer-projections/query" => (200, self.note.clone()),
            "/containers/parent-lanes/query" | "/containers/documents/query" => {
                (200, nothing_listed(&body))
            }
            "/documents" if self.takes_new_notes => (200, build_doc_create_ack(&body)),
            path if path.starts_with("/auth/device-states/") => {
                self.bob.server.handle("GET", path, &Value::Null)
            }
            path if path.ends_with("/sync") => {
                let updates = body["outgoingUpdates"].as_array().unwrap().iter();
                let stored = updates.map(|update| update["id"].as_str().unwrap().to_owned());
                (200, empty_sync_ok_response(&stored.collect::<Vec<_>>()))
            }
            _ => (503, json!({ "error": "busy" })),
        };
        crate::test_host::deliver_http_json_proto(
            &self.host,
            &mut self.state,
            http.request_id,
            u32::from(status),
            &answer,
        )
    }

    /// The server confirms what the engine has declared.
    fn confirm(&mut self, declared: &str) -> tearleads_proto::engine::v1::SyncStatus {
        let mut frame: Value = serde_json::from_str(declared).unwrap();
        frame["type"] = json!(format!("{}_ack", frame["type"].as_str().unwrap()));
        frame["authorized"] = json!(true);
        crate::test_host::sync_on_ws_frame_proto(&self.host, &mut self.state, &frame.to_string())
    }

    fn edit(&mut self, local_id: &str, text: &str) {
        let _ = crate::test_host::apply_session_edit_proto(
            &self.host,
            &mut self.state,
            local_id,
            crate::test_host::set_text_edit(text),
            tearleads_proto::engine::v1::DocumentSessionCommitMode::Immediate,
        );
        self.run();
    }

    /// Writes once more, and returns how often the server was asked for Bob's devices.
    fn write(&mut self, write: Write) -> usize {
        let before = self.requests.len();
        self.notes_made += 1;
        let text = format!("text {}", self.notes_made);
        match write {
            Write::Edit => self.edit(NOTE, &text),
            Write::NewNote => {
                let note = json!({
                    "localId": text, "containerId": CTR_ID, "organizationId": ORG_ID,
                    "documentKind": "note", "title": text, "text": text,
                    "runtimePeerSeed": RUNTIME_SEED,
                });
                let _ = self.call("saveDocument", &note);
                self.run();
            }
            Write::Share => {
                let mut share =
                    tearleads_proto::engine::v1::RemoteContainerMutationRequest::default();
                share.operation =
                    tearleads_proto::engine::v1::RemoteContainerMutationOperation::Share as i32;
                share.author = Some(self.actor.proto_author());
                share.container_id = Some(CTR_ID.to_owned());
                share.subject_id = Some(BOB_ID.to_owned());
                share.access_level = Some("write".to_owned());
                let step = remote_container_mutation_proto(&self.host, &mut self.state, &share);
                let _ = self.go_on(step);
            }
        }
        let asked = format!("/auth/device-states/{BOB_ID}");
        let sent = self.requests[before..].iter();
        sent.filter(|path| path.starts_with(&asked)).count()
    }
    fn send_bob_hint(&mut self, key_epoch: u32) {
        let text = json!({
            "type": "user_key_epoch_changed",
            "userId": BOB_ID,
            "keyEpoch": key_epoch,
        })
        .to_string();
        let _ = crate::test_host::sync_on_ws_frame_proto(&self.host, &mut self.state, &text);
    }

    fn queue_note(&mut self, local_id: &str) {
        let save = json!({
            "localId": local_id, "containerId": CTR_ID, "organizationId": ORG_ID,
            "documentKind": "note", "title": local_id, "text": local_id,
            "runtimePeerSeed": RUNTIME_SEED,
        });
        let _ = self.call("saveDocument", &save);
    }

    fn finish_create_and_count_documents(
        &mut self,
        step: tearleads_proto::engine::v1::SyncStatus,
    ) -> usize {
        let before = self.requests.len();
        let _ = self.go_on(step);
        self.run();
        self.requests[before..]
            .iter()
            .filter(|path| *path == "/documents")
            .count()
    }
}

/// Bob may have removed a device since the connection was lost, and nobody would tell.
#[test]
fn whatever_starts_a_write_asks_again_after_the_connection_was_lost() {
    for write in [Write::Edit, Write::NewNote] {
        let mut device = Device::new();
        assert_eq!(device.write(Write::Edit), 0, "asked for the first text");
        assert_eq!(device.write(write), 0, "{write:?}: {:?}", device.requests);
        // The answer counts for as long as the connection does, and not only for a while.
        device.host.advance_ms(11 * 60_000);
        assert_eq!(device.write(write), 0, "{write:?}: {:?}", device.requests);
        device.lose_connection();
        assert_eq!(device.write(write), 1, "{write:?}: {:?}", device.requests);
    }
}

/// He may have replaced his key a moment ago, and the folder names an older one of his.
#[test]
fn a_share_asks_once_whom_it_is_for_however_often_he_was_asked() {
    let mut device = Device::new();
    for _ in 0..2 {
        assert_eq!(device.write(Write::Share), 1, "{:?}", device.requests);
        let last = device.requests.last().unwrap();
        assert!(last.ends_with(&format!("/{CTR_ID}/share")), "{last}");
    }
}

/// A change that the page or the queue makes may take 128 requests in all, and one that fails
/// forgets whom it has asked. So it must not use them up for its questions.
#[test]
fn a_new_note_goes_out_however_many_people_are_in_the_folder() {
    let mut device = Device::sharing_with_strangers(70);
    device.takes_new_notes = true;
    device.reconnect();
    // Bob has a newer key, so each note asks for one more, whom the folder's new key needs, and
    // goes on without that key.
    for people in [17, 17, 17] {
        let before = device.requests.len();
        let _ = device.write(Write::NewNote);
        let sent = &device.requests[before..];
        let count = |route: &str| sent.iter().filter(|path| path.starts_with(route)).count();
        let asked = count("/auth/device-states/") + count("/auth/user-identity/");
        assert_eq!(asked, people, "{sent:?}");
        let made = sent.iter().filter(|path| *path == "/documents");
        assert_eq!(made.count(), 1, "{sent:?}");
    }
}

/// What is typed after that goes to the document that the server has.
#[test]
fn a_new_note_is_made_once_however_often_it_is_edited() {
    let mut device = Device::new();
    device.takes_new_notes = true;
    let before = device.requests.len();
    let _ = device.write(Write::NewNote);
    let note = format!("text {}", device.notes_made);
    device.open(&note);
    for text in ["more", "and more"] {
        device.edit(&note, text);
    }
    let sent = &device.requests[before..];
    let made = sent.iter().filter(|path| *path == "/documents").count();
    let edits = sent.iter().filter(|path| path.ends_with("/sync")).count();
    assert_eq!((made, edits), (1, 2), "{sent:?}");
}

/// A realtime `user_key_epoch_changed` hint wakes the next pre-write chain read
/// without disconnecting or reading the org directory, and a forged hint causes
/// at most one verified read for that number.
#[test]
fn user_key_epoch_hint_wakes_pre_write_check_and_bounds_forged_epochs() {
    let mut device = Device::new();
    // Initial write asks Bob and caches his epoch-2 verified chain on the connection.
    assert_eq!(device.write(Write::Edit), 0, "first text already asked");
    assert_eq!(device.write(Write::Edit), 0);

    // Server sends a forged hint (epoch 999) while Bob's verified chain stays at epoch 2.
    device.send_bob_hint(999);
    // Next write verifies Bob's chain ONCE and sees epoch 2 (no rotation to 999).
    assert_eq!(device.write(Write::Edit), 1, "{:?}", device.requests);
    // Subsequent writes and duplicate forged hints trigger ZERO additional reads.
    assert_eq!(device.write(Write::Edit), 0, "{:?}", device.requests);
    device.send_bob_hint(999);
    assert_eq!(device.write(Write::Edit), 0, "{:?}", device.requests);

    // Disconnecting clears hinted epochs cleanly.
    device.lose_connection();
    assert!(
        device
            .state
            .sync
            .as_ref()
            .unwrap()
            .hinted_user_key_epochs
            .is_empty()
    );
}

/// A `user_key_epoch_changed` hint arriving while a tape-replayed write
/// (`NewNote`) is mid-flight must not make that write's replay diverge, and
/// must still wake the very next write once the in-flight write finishes.
#[test]
fn mid_flight_key_epoch_hint_does_not_diverge_in_flight_write_and_wakes_next_write() {
    let mut device = Device::new();
    device.takes_new_notes = true;
    assert_eq!(device.write(Write::Edit), 0);

    device.queue_note("mid-flight-hint-note");
    let step = sync_step_proto(&device.host, &mut device.state);
    assert!(
        find_send_http_effect(&step).is_some(),
        "expected in-flight HTTP request for NewNote: {step:?}"
    );

    // Deliver a forged key-epoch hint WHILE the write tape is in flight.
    device.send_bob_hint(999);

    // Complete the in-flight write: it must NOT diverge and must create the doc.
    assert_eq!(device.finish_create_and_count_documents(step), 1);

    // Once committed, the live hint wakes the very next write ONCE.
    assert_eq!(device.write(Write::Edit), 1, "{:?}", device.requests);
    assert_eq!(device.write(Write::Edit), 0, "{:?}", device.requests);
}

/// Closing the WebSocket while a hinted write is mid-flight must not clear the
/// in-flight tape's snapshot and cause replay divergence.
#[test]
fn mid_flight_ws_close_does_not_diverge_hinted_write() {
    let mut device = Device::new();
    device.takes_new_notes = true;
    assert_eq!(device.write(Write::Edit), 0);

    // Arm a hint BEFORE starting the write so the tape asks for Bob's chain.
    device.send_bob_hint(999);
    device.queue_note("mid-flight-close-note");

    // Advance past writer-projections/query until the hinted device-state read yields.
    let mut step = sync_step_proto(&device.host, &mut device.state);
    let asked_bob = format!("/auth/device-states/{BOB_ID}");
    for _ in 0..4 {
        let http = find_send_http_effect(&step)
            .expect("expected HTTP effect")
            .clone();
        if http.url.contains(&asked_bob) {
            break;
        }
        step = device.answer(&http);
    }
    let http = find_send_http_effect(&step).expect("expected hinted device-state read");
    assert!(
        http.url.contains(&asked_bob),
        "expected {asked_bob}, got {}",
        http.url
    );

    // Disconnect WS mid-flight (clearing live hinted epochs) before answering Bob's chain.
    device.stays_disconnected = true;
    device.disconnect();
    assert!(
        device
            .state
            .sync
            .as_ref()
            .unwrap()
            .hinted_user_key_epochs
            .is_empty()
    );
    assert_eq!(device.finish_create_and_count_documents(step), 1);
}
