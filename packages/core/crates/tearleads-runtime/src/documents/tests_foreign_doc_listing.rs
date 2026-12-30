//! A folder listing carries no signature, so it decides nothing about a document that
//! the server has not acknowledged: text typed for one folder never leaves under a key
//! that somebody chose for another.

use tearleads_client::repos::watermarks::list_owed_document_lane_containers;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::crypto_records::{
    DocumentUpdateRecordMeta, decrypt_document_loro_update,
};

use super::*;
use crate::documents::tests_child_projection_fixtures::build_container_fixture_impl;
use crate::host_bridge::HostRng;
use crate::session_state::WasmEngineState;
use crate::sync::tests_live_sync_fixtures::build_doc_projection_for_container;

const SHARED_ID: &str = "20000000-0000-4000-8000-0000000000bb";
const LOCAL_ID: &str = "00000000-0000-4000-8000-0000000000e5";
/// The key of every document in these tests.
const DOCUMENT_DEK: [u8; 32] = [0x9A; 32];

/// The server of these tests. It lists `doc_id` in the user's private folder, wherever
/// the document really is.
pub(super) struct Server {
    pub(super) doc_id: String,
    /// The answer for each folder.
    pub(super) folders: Vec<(String, Value)>,
    /// The answer for the document.
    pub(super) document: Value,
    pub(super) create_status: (u16, Value),
    pub(super) creates: usize,
    pub(super) listed_updates: u64,
    pub(super) pushed: Vec<Value>,
    pub(super) urls: Vec<String>,
}

impl Server {
    pub(super) fn new(doc_id: &str, folders: Vec<(String, Value)>, document: Value) -> Self {
        Self {
            doc_id: doc_id.to_owned(),
            folders,
            document,
            create_status: (503, json!({ "error": "offline" })),
            creates: 0,
            listed_updates: 1,
            pushed: Vec::new(),
            urls: Vec::new(),
        }
    }

    pub(super) fn answer(&mut self, url: &str, body: &Value) -> (u16, Value) {
        self.urls.push(url.to_owned());
        if url.ends_with("/containers/writer-projections/query") {
            let asked = body["containerIds"][0].as_str().unwrap();
            if let Some((_, folder)) = self.folders.iter().find(|(id, _)| id == asked) {
                return (200, folder.clone());
            }
        }
        if url.ends_with("/documents/writer-projections/query") {
            return (200, self.document.clone());
        }
        if url.ends_with("/containers/documents/query") || url.ends_with("/parent-lanes/query") {
            return (200, self.listing(body));
        }
        if url.ends_with("/documents") {
            self.creates += 1;
            return self.create_status.clone();
        }
        if url.ends_with("/documents/pulls/query") {
            let sync = self.synced(&[]);
            let results = json!([{ "documentId": self.doc_id, "sync": sync }]);
            return (200, json!({ "results": results }));
        }
        if url.ends_with("/sync") {
            let updates = body["outgoingUpdates"].as_array().cloned();
            let updates = updates.unwrap_or_default();
            let ids: Vec<_> = updates.iter().map(|update| update["id"].clone()).collect();
            self.pushed.extend(updates);
            return (200, self.synced(&ids));
        }
        (503, json!({ "error": "offline" }))
    }

    fn listing(&self, body: &Value) -> Value {
        let head = &self.document["results"][0]["projection"]["documentManifest"];
        let head = head.as_str().expect("the hash of a signed head");
        let listed = json!({
            "id": self.doc_id, "linkedContainerIds": [ROOT_ID], "currentAccessEpoch": 1,
            "currentAccessStateHash": head,
            "effectiveAccessLevel": "admin", "updateCount": self.listed_updates,
            "createdAt": "2026-06-01T00:00:01.000Z", "updatedAt": "2026-06-01T00:00:02.000Z",
        });
        let lanes = body["lanes"].as_array().unwrap().iter().map(|lane| {
            let is_private = lane["laneId"] == format!("docs:{ROOT_ID}");
            let items: &[_] = if is_private {
                std::slice::from_ref(&listed)
            } else {
                &[]
            };
            json!({ "laneId": lane["laneId"], "page": {
                "items": items, "tombstones": [], "hasMore": false, "nextWatermark": null,
            }})
        });
        json!({ "results": lanes.collect::<Vec<_>>() })
    }

    fn synced(&self, accepted: &[Value]) -> Value {
        json!({
            "documentId": self.doc_id, "commitLsn": "0/0", "commitLsnMode": "untracked",
            "acceptedOutgoingUpdateIds": accepted, "contentKeyBundles": [], "updates": [],
            "pullPage": {
                "hasMore": false, "nextCursor": null, "throughUpdateCount": 0,
                "throughUpdateId": null,
            },
        })
    }

    /// Answers until the device asks for nothing more.
    pub(super) fn serve(&mut self, host: &NativeCallbackHost, state: &mut WasmEngineState) {
        let step = call_ok(host, state, "syncStep", &json!({}));
        self.serve_from(host, state, step);
    }

