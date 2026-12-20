//! A folder's new name goes only to the document that its signed head names. A
//! listing can name any document there, also one that somebody else can read.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_client::repos::containers::{get_container, upsert_container};
use tearleads_client::repos::history::has_queued_history_updates;
use tearleads_sqlite::NativeSqliteConnection;

use super::container_roles_tests::{DEVICE_ID, ORG_ID, USER_ID, as_name_answer, open_db};
use crate::editing::{CONTAINER_METADATA_APP_KIND, rename_container};
use crate::sync::document_sync_types::WriterKeyIdentity;
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::projections_citations::HeldProjectionCitations;
use crate::sync::step_doc::DocumentSyncStepMachine;
use crate::sync::step_http::SyncStepProgress;
use crate::sync::step_machine_attach_security_tests::{sec_deps, sec_json_resp};
use crate::sync::step_machine_repair_fixture::{
    StaleAncestorRepairSequence, TestActor, build_stale_ancestor_repair_sequence,
};
use crate::sync::step_projection::ProjectionTarget;
use crate::sync::step_projection_codec::decode_projection_query_result;
use crate::test_support::{TestRng, seed_container};

const FOLDER: &str = "ctr-leaf-direct";
const SIGNED: &str = "meta-ctr-leaf-direct";
/// A note that the server names as the folder's name document.
const NOTE: &str = "shared-note";

/// A document in the folder, and the updates that the server was sent for it.
struct Served {
    id: &'static str,
    answers: StaleAncestorRepairSequence,
    reads: usize,
    received: Vec<Value>,
}

impl Served {
    /// The same seed gives the same signed folder for every document.
    fn new(seed: u8, actor: &TestActor, id: &'static str) -> Self {
        let mut rng = TestRng(seed);
        Self {
            id,
            answers: build_stale_ancestor_repair_sequence(&mut rng, actor, ORG_ID, id, false),
            reads: 0,
            received: Vec::new(),
        }
    }

    fn read(&mut self) -> &Value {
        let batches = &self.answers.doc_batches;
        self.reads += 1;
        &batches[(self.reads - 1).min(batches.len() - 1)]
    }

    fn accept(&mut self, body: &Value) -> Value {
        let updates = body["outgoingUpdates"].as_array().unwrap().clone();
        let ids: Vec<&Value> = updates.iter().map(|update| &update["id"]).collect();
        let accepted = json!({
            "documentId": self.id, "commitLsn": "0/0", "commitLsnMode": "untracked",
            "acceptedOutgoingUpdateIds": ids, "contentKeyBundles": [], "updates": [],
            "pullPage": { "hasMore": false, "nextCursor": Value::Null, "throughUpdateCount": 0,
                "throughUpdateId": Value::Null },
        });
        self.received.extend(updates);
        accepted
    }
}

struct Server {
    note: Served,
    name: Served,
    folder_reads: usize,
    /// Calls the note the folder's name document.
    is_lying: bool,
}

impl Server {
    fn answer(&mut self, request: &HttpRequest) -> HttpResponse {
        let body: Value = serde_json::from_slice(&request.body).unwrap();
        for document in [&mut self.note, &mut self.name] {
            if request
                .url
                .ends_with(&format!("/documents/{}/sync", document.id))
            {
                return sec_json_resp(200, &document.accept(&body));
            }
            let is_asked_for = body.to_string().contains(document.id);
            if is_asked_for && request.url.ends_with("/documents/writer-projections/query") {
                return sec_json_resp(200, document.read());
            }
        }
        let is_folder_query = request
            .url
            .ends_with("/containers/writer-projections/query");
        assert!(is_folder_query, "unexpected request: {}", request.url);
        if body["includeMetadataDocument"] == json!(true) {
            let served = if self.is_lying {
                &mut self.note
            } else {
                &mut self.name
            };
            return sec_json_resp(200, &as_name_answer(served.read().clone()));
        }
        if body["containerIds"][0] == json!(self.name.answers.stale_mid_id) {
            let refused = json!({ "code": "forbidden", "error": "no access" });
            return sec_json_resp(403, &refused);
        }
        let batches = &self.name.answers.leaf_batches;
        self.folder_reads += 1;
        sec_json_resp(
            200,
            &batches[(self.folder_reads - 1).min(batches.len() - 1)],
        )
    }
}

