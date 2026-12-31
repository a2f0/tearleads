//! A folder change that the server keeps refusing holds back only what it
//! concerns. Other notes go out and come in between two tries, and what is
//! written in a note that is being moved never goes out for its old place.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::documents::get_document;
use tearleads_proto::engine::v1::{
    CancelContainerMoveRequest, CancelContainerMoveResponse, MoveContainerRequest,
    MoveContainerResponse, PendingWriteOperationKind,
};

use crate::WasmEngineState;
use crate::containers::tests_proto_containers::ctr_rpc;
use crate::documents::tests_child_projection_fixtures::{
    build_container_fixture, build_container_fixture_impl, build_folder_with_note_and_metadata,
    projection_batch,
};
use crate::documents::tests_moved_note_place::nothing_listed;
use crate::host_bridge::{HostRng, HostStoragePort};
use crate::remote::tests_mutations::{ROOT_ID, mark_container_synced};
use crate::sync::intents::tests_intent_replay_extra::upsert_synced_ctr;
use crate::sync::tests_live_sync::{
    CTR_ID, DOC_ID, ORG_ID, RUNTIME_SEED, build_remote_signed_update, empty_sync_ok_response,
    seed_synced_note, setup_acknowledged_engine, start_authed_engine,
};
use crate::sync::tests_live_sync_attach::seed_pending_attachment_doc;
use crate::sync::tests_live_sync_fixtures::{
    ContainerFixture, LiveActor, call_ok, deliver_http_json, find_http_effect,
};
use crate::test_host::{
    NativeCallbackHost, list_pending_writes_proto, read_document_proto, rename_container_proto,
};
use crate::tests_proto_dispatch::call_proto;

#[path = "tests_changes_into_moved_folders.rs"]
mod into_moved_folders;
#[path = "tests_refused_note_moves.rs"]
mod refused_note_moves;

const NOTE: &str = "known-note";
const NEW_NOTE: &str = "new-note";
const ARCHIVE: &str = "20000000-0000-4000-8000-000000000077";
const OUTER: &str = "20000000-0000-4000-8000-000000000078";
const REMOTE_UPDATE_ID: &str = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
/// Longer than any pause between two tries.
const UNTIL_NEXT_TRY_MS: u64 = 60_000;

/// A device with one synced note in a synced folder, and its server, which takes
/// every edit and refuses every change of folders.
struct Device {
    host: NativeCallbackHost,
    state: WasmEngineState,
    actor: LiveActor,
    root: Value,
    folder: Value,
    outer: Option<Value>,
    note: Value,
    incoming: Option<Value>,
    delivered_incoming: bool,
    refusal: u16,
    refusal_code: Option<&'static str>,
    refuse_note_read: bool,
}

impl Device {
    fn new() -> Self {
        let (host, mut state, actor) = setup_acknowledged_engine();
        upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
        upsert_synced_ctr(&host, &mut state, CTR_ID, Some(ROOT_ID), "Shared", None);
        upsert_synced_ctr(&host, &mut state, ARCHIVE, Some(ROOT_ID), "Archive", None);
        let root = build_container_fixture(&mut HostRng::new(&host), ORG_ID, ROOT_ID, &actor);
        seed_synced_note(&host, &mut state, NOTE, "first");
        let mut device = Self {
            root: projection_batch(ORG_ID, &[&root]),
            folder: Value::Null,
            outer: None,
            note: Value::Null,
            incoming: None,
            delivered_incoming: false,
            refusal: 503,
            refusal_code: None,
            refuse_note_read: false,
            host,
            state,
            actor,
        };
        device.sign_folder_below(&[(ROOT_ID, &root)]);
        let req = crate::test_host::open_session_req(NOTE, RUNTIME_SEED, None, false);
        let _ = crate::test_host::open_session_proto(&device.host, &mut device.state, &req);
        device
    }

    /// The server has the folder and its note below `above`, root first.
    fn sign_folder_below(&mut self, above: &[(&str, &ContainerFixture)]) {
        let (host, actor) = (&self.host, &self.actor);
        let (folder, note) =
            build_folder_with_note_and_metadata(host, ORG_ID, CTR_ID, DOC_ID, above, actor);
        let (id, text) = (REMOTE_UPDATE_ID, "from a peer");
        let incoming = build_remote_signed_update(host, ORG_ID, DOC_ID, id, text, actor, &note);
        self.incoming = Some(incoming);
        self.folder = folder;
        self.note = note.projection;
    }

