//! Where a note is shown after its signed state was read, while the user's own move of it
//! waits, after that move and after its refusal.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::SqlValue;
use tearleads_client::repos::document_discovery::{
    DocumentListingRevalidation, request_document_listing_revalidations,
};
use tearleads_client::repos::documents::{
    get_document_projection, list_document_container_links, replace_document_container_links,
    update_document_projection_container,
};
use tearleads_client::repos::intent_ops::{get_local_intent, reset_local_intent_to_pending_cas};
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentSyncStatus};
use tearleads_engine::sync::projections_wire::to_served_access_manifest_bundle;

use crate::WasmEngineState;
use crate::containers::tests_placement_cache_reconcile::setup_warm_cache_move_f1_to_f2;
use crate::host_bridge::HostStoragePort;
use crate::queries::tests_query_ops::exec_sql;
use crate::remote::tests_mutations::ROOT_ID;
use crate::sync::intents::tests_intent_replay_and_seed::wrap_container_projection_batch;
use crate::sync::intents::tests_intent_replay_extra::upsert_synced_ctr;
use crate::sync::intents::tests_intent_replay_holds::{
    MOVE_DOC_ID, MOVE_F1, MOVE_F2, assert_no_placement_intent, deliver_container_batch,
};
use crate::sync::tests_live_sync::{ORG_ID, RUNTIME_SEED, setup_authed_engine};
use crate::sync::tests_live_sync_fixtures::{
    build_doc_projection_fixture, call_ok, deliver_http_json, find_http_effect,
};
use crate::test_host::NativeCallbackHost;

const NOTE: &str = "moved-note";
const DOC_ID: &str = "30000000-0000-4000-8000-0000000000a1";
const DRAFTS: &str = "20000000-0000-4000-8000-0000000000a1";
const ARCHIVE: &str = "20000000-0000-4000-8000-0000000000a2";

/// The answer to a listing of folders in which nothing has changed.
pub(crate) fn nothing_listed(body: &Value) -> Value {
    let lanes = body["lanes"].as_array().unwrap().iter().map(|lane| {
        json!({ "laneId": lane["laneId"], "page": {
            "items": [], "tombstones": [], "hasMore": false, "nextWatermark": null,
        }})
    });
    json!({ "results": lanes.collect::<Vec<_>>() })
}

/// `own`, a note as the device keeps it, in the form in which a server answers for it:
/// each signed state is listed once, and named by its hash everywhere else.
pub(crate) fn served_note(own: &Value) -> Value {
    fn cite(part: &Value, bundles: &mut serde_json::Map<String, Value>) -> Value {
        if let (Some(hash), Some(_)) = (part["manifestHash"].as_str(), part.get("state")) {
            let served = to_served_access_manifest_bundle(part).unwrap();
            let _ = bundles.insert(hash.to_owned(), served);
            return json!(hash);
        }
        match part {
            Value::Array(list) => list.iter().map(|inner| cite(inner, bundles)).collect(),
            Value::Object(map) => {
                let cited = map
                    .iter()
                    .map(|(key, inner)| (key.clone(), cite(inner, bundles)));
                Value::Object(cited.collect())
            }
            _ => part.clone(),
        }
    }
    let mut bundles = serde_json::Map::new();
    let projection = cite(own, &mut bundles);
    json!({
        "bundles": bundles, "omittedBundles": [],
        "policyEvidenceByOrganization": { ORG_ID: { "organizationPayloads": [] } },
        "results": [{ "documentId": own["documentId"], "projection": projection }],
    })
}

/// A device with a note that its user moves from Drafts to Archive, and the server.
struct Device {
    host: NativeCallbackHost,
    state: WasmEngineState,
    in_drafts: Value,
    in_archive: Value,
    /// The note as this device signed it in its own move. The server returns that.
    signed_here: Option<Value>,
    /// The hash of that state, as the device named it in its request.
    sent_state: Value,
    /// Whether the server has carried out the move.
    is_moved: bool,
    /// How the server answers a request that moves the note.
    move_status: u16,
    moves: usize,
    sent_updates: usize,
    reads: usize,
}

