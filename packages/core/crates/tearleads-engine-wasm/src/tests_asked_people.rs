//! Before something is written in a folder shared with Bob, the engine asks him for his
//! devices. That counts for one connection only, so whatever starts a write has to know which
//! one there is.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};

use crate::host_bridge::HostRng;
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests_child_projection_fixtures::{build_container_fixture_impl, projection_batch};
use crate::tests_intent_replay_extra::upsert_synced_ctr;
use crate::tests_live_sync::{
    CTR_ID, DOC_ID, ORG_ID, RUNTIME_SEED, empty_sync_ok_response, seed_synced_note,
    setup_authed_engine,
};
use crate::tests_live_sync_fixtures::{
    ContainerFixture, LiveActor, build_doc_projection_for_container, call_ok, deliver_http_json,
    find_http_effect,
};
use crate::tests_moved_note_place::nothing_listed;

const BOB_ID: &str = "66666666-7777-4888-8999-aaaaaaaaaaaa";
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

/// Alice's device with a folder that she shares with Bob, a note in it, and the server. That
/// one takes edits, and fails to answer whatever else is not a read of these two.
struct Device {
    host: NativeCallbackHost,
    state: WasmEngineState,
    actor: LiveActor,
    folder: ContainerFixture,
    note: Value,
    requests: Vec<String>,
    notes_made: usize,
    /// Whether no new connection can be made.
    stays_disconnected: bool,
}

impl Device {
    fn new() -> Self {
        let (host, mut state, actor) = setup_authed_engine(true);
        upsert_synced_ctr(&host, &mut state, CTR_ID, None, "Shared", None);
        let bob = LiveActor::new(9, ORG_ID, BOB_ID, "bobs-device");
        let (folder, note) = {
            let rng = &mut HostRng::new(&host);
            let folder =
                build_container_fixture_impl(rng, ORG_ID, CTR_ID, None, None, &actor, Some(&bob));
            let note = build_doc_projection_for_container(
                rng, ORG_ID, CTR_ID, &folder, None, DOC_ID, &actor,
            );
            (folder, note)
        };
        let mut device = Self {
            host,
            state,
            actor,
            folder,
            note: note.projection,
            requests: Vec::new(),
            notes_made: 0,
            stays_disconnected: false,
        };
        device.reconnect();
        seed_synced_note(&device.host, &mut device.state, NOTE, "first");
        let session =
            json!({ "appKind": "documents", "localId": NOTE, "runtimePeerSeed": RUNTIME_SEED });
        let _ = device.call("openDocumentSession", &session);
        device.run();
        device
    }

    fn call(&mut self, method: &str, params: &Value) -> Value {
        call_ok(&self.host, &mut self.state, method, params)
    }