    fn call(&mut self, method: &str, params: &Value) -> Value {
        call_ok(&self.host, &mut self.state, method, params)
    }

    fn edit(&mut self, text: &str) {
        let _ = crate::test_host::apply_session_edit_proto(
            &self.host,
            &mut self.state,
            NOTE,
            crate::test_host::set_text_edit(text),
            tearleads_proto::engine::v1::DocumentSessionCommitMode::Immediate,
        );
    }

    fn create_folder(&mut self) -> Value {
        json!(crate::test_host::create_child_id_proto(
            &self.host,
            &mut self.state,
            ROOT_ID,
            Some(ORG_ID),
            "Planned",
            RUNTIME_SEED,
        ))
    }

    fn save_new_note(&mut self, container_id: &Value) {
        let note = json!({
            "localId": NEW_NOTE, "containerId": container_id, "organizationId": ORG_ID,
            "documentKind": "note", "title": "new", "text": "new",
            "runtimePeerSeed": RUNTIME_SEED,
        });
        let _ = self.call("saveDocument", &note);
    }

    /// Syncs until nothing is asked for any more, while no time passes. Returns
    /// what was asked for, in order and without the reads of keys.
    fn sync(&mut self) -> Vec<&'static str> {
        let step = self.call("syncStep", &json!({}));
        self.sync_from(step)
    }

    fn sync_from(&mut self, mut step: Value) -> Vec<&'static str> {
        let mut asked = Vec::new();
        while let Some((id, _, url, body)) = find_http_effect(&step) {
            let path = url.trim_start_matches("https://api.example");
            let edits = body["outgoingUpdates"].as_array().map_or(0, Vec::len);
            let (name, status, answer) = match path {
                "/containers/writer-projections/query" if body.to_string().contains(ARCHIVE) => {
                    ("move", self.refusal, self.refusal_body())
                }
                "/containers/writer-projections/query" if body.to_string().contains(CTR_ID) => {
                    let mut batch = self.folder.clone();
                    if body.to_string().contains(ROOT_ID) {
                        batch["results"]
                            .as_array_mut()
                            .unwrap()
                            .push(self.root["results"][0].clone());
                    }
                    ("", 200, batch)
                }
                "/containers/writer-projections/query" if body.to_string().contains(OUTER) => {
                    match self.outer.clone() {
                        Some(outer) => ("", 200, outer),
                        None => ("move", self.refusal, self.refusal_body()),
                    }
                }
                "/containers/writer-projections/query" => ("", 200, self.root.clone()),
                "/documents/writer-projections/query" if self.refuse_note_read => {
                    self.refuse_note_read = false;
                    ("move", self.refusal, json!({ "error": "no" }))
                }
                "/documents/writer-projections/query" => ("", 200, self.note.clone()),
                "/containers/documents/query" => ("", 200, nothing_listed(&body)),
                path if path.ends_with("/attachments") => ("", 200, json!({ "attachments": [] })),
                path if path.ends_with("/sync") => {
                    let name = if edits > 0 { "send" } else { "read" };
                    let doc_id = path.split('/').nth(2).unwrap();
                    (name, 200, self.sync_answer(doc_id, &body))
                }
                path => (change(path), self.refusal, self.refusal_body()),
            };
            if !name.is_empty() {
                asked.push(name);
            }
            step = deliver_http_json(&self.host, &mut self.state, id, status, &answer);
        }
        asked
    }

    fn refusal_body(&self) -> Value {
        match self.refusal_code {
            Some(code) => json!({ "code": code, "error": "no" }),
            None => json!({ "error": "no" }),
        }
    }

    fn sync_answer(&mut self, doc_id: &str, body: &Value) -> Value {
        let updates = body["outgoingUpdates"].as_array().unwrap().iter();
        let stored: Vec<String> = updates
            .map(|update| update["id"].as_str().unwrap().to_owned())
            .collect();
        let mut answer = empty_sync_ok_response(&stored);
        answer["documentId"] = json!(doc_id);
        if doc_id == DOC_ID {
            if stored.is_empty()
                && let Some(update) = self.incoming.take()
            {
                self.delivered_incoming = true;
                answer["updates"] = json!([update]);
            }
            if self.delivered_incoming {
                answer["pullPage"]["throughUpdateCount"] = json!(1);
                answer["pullPage"]["throughUpdateId"] = json!(REMOTE_UPDATE_ID);
            }
        }
        answer
    }

    fn has_unsent_edits(&mut self) -> bool {
        let mut storage = HostStoragePort::new(&self.host);
        !tearleads_client::repos::history::list_queued_history_updates(
            &mut storage,
            "documents",
            NOTE,
        )
        .unwrap()
        .is_empty()
    }

    fn text(&mut self) -> String {
        read_document_proto(&self.host, &mut self.state, NOTE)
            .unwrap()
            .text
            .clone()
    }

    fn new_note_is_on_the_server(&self) -> bool {
        let mut storage = HostStoragePort::new(&self.host);
        let note = get_document(&mut storage, "documents", NEW_NOTE).unwrap();
        note.unwrap().document_id.is_some()
    }

    fn move_note(&mut self, from: &str, to: &str) {
        let moved = crate::test_host::relink_document_proto(
            &self.host,
            &mut self.state,
            &crate::test_host::relink_replace_req(NOTE, Some(from), to),
        )
        .unwrap();
        assert!(moved.changed);
    }

    fn move_folder(&mut self) {
        self.move_folder_to(CTR_ID, ARCHIVE);
    }

    fn move_folder_to(&mut self, container_id: &str, parent_id: &str) {
        assert!(self.moved_folder(container_id, parent_id).intent_enqueued);
        self.host.advance_ms(1);
    }

    fn moved_folder(&mut self, container_id: &str, parent_id: &str) -> MoveContainerResponse {
        let request = MoveContainerRequest {
            container_id: container_id.to_owned(),
            target_parent_id: parent_id.to_owned(),
        };
        let method = ctr_rpc("MoveContainer");
        call_proto(&self.host, &mut self.state, &method, &request).unwrap()
    }

    fn put_folder_into_outer(&mut self) {
        let (host, state) = (&self.host, &mut self.state);
        upsert_synced_ctr(host, state, OUTER, Some(ROOT_ID), "Outer", None);
        upsert_synced_ctr(host, state, CTR_ID, Some(OUTER), "Shared", None);
        let (rng, actor) = (&mut HostRng::new(host), &self.actor);
        let root = build_container_fixture(rng, ORG_ID, ROOT_ID, actor);
        let parent = Some((ROOT_ID, &root));
        let outer = build_container_fixture_impl(rng, ORG_ID, OUTER, parent, None, actor, None);
        self.root = projection_batch(ORG_ID, &[&root]);
        self.outer = Some(projection_batch(ORG_ID, &[&root, &outer]));
        self.sign_folder_below(&[(ROOT_ID, &root), (OUTER, &outer)]);
    }

    /// Why a note's waiting text or file is not sent, as the app is told.
    fn reason(&mut self, list: &str, local_id: &str) -> Option<String> {
        let kind = match list {
            "queuedUpdates" => PendingWriteOperationKind::Update,
            "pendingAttachments" => PendingWriteOperationKind::Attachment,
            other => panic!("unexpected pending list '{other}'"),
        };
        let pending = list_pending_writes_proto(&self.host, &mut self.state, None);
        let item = pending
            .items
            .iter()
            .find(|entry| entry.local_id == local_id)
            .unwrap_or_else(|| panic!("{list}: {local_id}"));
        item.operations
            .iter()
            .find(|op| op.kind() == kind)
            .unwrap_or_else(|| panic!("{list}: {local_id}: {item:?}"))
            .refusal_code
            .clone()
    }

    fn cancel_move_of(&mut self, container_id: &str) {
        let request = CancelContainerMoveRequest {
            container_id: container_id.to_owned(),
        };
        let method = ctr_rpc("CancelContainerMove");
        let done: CancelContainerMoveResponse =
            call_proto(&self.host, &mut self.state, &method, &request).unwrap();
        assert!(done.cancelled);
    }
}