impl Device {
    fn with_moved_note(archive_since: Option<&str>) -> Self {
        let (host, mut state, actor) = setup_authed_engine(true);
        upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
        upsert_synced_ctr(&host, &mut state, DRAFTS, Some(ROOT_ID), "Drafts", None);
        let signed_in =
            |folder| build_doc_projection_fixture(&host, ORG_ID, folder, DOC_ID, &actor).projection;
        let mut device = Self {
            in_drafts: signed_in(DRAFTS),
            in_archive: signed_in(ARCHIVE),
            signed_here: None,
            sent_state: Value::Null,
            host,
            state,
            is_moved: false,
            move_status: 200,
            moves: 0,
            sent_updates: 0,
            reads: 0,
        };
        device.put_archive(archive_since);
        let note = json!({
            "localId": NOTE, "documentId": DOC_ID, "containerId": DRAFTS,
            "organizationId": ORG_ID, "documentKind": "note", "title": "note", "text": "note",
            "runtimePeerSeed": RUNTIME_SEED,
        });
        // Without its sync, so that nothing is read before the move.
        let sync = device.state.sync.take();
        let _ = device.call("saveDocument", &note);
        device.state.sync = sync;
        let to_archive = json!({
            "localId": NOTE, "targetContainerId": ARCHIVE,
            "addContainerIds": [ARCHIVE], "removeContainerIds": [DRAFTS],
        });
        let moved = device.call("relinkDocument", &to_archive);
        assert_eq!(moved["intentEnqueued"], json!(true), "{moved}");
        device
    }

    /// What an earlier version could store after the move had failed, a read had put the
    /// note back and the user had moved it back: leave Drafts, to be in Drafts.
    fn with_wrong_entry() -> Self {
        let device = Self::with_moved_note(Some(SINCE));
        let mut storage = HostStoragePort::new(&device.host);
        update_document_projection_container(&mut storage, NOTE, Some(DRAFTS), SINCE).unwrap();
        replace_document_container_links(&mut storage, DOC_ID, &[DRAFTS], SINCE).unwrap();
        let rest = r#"DELETE FROM "document_intent_link_targets" WHERE operation <> 'unlink'"#;
        exec_sql(&device.host, rest, Vec::new());
        let swap = r#"UPDATE "local_intents" SET target_container_id = ?1, source_container_id = ?2
                      WHERE lane = 'document.placement'"#;
        let places = [DRAFTS, ARCHIVE].map(|id| SqlValue::Text(id.to_owned()));
        exec_sql(&device.host, swap, places.to_vec());
        device
    }

    fn put_archive(&mut self, since: Option<&str>) {
        let folder = json!({
            "id": ARCHIVE, "organizationId": ORG_ID, "parentId": ROOT_ID,
            "displayName": "Archive", "effectiveAccessLevel": "admin", "serverCreatedAt": since,
        });
        let _ = self.call("upsertContainer", &folder);
    }

    /// The server gets the folder. As after the folder's own create, the move that waited
    /// for it is free again and the waiting work starts.
    fn archive_arrives(&mut self) {
        self.put_archive(Some(SINCE));
        let mut storage = HostStoragePort::new(&self.host);
        let lane = LocalIntentLane::DocumentPlacement;
        let waiting = get_local_intent(&mut storage, lane, DOC_ID)
            .unwrap()
            .unwrap();
        assert_eq!(waiting.sync_status, LocalIntentSyncStatus::Blocked);
        let (id, since) = (&waiting.id, &waiting.updated_at);
        assert!(
            reset_local_intent_to_pending_cas(&mut storage, lane, DOC_ID, id, since, SINCE)
                .unwrap()
        );
        let sync = self.state.sync.as_mut().unwrap();
        sync.engine.request_local_intents_replay();
        self.serve();
    }

    fn call(&mut self, method: &str, params: &Value) -> Value {
        call_ok(&self.host, &mut self.state, method, params)
    }