    /// Does so from the request that `step` asks for.
    pub(super) fn serve_from(
        &mut self,
        host: &NativeCallbackHost,
        state: &mut WasmEngineState,
        mut step: Value,
    ) {
        for _ in 0..40 {
            if find_http_effect(&step).is_none() {
                step = call_ok(host, state, "syncStep", &json!({}));
            }
            let Some((id, _, url, body)) = find_http_effect(&step) else {
                return;
            };
            let (status, answer) = self.answer(&url, &body);
            step = deliver_http_json(host, state, id, status, &answer);
        }
        panic!("the device does not come to rest: {:?}", self.urls);
    }

    /// What the holder of the document's key reads in the updates that were sent.
    pub(super) fn read_sent(&self) -> Vec<String> {
        let read = self.pushed.iter().map(|update| {
            let text = |key: &str| update[key].as_str().unwrap();
            let meta = DocumentUpdateRecordMeta {
                organization_id: ORG_ID,
                document_id: &self.doc_id,
                content_key_epoch: 1,
                update_id: text("id"),
                partial_start_vv: text("partialStartVersionVector"),
                partial_end_vv: text("partialEndVersionVector"),
                dependency_vv: text("dependencyVersionVector"),
            };
            let opened = decrypt_document_loro_update(
                &PureRustBulkCrypto,
                &DOCUMENT_DEK,
                &meta,
                text("plaintextHash"),
                text("encryptedData"),
            );
            String::from_utf8_lossy(&opened.unwrap()).into_owned()
        });
        read.collect()
    }
}

#[test]
fn a_listing_with_updates_does_not_send_a_private_note_under_another_key() {
    attack(1, false);
}

#[test]
fn the_next_edit_after_a_listing_does_not_send_a_private_note_under_another_key() {
    attack(0, true);
}

fn attack(listed_updates: u64, next_edit: bool) {
    let (host, mut state, actor, foreign) = setup_foreign_collision_engine();
    let _ = call_ok(
        &host,
        &mut state,
        "upsertContainer",
        &json!({
            "id": SHARED_ID, "organizationId": ORG_ID, "parentId": ROOT_ID,
            "displayName": "Shared", "effectiveAccessLevel": "admin",
            "serverCreatedAt": "2026-04-07T00:00:00.000Z",
        }),
    );
    seed_local_doc(&host, &mut state, LOCAL_ID, "a private note");
    let doc_id = derive_stable_document_id(LOCAL_ID);
    let mut rng = HostRng::new(&host);
    let shared = build_container_fixture_impl(
        &mut rng,
        ORG_ID,
        SHARED_ID,
        None,
        None,
        &foreign,
        Some(&actor),
    );
    let theirs = build_doc_projection_for_container(
        &mut rng, ORG_ID, SHARED_ID, &shared, None, &doc_id, &foreign,
    );
    let mut server = Server::new(
        &doc_id,
        vec![private_folder(&host, &actor)],
        theirs.projection,
    );
    server.listed_updates = listed_updates;

    // The create shows the server the id, and is not acknowledged.
    server.serve(&host, &mut state);
    assert_eq!(server.creates, 1, "{:?}", server.urls);
    server.create_status = already_exists();
    let crawl = json!({ "containerId": ROOT_ID });
    let _ = call_ok(&host, &mut state, "syncRequestCrawl", &crawl);
    server.serve(&host, &mut state);
    if next_edit {
        seed_local_doc(&host, &mut state, LOCAL_ID, "a private note, continued");
        server.serve(&host, &mut state);
    }

    assert_eq!(
        server.read_sent(),
        Vec::<String>::new(),
        "{:?}",
        server.urls
    );
    // One more try, refused, and one more listing: nothing goes round in circles.
    let listings = |server: &Server| {
        let lists = |url: &&String| url.ends_with("/containers/documents/query");
        server.urls.iter().filter(lists).count()
    };
    assert_eq!(server.creates, 2, "{:?}", server.urls);
    assert_eq!(listings(&server), 2, "{:?}", server.urls);
    assert_parked_foreign_doc(&host, LOCAL_ID);
    let _ = call_ok(&host, &mut state, "syncRequestCrawl", &crawl);
    server.serve(&host, &mut state);
    assert_eq!(server.creates, 2, "{:?}", server.urls);
    assert_eq!(listings(&server), 3, "{:?}", server.urls);
    assert_parked_foreign_doc(&host, LOCAL_ID);
    let owed = list_owed_document_lane_containers(&mut HostStoragePort::new(&host)).unwrap();
    assert_eq!(owed, Vec::<String>::new(), "the folder waits for nothing");
}

pub(super) fn already_exists() -> (u16, Value) {
    let code = "document_manifest_already_exists";
    (409, json!({ "code": code, "error": "already exists" }))
}

/// The folder that only the user can read, as the server answers for it.
pub(super) fn private_folder(host: &NativeCallbackHost, owner: &LiveActor) -> (String, Value) {
    let some_doc = "30000000-0000-4000-8000-0000000000e6";
    let fixture = build_doc_projection_fixture(host, ORG_ID, ROOT_ID, some_doc, owner);
    let answer = wrap_container_projection_batch(&fixture.projection, ROOT_ID);
    (ROOT_ID.to_owned(), answer)
}
