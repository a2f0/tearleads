//! A folder that the server keeps refusing to create holds back only what needs
//! it: edits of other notes go out and come in between two tries.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::documents::get_document;

use crate::WasmEngineState;
use crate::host_bridge::HostStoragePort;
use crate::test_host::NativeCallbackHost;
use crate::tests_intent_replay_and_seed::wrap_container_projection_batch;
use crate::tests_live_sync::{
    CTR_ID, DOC_ID, ORG_ID, RUNTIME_SEED, build_remote_signed_update, empty_sync_ok_response,
    seed_synced_note, setup_authed_engine,
};
use crate::tests_live_sync_fixtures::{
    build_doc_projection_fixture, call_ok, deliver_http_json, find_http_effect,
};
use crate::tests_mutations::{ROOT_ID, upsert_root};

const NOTE: &str = "known-note";
const NEW_NOTE: &str = "new-note";
const CREATE: &str = "/containers/with-metadata-document";
const SYNC: &str = "/documents/33333333-4444-4555-8666-777777777777/sync";
const REMOTE_UPDATE_ID: &str = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
/// Longer than any pause between two tries.
const UNTIL_NEXT_TRY_MS: u64 = 60_000;

/// A server that cannot create folders and does everything else.
struct Device {
    host: NativeCallbackHost,
    state: WasmEngineState,
    root: Value,
    note: Value,
    incoming: Option<Value>,
}

impl Device {
    fn call(&mut self, method: &str, params: &Value) -> Value {
        call_ok(&self.host, &mut self.state, method, params)
    }

    fn edit(&mut self, text: &str) {
        let edit = json!({
            "localId": NOTE, "commitMode": "immediate",
            "edit": { "kind": "setText", "text": text },
        });
        let _ = self.call("applyDocumentSessionEdit", &edit);
    }

    /// Syncs until nothing is asked for any more. Returns what was created or
    /// synced, in order. No time passes.
    fn sync(&mut self) -> Vec<String> {
        let mut asked = Vec::new();
        let mut step = self.call("syncStep", &json!({}));
        while let Some((id, _, url, body)) = find_http_effect(&step) {
            let path = url.trim_start_matches("https://api.example");
            let (status, answer) = match path {
                "/containers/writer-projections/query" => (200, self.root.clone()),
                "/documents/writer-projections/query" => (200, self.note.clone()),
                CREATE => (503, json!({ "error": "later" })),
                SYNC => (200, self.sync_answer(&body)),
                _ => panic!("{path}"),
            };
            if path == CREATE || path == SYNC {
                asked.push(path.to_owned());
            }
            step = deliver_http_json(&self.host, &mut self.state, id, status, &answer);
        }
        asked
    }

    fn sync_answer(&mut self, body: &Value) -> Value {
        let updates = body["outgoingUpdates"].as_array().unwrap().iter();
        let stored: Vec<String> = updates
            .map(|update| update["id"].as_str().unwrap().to_owned())
            .collect();
        let mut answer = empty_sync_ok_response(&stored);
        if let Some(update) = self.incoming.take() {
            answer["updates"] = json!([update]);
            answer["pullPage"]["throughUpdateCount"] = json!(1);
            answer["pullPage"]["throughUpdateId"] = json!(REMOTE_UPDATE_ID);
        }
        answer
    }

    fn unsent_updates(&mut self) -> usize {
        let pending = self.call("listPendingWrites", &json!({}));
        pending.to_string().matches(NOTE).count()
    }
}

#[test]
fn a_folder_that_cannot_be_created_holds_back_no_other_note() {
    let (host, mut state, actor) = setup_authed_engine(true);
    upsert_root(&host, &mut state);
    let meta_doc = "30000000-0000-4000-8000-000000000010";
    let root = build_doc_projection_fixture(&host, ORG_ID, ROOT_ID, meta_doc, &actor);
    let note = build_doc_projection_fixture(&host, ORG_ID, CTR_ID, DOC_ID, &actor);
    let incoming = build_remote_signed_update(
        &host,
        ORG_ID,
        DOC_ID,
        REMOTE_UPDATE_ID,
        "from a peer",
        &actor,
        &note,
    );
    let mut device = Device {
        root: wrap_container_projection_batch(&root.projection, ROOT_ID),
        note: note.projection.clone(),
        incoming: None,
        host,
        state,
    };
    let folder = device.call(
        "createChildContainer",
        &json!({
            "parentId": ROOT_ID, "organizationId": ORG_ID, "name": "Planned",
            "runtimePeerSeed": RUNTIME_SEED,
        }),
    );
    let new_note = json!({
        "localId": NEW_NOTE, "containerId": folder["container"]["id"], "organizationId": ORG_ID,
        "documentKind": "note", "title": "new", "text": "new", "runtimePeerSeed": RUNTIME_SEED,
    });
    let _ = device.call("saveDocument", &new_note);
    seed_synced_note(&device.host, &mut device.state, NOTE, "first");
    let session =
        json!({ "appKind": "documents", "localId": NOTE, "runtimePeerSeed": RUNTIME_SEED });
    let _ = device.call("openDocumentSession", &session);

    for text in ["second", "third", "fourth"] {
        // The folder goes first when it is due, and its failure stops nothing.
        device.edit(text);
        assert_eq!(device.sync(), [CREATE, SYNC], "{text}");
        // Until its next try, notes are sent and read without it.
        device.edit(&format!("{text}, corrected"));
        assert_eq!(device.sync(), [SYNC], "{text}");
        assert_eq!(device.unsent_updates(), 0, "{text}");
        device.host.advance_ms(UNTIL_NEXT_TRY_MS);
    }

    let _ = device.sync();
    device.incoming = Some(incoming);
    let hint = json!({ "localId": NOTE, "documentId": DOC_ID });
    let _ = device.call("syncRequestDocumentSync", &hint);
    assert_eq!(device.sync(), [SYNC]);
    let read = json!({ "appKind": "documents", "localId": NOTE });
    let read = device.call("readDocument", &read);
    assert!(
        read["text"].as_str().unwrap().contains("from a peer"),
        "{read}"
    );

    // What is in the folder still waits for it.
    let mut storage = HostStoragePort::new(&device.host);
    let waiting = get_document(&mut storage, "documents", NEW_NOTE).unwrap();
    assert_eq!(waiting.unwrap().document_id, None);
}