struct Device {
    db: NativeSqliteConnection,
    exec: DefaultSyncLaneExecutor,
    held: HeldProjectionCitations,
    rng: TestRng,
}

impl Device {
    fn name_document(&mut self) -> String {
        let folder = get_container(&mut self.db, FOLDER).unwrap().unwrap();
        folder.metadata_document_id.unwrap()
    }

    fn has_queued_name(&mut self) -> bool {
        has_queued_history_updates(&mut self.db, CONTAINER_METADATA_APP_KIND, FOLDER).unwrap()
    }

    /// Syncs the folder's name with the document that the device has for it.
    fn sync_name(&mut self, server: &mut Server) {
        let document_id = self.name_document();
        let mut sync =
            DocumentSyncStepMachine::new(CONTAINER_METADATA_APP_KIND, FOLDER, document_id);
        let mut incoming = None;
        for _ in 0..24 {
            let (exec, held) = (&mut self.exec, &mut self.held);
            let mut deps = sec_deps(exec, &mut self.db, None, &mut self.rng, held);
            match sync.step(&mut deps, incoming.take()).unwrap() {
                SyncStepProgress::NeedHttp(request) => {
                    incoming = Some(Ok(server.answer(&request)));
                }
                SyncStepProgress::Done(()) => return,
            }
        }
        panic!("the sync does not end");
    }
}

/// A folder whose signed head was never read gets a new name, after a listing
/// named the note as its name document.
fn rename_while_the_note_is_listed(seed: u8, is_note_held: bool) {
    let actor = TestActor::new(seed, ORG_ID, USER_ID, DEVICE_ID);
    let mut server = Server {
        note: Served::new(seed, &actor, NOTE),
        name: Served::new(seed, &actor, SIGNED),
        folder_reads: 0,
        is_lying: true,
    };
    let mut db = open_db();
    seed_container(&mut db, FOLDER, ORG_ID, Some("ctr-mid"), false);
    let mut listed = get_container(&mut db, FOLDER).unwrap().unwrap();
    listed.metadata_document_id = Some(NOTE.to_owned());
    upsert_container(&mut db, &listed).unwrap();
    let mut rng = TestRng(seed.wrapping_add(1));
    let now = "2026-04-07T00:00:05.000Z";
    let _ = rename_container(&mut db, &mut rng, FOLDER, "Salaries", 77, now).unwrap();

    let held = HeldProjectionCitations::default();
    let keys = actor.caller_keys.clone();
    let mut exec = DefaultSyncLaneExecutor::new(actor.author.clone(), keys, "documents", 77);
    exec.register_trusted_signer_key(
        WriterKeyIdentity::new(USER_ID, DEVICE_ID, &actor.signer_fp),
        actor.author.signer_public_key.clone(),
    )
    .unwrap();
    if is_note_held {
        let target = ProjectionTarget::Document(NOTE.to_owned());
        let (note, _, _) =
            decode_projection_query_result(&target, &server.note.answers.doc_batches[0], &held)
                .unwrap();
        exec.insert_prefetched_doc_projection(NOTE.to_owned(), note);
    }
    let mut device = Device {
        db,
        exec,
        held,
        rng,
    };
    assert_eq!(device.name_document(), NOTE, "the listing is asked for");

    device.sync_name(&mut server);
    assert_eq!(server.note.received, [] as [Value; 0], "the name left");
    assert_eq!(device.name_document(), SIGNED);
    assert!(device.has_queued_name(), "the new name still waits");

    server.is_lying = false;
    device.sync_name(&mut server);
    assert_eq!(server.note.received, [] as [Value; 0], "the name left");
    assert_eq!(server.name.received.len(), 1, "the name arrives");
    assert!(!device.has_queued_name(), "the new name is settled");
}

#[test]
fn a_new_folder_name_is_not_sent_to_a_note_that_is_held() {
    rename_while_the_note_is_listed(91, true);
}

#[test]
fn a_new_folder_name_is_not_sent_to_a_note_that_is_fetched() {
    rename_while_the_note_is_listed(92, false);
}