    fn answer(&mut self, url: &str, body: &Value) -> (u16, Value) {
        let path = url.trim_start_matches("https://api.example");
        let signed = if self.is_moved {
            &self.in_archive
        } else {
            &self.in_drafts
        };
        if path == "/documents/writer-projections/query" {
            let Some(own) = &self.signed_here else {
                return (200, signed.clone());
            };
            let kept = &own["results"][0]["projection"]["documentManifest"];
            assert_eq!(kept, &self.sent_state, "the device keeps what it sent");
            return (200, own.clone());
        }
        if path == "/containers/writer-projections/query" {
            let asked = body["containerIds"][0].as_str().unwrap();
            let holder = if asked == ARCHIVE {
                &self.in_archive
            } else {
                &self.in_drafts
            };
            return (200, wrap_container_projection_batch(holder, asked));
        }
        if path == "/containers/documents/query" {
            return (200, nothing_listed(body));
        }
        if path.ends_with("/link") || path.ends_with("/unlink") {
            self.moves += 1;
            self.sent_state = body["expectedManifestHash"].clone();
            self.is_moved |= self.move_status == 200;
            return (self.move_status, json!({ "ok": self.move_status == 200 }));
        }
        self.reads += 1;
        let sent = body["outgoingUpdates"].as_array().cloned();
        let sent = sent.unwrap_or_default();
        self.sent_updates += sent.len();
        let ids: Vec<_> = sent.iter().map(|update| update["id"].clone()).collect();
        let synced = json!({
            "documentId": DOC_ID, "commitLsn": "0/0", "commitLsnMode": "untracked",
            "acceptedOutgoingUpdateIds": ids, "contentKeyBundles": [], "updates": [],
            "pullPage": {
                "hasMore": false, "nextCursor": null, "throughUpdateCount": 0,
                "throughUpdateId": null,
            },
        });
        if path == "/documents/pulls/query" {
            let results = json!([{ "documentId": DOC_ID, "sync": synced }]);
            return (200, json!({ "results": results }));
        }
        assert!(path.ends_with("/sync"), "{path}");
        (200, synced)
    }

    /// Answers until the device asks for nothing more. No time passes.
    fn serve(&mut self) {
        let mut step = self.call("syncStep", &json!({}));
        for _ in 0..40 {
            let Some((id, _, url, body)) = find_http_effect(&step) else {
                return;
            };
            let (status, answer) = self.answer(&url, &body);
            step = deliver_http_json(&self.host, &mut self.state, id, status, &answer);
            if self.moves > 0 && self.is_moved {
                let executor = self.state.sync.as_ref().unwrap().executor.as_ref();
                let own = executor.and_then(|own| own.cached_verified_doc_projection(DOC_ID));
                self.signed_here = own.map(served_note).or(self.signed_here.take());
            }
        }
        panic!("the device does not come to rest");
    }

    /// Reads the note from the server.
    fn read(&mut self) {
        let reads = self.reads;
        let note = json!({ "localId": NOTE, "documentId": DOC_ID });
        let _ = self.call("syncRequestDocumentSync", &note);
        self.serve();
        assert!(self.reads > reads, "the note was read");
    }

    fn shown_in(&self) -> Option<String> {
        let mut storage = HostStoragePort::new(&self.host);
        let shown = get_document_projection(&mut storage, NOTE).unwrap();
        shown.unwrap().container_id
    }

    fn linked_to(&self) -> Vec<String> {
        list_document_container_links(&mut HostStoragePort::new(&self.host), DOC_ID).unwrap()
    }

    fn move_status(&self) -> Option<LocalIntentSyncStatus> {
        let mut storage = HostStoragePort::new(&self.host);
        get_local_intent(&mut storage, LocalIntentLane::DocumentPlacement, DOC_ID)
            .unwrap()
            .map(|intent| intent.sync_status)
    }
}

const SINCE: &str = "2026-04-07T00:00:00.000Z";

#[test]
fn a_read_leaves_a_note_in_a_folder_that_the_server_does_not_have_yet() {
    let mut device = Device::with_moved_note(None);
    device.read();
    assert!(device.move_status().is_some(), "the move waits");
    assert_eq!(device.sent_updates, 0, "the text waits with it");
    assert_eq!(device.shown_in().as_deref(), Some(ARCHIVE));
    assert_eq!(device.linked_to(), [ARCHIVE]);

    device.archive_arrives();
    assert!(device.is_moved);
    assert!(device.sent_updates > 0, "the text follows by itself");
    assert_no_placement_intent(&device.host, DOC_ID);
    assert_eq!(device.shown_in().as_deref(), Some(ARCHIVE));
    device.read();
    assert_eq!(device.shown_in().as_deref(), Some(ARCHIVE));
}