    fn disconnect(&mut self) {
        let _ = self.call("syncOnWsClose", &json!({ "code": 1006 }));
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
            let step = self.call("syncStep", &json!({}));
            if !self.go_on(step) {
                return;
            }
        }
        panic!("the engine never came to rest: {:?}", self.requests);
    }

    /// Does what the engine asks for in `step` and in what follows. Returns whether that was
    /// anything.
    fn go_on(&mut self, step: Value) -> bool {
        let mut steps = vec![step];
        let mut is_busy = false;
        while let Some(step) = steps.pop() {
            for effect in step["effects"].as_array().into_iter().flatten() {
                let next = match effect["type"].as_str().unwrap() {
                    "sendHttp" => self.answer(effect),
                    "connectWebSocket" => self.call("syncOnWsOpen", &json!({})),
                    "sendWebSocket" => self.confirm(effect["text"].as_str().unwrap()),
                    _ => continue,
                };
                is_busy = true;
                steps.push(next);
            }
        }
        is_busy
    }

    fn answer(&mut self, effect: &Value) -> Value {
        let sent = json!({ "effects": [effect] });
        let (id, _, url, body) = find_http_effect(&sent).unwrap();
        let path = url.trim_start_matches("https://api.example");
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
            path if path.ends_with(&format!("/{DOC_ID}/sync")) => {
                let updates = body["outgoingUpdates"].as_array().unwrap().iter();
                let stored = updates.map(|update| update["id"].as_str().unwrap().to_owned());
                (200, empty_sync_ok_response(&stored.collect::<Vec<_>>()))
            }
            _ => (503, json!({ "error": "busy" })),
        };
        deliver_http_json(&self.host, &mut self.state, id, status, &answer)
    }

    /// The server confirms what the engine has declared.
    fn confirm(&mut self, declared: &str) -> Value {
        let mut frame: Value = serde_json::from_str(declared).unwrap();
        frame["type"] = json!(format!("{}_ack", frame["type"].as_str().unwrap()));
        frame["authorized"] = json!(true);
        self.call("syncOnWsFrame", &json!({ "text": frame.to_string() }))
    }

    /// The engine learns of a newer key of Bob's, so that his next share needs a new key for
    /// the folder first.
    fn learn_of_bobs_newer_key(&mut self) {
        let credentials = self.credentials_with_bobs_newer_key();
        let step = self.call("syncInstallCredentials", &credentials);
        let _ = self.go_on(step);
    }

    fn credentials_with_bobs_newer_key(&self) -> Value {
        let mut credentials = self.actor.credentials_json(RUNTIME_SEED);
        let newer = LiveActor::new(11, ORG_ID, BOB_ID, "bobs-device").credentials_json("");
        let mut newer = newer["userTargets"][0].clone();
        newer["userKeyEpoch"] = json!(2);
        credentials["userTargets"]
            .as_array_mut()
            .unwrap()
            .push(newer);
        credentials
    }

    /// Writes once more, and returns how often the server was asked who Bob is. It never says
    /// so, and his devices are asked for after that.
    fn write(&mut self, write: Write) -> usize {
        let before = self.requests.len();
        self.notes_made += 1;
        let text = format!("text {}", self.notes_made);
        match write {
            Write::Edit => {
                let edit = json!({
                    "localId": NOTE, "commitMode": "immediate",
                    "edit": { "kind": "setText", "text": text },
                });
                let _ = self.call("applyDocumentSessionEdit", &edit);
                self.run();
            }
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
                let mut share = self.credentials_with_bobs_newer_key();
                let batch = projection_batch(ORG_ID, &[&self.folder]);
                share["operation"] = json!("share");
                share["containerId"] = json!(CTR_ID);
                share["projection"] = batch["results"][0]["projection"].clone();
                share["projection"]["path"] = json!([self.folder.bundle]);
                share["projection"]["policyEvidence"] = json!({ "organizationPayloads": [] });
                share["recipient"] =
                    json!({ "kind": "user", "userId": BOB_ID, "accessLevel": "admin" });
                let step = self.call("remoteContainerMutation", &share);
                let _ = self.go_on(step);
            }
        }
        let asked = format!("/auth/user-identity/{BOB_ID}");
        let sent = self.requests[before..].iter();
        sent.filter(|path| **path == asked).count()
    }
}

/// Bob may have removed a device since the connection was lost, and nobody would tell.
#[test]
fn whatever_starts_a_write_asks_again_after_the_connection_was_lost() {
    for write in [Write::Edit, Write::NewNote] {
        let mut device = Device::new();
        assert_eq!(device.write(Write::Edit), 0, "asked for the first text");
        assert_eq!(device.write(write), 0, "{write:?}: {:?}", device.requests);
        device.lose_connection();
        assert_eq!(device.write(write), 1, "{write:?}: {:?}", device.requests);
    }
}

/// A share asks for Bob in any case. If it did not know that the connection was lost, its
/// question would count for the lost one, and the next write would ask again.
#[test]
fn what_a_share_asks_after_the_connection_was_lost_counts_for_the_next_write() {
    let mut device = Device::new();
    device.learn_of_bobs_newer_key();
    device.lose_connection();
    assert!(device.write(Write::Share) > 0, "{:?}", device.requests);
    assert_eq!(device.write(Write::Edit), 0, "{:?}", device.requests);
}