fn change(path: &str) -> &'static str {
    match path {
        p if p.ends_with("/containers/with-metadata-document") => "create folder",
        p if p.ends_with("/documents") => "create note",
        p if p.ends_with("/blobs/stages/multipart") => "upload file",
        _ => panic!("{path}"),
    }
}

#[test]
fn a_folder_that_cannot_be_created_holds_back_no_other_note() {
    let mut device = Device::new();
    let _ = device.sync();
    let folder = device.create_folder();
    device.save_new_note(&folder);

    for text in ["second", "third", "fourth"] {
        // The folder goes first when it is due, and its failure stops nothing.
        device.edit(text);
        assert_eq!(device.sync(), ["create folder", "send"], "{text}");
        // Until its next try, notes are sent and read without it.
        device.edit(&format!("{text}, corrected"));
        assert_eq!(device.sync(), ["send"], "{text}");
        assert!(!device.has_unsent_edits(), "{text}");
        device.host.advance_ms(UNTIL_NEXT_TRY_MS);
    }

    // What is in the folder still waits for it.
    assert!(!device.new_note_is_on_the_server());
}

#[test]
fn a_folder_that_cannot_be_created_holds_back_no_answer_from_others() {
    let mut device = Device::new();
    let incoming = device.incoming.take();
    let _ = device.sync();
    let _ = device.create_folder();
    assert_eq!(device.sync(), ["create folder"]);

    device.incoming = incoming;
    let hint = json!({ "localId": NOTE, "documentId": DOC_ID });
    let _ = device.call("syncRequestDocumentSync", &hint);
    assert_eq!(device.sync(), ["read"]);
    assert!(device.text().contains("from a peer"), "{}", device.text());
}