/// An earlier version put the note back while its move waited, and the move went through.
#[test]
fn a_note_that_was_put_back_returns_with_its_next_read() {
    let mut device = Device::with_moved_note(Some(SINCE));
    device.serve();
    assert!(device.is_moved);
    let mut storage = HostStoragePort::new(&device.host);
    update_document_projection_container(&mut storage, NOTE, Some(DRAFTS), SINCE).unwrap();
    device.read();
    assert_eq!(device.shown_in().as_deref(), Some(ARCHIVE));
}

#[test]
fn a_note_is_shown_in_its_signed_folder_after_its_move_was_refused_for_good() {
    let mut device = Device::with_moved_note(Some(SINCE));
    device.move_status = 403;
    device.serve();
    assert_eq!(device.move_status(), Some(LocalIntentSyncStatus::Denied));
    device.read();
    assert_eq!(device.shown_in().as_deref(), Some(DRAFTS));
    assert_eq!(device.linked_to(), [DRAFTS]);
}

#[test]
fn a_note_stays_in_its_moved_folder_while_the_move_is_unavailable() {
    let mut device = Device::with_moved_note(Some(SINCE));
    device.move_status = 503;
    device.serve();
    assert!(device.moves > 0);
    assert_eq!(device.move_status(), Some(LocalIntentSyncStatus::Pending));
    device.read();
    assert_eq!(device.shown_in().as_deref(), Some(ARCHIVE));
    assert_eq!(device.linked_to(), [ARCHIVE]);

    device.move_status = 200;
    device.host.advance_ms(2_000);
    device.serve();
    assert!(device.is_moved);
    assert_no_placement_intent(&device.host, DOC_ID);
    assert_eq!(device.shown_in().as_deref(), Some(ARCHIVE));
}

#[test]
fn an_entry_that_takes_a_note_out_of_its_own_folder_is_closed_and_the_text_goes_out() {
    let mut device = Device::with_wrong_entry();
    device.read();
    assert_eq!(device.moves, 0);
    assert_no_placement_intent(&device.host, DOC_ID);
    assert!(device.sent_updates > 0);
    assert_eq!(device.shown_in().as_deref(), Some(DRAFTS));
}

#[test]
fn such_an_entry_does_not_pull_back_a_note_that_somebody_else_moved() {
    let mut device = Device::with_wrong_entry();
    device.is_moved = true;
    device.read();
    assert_eq!(device.moves, 0);
    assert_no_placement_intent(&device.host, DOC_ID);
    assert_eq!(device.shown_in().as_deref(), Some(ARCHIVE));
    assert_eq!(device.linked_to(), [ARCHIVE]);
}

/// The answer to each request runs a move again from its start. It must then go by the
/// head that it has signed for, although a listing has named a newer one meanwhile.
#[test]
fn a_listing_does_not_break_off_an_own_move_that_is_on_its_way() {
    let (host, mut state, home, next) =
        setup_warm_cache_move_f1_to_f2("30000000-0000-4000-8000-000000000074");
    let step = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (read, ..) = find_http_effect(&step).unwrap();
    let step = deliver_container_batch(&host, &mut state, read, &next, MOVE_F2);
    let (link, ..) = find_http_effect(&step).unwrap();
    let owed = DocumentListingRevalidation {
        local_id: "doc-pl".to_owned(),
        document_id: MOVE_DOC_ID.to_owned(),
        advertised_update_count: 0,
        advertised_access_epoch: 9,
        revision: "9:0".to_owned(),
        requested_at: "2026-04-07T00:00:00.000Z".to_owned(),
    };
    let mut storage = HostStoragePort::new(&host);
    request_document_listing_revalidations(&mut storage, &[owed]).unwrap();
    let step = deliver_http_json(&host, &mut state, link, 200, &json!({ "ok": true }));
    let (read, _, url, _) = find_http_effect(&step).unwrap();
    assert!(
        url.contains("/containers/writer-projections/query"),
        "{url}"
    );
    let step = deliver_container_batch(&host, &mut state, read, &home, MOVE_F1);
    let (unlink, _, url, _) = find_http_effect(&step).unwrap();
    assert!(url.ends_with("/unlink"), "{url}");
    let _ = deliver_http_json(&host, &mut state, unlink, 200, &json!({ "ok": true }));
    assert_no_placement_intent(&host, MOVE_DOC_ID);
}