#[test]
fn a_moved_note_is_only_read_until_its_move_is_settled() {
    let mut device = Device::new();
    let incoming = device.incoming.take();
    let _ = device.sync();
    device.move_note(CTR_ID, ARCHIVE);
    device.incoming = incoming;
    device.edit("private");
    assert_eq!(device.sync(), ["move", "read"]);
    assert!(device.text().contains("from a peer"), "{}", device.text());

    for text in ["private, corrected", "private, corrected twice"] {
        device.edit(text);
        assert_eq!(device.sync(), ["read"], "{text}");
        assert!(device.has_unsent_edits(), "{text}");
        device.host.advance_ms(UNTIL_NEXT_TRY_MS);
        assert_eq!(device.sync(), ["move"], "{text}");
    }

    // Taken back: the next try finds the note where the server has it.
    device.move_note(ARCHIVE, CTR_ID);
    assert_eq!(device.sync(), [""; 0]);
    device.host.advance_ms(UNTIL_NEXT_TRY_MS);
    assert_eq!(device.sync(), ["send"]);
    assert!(!device.has_unsent_edits());
}

#[test]
fn a_note_waits_for_a_new_folder_that_it_was_moved_into() {
    let mut device = Device::new();
    let _ = device.sync();
    let folder = device.create_folder();
    // Written before the move: the old folder must not get it either.
    device.edit("private");
    device.move_note(CTR_ID, folder.as_str().unwrap());
    assert_eq!(device.sync(), ["create folder", "read"]);
    device.edit("private, corrected");
    assert_eq!(device.sync(), ["read"]);
    assert!(device.has_unsent_edits());
}

#[test]
fn notes_below_a_moved_folder_wait_until_the_move_is_settled() {
    // A refused move stays refused, so nothing but cancelling it ends the wait.
    for refusal in [503, 403] {
        let mut device = Device::new();
        let _ = device.sync();
        device.refusal = refusal;
        device.move_folder();
        device.edit("private");
        device.save_new_note(&json!(CTR_ID));
        assert_eq!(device.sync(), ["move", "read"], "{refusal}");
        device.edit("private, corrected");
        assert_eq!(device.sync(), ["read"], "{refusal}");
        assert!(device.has_unsent_edits(), "{refusal}");
        assert!(!device.new_note_is_on_the_server(), "{refusal}");
        // A move that is still tried is no reason for the user to act.
        let expected = (refusal == 403).then_some("folder_move_refused");
        assert_eq!(device.reason("queuedUpdates", NOTE).as_deref(), expected);
        assert_eq!(
            device.reason("queuedUpdates", NEW_NOTE).as_deref(),
            expected
        );

        device.cancel_move_of(CTR_ID);
        if refusal == 503 {
            assert_eq!(device.sync(), [""; 0], "{refusal}");
            device.host.advance_ms(UNTIL_NEXT_TRY_MS);
        }
        let mut asked = device.sync();
        assert!(asked.contains(&"send"), "{refusal}: {asked:?}");
        assert!(!device.has_unsent_edits(), "{refusal}");
        // New notes go with the folders, whose next try may still be ahead.
        device.host.advance_ms(UNTIL_NEXT_TRY_MS);
        asked.extend(device.sync());
        assert!(asked.contains(&"create note"), "{refusal}: {asked:?}");
    }
}

#[test]
fn the_name_of_a_moved_folder_waits_until_the_move_is_settled() {
    let mut device = Device::new();
    let _ = device.sync();
    mark_container_synced(&device.host, CTR_ID, &format!("meta-{CTR_ID}"));
    device.move_folder();
    let _ = rename_container_proto(
        &device.host,
        &mut device.state,
        CTR_ID,
        "Private",
        RUNTIME_SEED,
        None,
    )
    .unwrap();
    assert_eq!(device.sync(), ["move", "read"]);

    device.cancel_move_of(CTR_ID);
    device.host.advance_ms(UNTIL_NEXT_TRY_MS);
    assert_eq!(device.sync(), ["send"]);
}

#[test]
fn a_file_added_below_a_moved_folder_waits_until_the_move_is_settled() {
    let mut device = Device::new();
    let _ = device.sync();
    device.move_folder();
    let _ = seed_pending_attachment_doc(&device.host, &mut device.state, NOTE, b"secret", "file-1");
    assert_eq!(device.sync(), ["move", "read"]);
    device.host.advance_ms(UNTIL_NEXT_TRY_MS);
    assert_eq!(device.sync(), ["move"]);

    device.cancel_move_of(CTR_ID);
    device.host.advance_ms(UNTIL_NEXT_TRY_MS);
    let asked = device.sync();
    assert!(asked.contains(&"send"), "{asked:?}");
    assert!(asked.contains(&"upload file"), "{asked:?}");
}

#[test]
fn cancelling_the_lower_of_two_moves_leaves_the_upper_one_in_force() {
    let mut device = Device::new();
    device.put_folder_into_outer();
    let _ = device.sync();
    device.move_folder_to(OUTER, ARCHIVE);
    device.move_folder();
    device.edit("private");
    assert_eq!(device.sync(), ["move", "read"]);

    device.cancel_move_of(CTR_ID);
    assert!(!device.sync().contains(&"send"));
    device.edit("private, corrected");
    device.host.advance_ms(UNTIL_NEXT_TRY_MS);
    assert_eq!(device.sync(), ["move", "read"]);
    assert!(device.has_unsent_edits());

    device.cancel_move_of(OUTER);
    device.host.advance_ms(UNTIL_NEXT_TRY_MS);
    assert!(device.sync().contains(&"send"));
    assert!(!device.has_unsent_edits());
}

#[test]
fn a_refused_folder_move_holds_its_notes_after_a_restart() {
    let mut device = Device::new();
    let _ = device.sync();
    device.refusal = 403;
    device.move_folder();
    device.edit("private");
    assert_eq!(device.sync(), ["move", "read"]);

    device.state = start_authed_engine(&device.host, &device.actor, true);
    let asked = device.sync();
    assert!(!asked.contains(&"send"), "{asked:?}");
    assert!(device.has_unsent_edits());
    // The refusal is still there to be shown, and to be cancelled.
    let pending = list_pending_writes_proto(&device.host, &mut device.state, None);
    let moved = pending
        .items
        .iter()
        .find(|item| item.remote_id.as_deref() == Some(CTR_ID))
        .unwrap_or_else(|| panic!("expected CTR_ID in {pending:?}"));
    assert_eq!(
        moved.primary_refusal_code.as_deref(),
        Some("move_access_denied"),
        "{pending:?}"
    );

    device.cancel_move_of(CTR_ID);
    assert!(device.sync().contains(&"send"));
    assert!(!device.has_unsent_edits());
}
