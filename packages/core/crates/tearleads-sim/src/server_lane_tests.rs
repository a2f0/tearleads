//! Tests of the server answers that decide how many requests a device sends:
//! discovery lanes, pull pages, retried uploads, and realtime hints.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tearleads_client::ports::{
    HttpHeader, HttpMethod, HttpPort as _, HttpRequest, WebSocketFrame, WebSocketPort as _,
};

use crate::rng::SimClock;
use crate::server_http::{SIM_API_ORIGIN, SimHttpPort};
use crate::server_types::{SimServer, SimServerContainer, SimServerDocument};
use crate::server_ws::SimWebSocketPort;

const NOW: &str = "2026-04-01T00:00:00.000Z";
const TREE: &str = "/containers/parent-lanes/query";
const DOCUMENTS: &str = "/containers/documents/query";

/// A server with the folders `root` > `plans` > `trips` and `root` > `books`,
/// and one connection per device.
struct Api {
    server: Arc<Mutex<SimServer>>,
    http: SimHttpPort,
}

fn folder(id: &str, parent: Option<&str>) -> SimServerContainer {
    SimServerContainer {
        id: id.to_owned(),
        organization_id: "org".to_owned(),
        parent_id: parent.map(str::to_owned),
        manifest_hash: String::new(),
        key_epoch_id: String::new(),
        revoked: false,
        restoration_id: None,
        metadata_document_id: format!("{id}-name"),
        updated_at: NOW.to_owned(),
        discovery_order: 0,
    }
}

impl Api {
    fn new() -> Self {
        let mut server = SimServer::default();
        server.sessions.insert("token".to_owned(), "ada".to_owned());
        for (id, parent) in [
            ("root", None),
            ("plans", Some("root")),
            ("books", Some("root")),
            ("trips", Some("plans")),
        ] {
            server.containers.insert(id.to_owned(), folder(id, parent));
            server.touch_container(id, NOW);
        }
        let server = Arc::new(Mutex::new(server));
        let http = SimHttpPort::new(
            "laptop".to_owned(),
            Arc::clone(&server),
            SimClock::new_root(0),
        );
        Self { server, http }
    }

    fn add_document(&self, id: &str, folder: &str) {
        let mut server = self.server.lock().unwrap();
        server.documents.insert(
            id.to_owned(),
            SimServerDocument {
                id: id.to_owned(),
                organization_id: "org".to_owned(),
                linked_container_ids: vec![folder.to_owned()],
                manifest_hash: String::new(),
                target_hash: String::new(),
                content_key_epoch: 1,
                access_epoch: 1,
                updates: Vec::new(),
                update_ids: std::collections::BTreeSet::new(),
                latest_version_vector: String::new(),
                purge_proof: None,
                updated_at: NOW.to_owned(),
                discovery_order: 0,
            },
        );
        server.touch_document(id, NOW);
    }

    fn post(&mut self, path: &str, body: &Value) -> (u16, Value) {
        let response = self
            .http
            .send(&HttpRequest {
                method: HttpMethod::Post,
                url: format!("{SIM_API_ORIGIN}{path}"),
                headers: vec![HttpHeader {
                    name: "Authorization".to_owned(),
                    value: "Bearer token".to_owned(),
                }],
                body: body.to_string().into_bytes(),
            })
            .unwrap();
        (
            response.status,
            serde_json::from_slice(&response.body).unwrap(),
        )
    }

    /// Asks for one lane and returns its result.
    fn lane(&mut self, path: &str, lane: &Value) -> Value {
        let (status, body) = self.post(path, &json!({ "lanes": [lane] }));
        assert_eq!(status, 200);
        body["results"][0].clone()
    }

    /// Uploads one update whose content is `hash`.
    fn push(&mut self, document: &str, update: &str, hash: &str) -> (u16, Value) {
        self.post(
            &format!("/documents/{document}/sync"),
            &json!({ "outgoingUpdates": [{ "id": update, "plaintextHash": hash }] }),
        )
    }
}

fn ids(items: &Value) -> Vec<&str> {
    let items = items.as_array().unwrap();
    items
        .iter()
        .map(|item| item["id"].as_str().unwrap())
        .collect()
}

#[test]
fn a_lane_pages_and_resumes_from_its_watermark() {
    let mut api = Api::new();
    let lane = |watermark: &Value| json!({ "laneId": "l", "parentId": "root", "limit": 1, "watermark": watermark });
    let first = api.lane(TREE, &lane(&Value::Null));
    assert_eq!(ids(&first["page"]["items"]), ["plans"]);
    assert_eq!(first["page"]["hasMore"], true);
    assert_eq!(first["page"]["items"][0]["hasChildContainers"], true);

    let second = api.lane(TREE, &lane(&first["page"]["nextWatermark"]));
    assert_eq!(ids(&second["page"]["items"]), ["books"]);
    assert_eq!(second["page"]["hasMore"], false);
    assert_eq!(second["page"]["items"][0]["hasChildContainers"], false);

    // With nothing new, a lane answers the watermark it was asked with.
    let end = &second["page"]["nextWatermark"];
    let idle = api.lane(TREE, &lane(end));
    assert_eq!(ids(&idle["page"]["items"]), [""; 0]);
    assert_eq!(&idle["page"]["nextWatermark"], end);

    // A watermark of another lane reads as none.
    let other = json!({ "laneId": "l", "parentId": "plans", "watermark": end });
    assert_eq!(ids(&api.lane(TREE, &other)["page"]["items"]), ["trips"]);
}

#[test]
fn an_upload_lists_its_document_and_folder_again() {
    let mut api = Api::new();
    api.add_document("note", "plans");
    api.add_document("other", "plans");
    api.add_document("books-name", "books");
    let tree = api.lane(TREE, &json!({ "laneId": "l", "parentId": "root" }));
    let notes = api.lane(DOCUMENTS, &json!({ "laneId": "l", "containerId": "plans" }));
    assert_eq!(ids(&notes["page"]["items"]), ["note", "other"]);
    // A folder's name is a document, but no lane lists it as one.
    let books = api.lane(DOCUMENTS, &json!({ "laneId": "l", "containerId": "books" }));
    assert_eq!(ids(&books["page"]["items"]), [""; 0]);

    assert_eq!(api.push("note", "u1", "h1").0, 200);
    let tree = api.lane(
        TREE,
        &json!({ "laneId": "l", "parentId": "root", "watermark": tree["page"]["nextWatermark"] }),
    );
    assert_eq!(ids(&tree["page"]["items"]), ["plans"]);
    let mark = &notes["page"]["nextWatermark"];
    let notes = api.lane(
        DOCUMENTS,
        &json!({ "laneId": "l", "containerId": "plans", "watermark": mark }),
    );
    assert_eq!(ids(&notes["page"]["items"]), ["note"]);
    assert_eq!(notes["page"]["items"][0]["updateCount"], 1);

    // Heads are the same rows in short, so they resume from the same position.
    let heads = api.lane(
        DOCUMENTS,
        &json!({ "laneId": "l", "containerId": "plans", "headsOnly": true, "watermark": mark }),
    );
    assert_eq!(ids(&heads["page"]["heads"]), ["note"]);
    assert_eq!(
        heads["page"]["nextWatermark"],
        notes["page"]["nextWatermark"]
    );
    let missing = api.lane(DOCUMENTS, &json!({ "laneId": "l", "containerId": "gone" }));
    assert_eq!(missing["failure"]["code"], "container_not_found");
    let mut server = api.server.lock().unwrap();
    server.containers.get_mut("plans").unwrap().revoked = true;
    drop(server);
    let revoked = api.lane(DOCUMENTS, &json!({ "laneId": "l", "containerId": "plans" }));
    assert_eq!(revoked["failure"]["status"], 403);
}

#[test]
fn a_retried_upload_is_accepted_once() {
    let mut api = Api::new();
    api.add_document("note", "plans");
    let accepted = |body: &Value| body["acceptedOutgoingUpdateIds"].clone();
    let (_, first) = api.push("note", "u1", "h1");
    let (status, retry) = api.push("note", "u1", "h1");
    assert_eq!((status, accepted(&retry)), (200, accepted(&first)));
    assert_eq!(
        api.server.lock().unwrap().documents["note"].updates.len(),
        1
    );

    let (status, conflict) = api.push("note", "u1", "other content");
    assert_eq!(status, 409);
    assert_eq!(conflict["code"], "document_sync_update_id_conflict");
    // A refused batch stores none of its updates.
    let mixed = json!([
        { "id": "u2", "plaintextHash": "h2" },
        { "id": "u1", "plaintextHash": "other content" },
    ]);
    let body = json!({ "outgoingUpdates": mixed });
    assert_eq!(api.post("/documents/note/sync", &body).0, 409);
    assert_eq!(
        api.server.lock().unwrap().documents["note"].updates.len(),
        1
    );
    let twice = json!([{ "id": "u2", "plaintextHash": "h" }, { "id": "u2", "plaintextHash": "h" }]);
    let body = json!({ "outgoingUpdates": twice });
    assert_eq!(api.post("/documents/note/sync", &body).0, 400);
}

#[test]
fn a_resent_update_must_be_the_accepted_bytes() {
    let mut api = Api::new();
    api.add_document("note", "plans");
    api.add_document("other", "plans");
    let update = json!({
        "id": "u1",
        "encryptedData": "sealed once",
        "dependencyVersionVector": "dependency",
        "partialStartVersionVector": "start",
        "partialEndVersionVector": "end",
        "plaintextHash": "h1",
        "writeHeader": { "ciphertextHash": "c1", "signature": "s1" },
    });
    let mut push = |document: &str, changes: &[(&str, Value)]| {
        let mut update = update.clone();
        for (field, value) in changes {
            update[*field] = value.clone();
        }
        let path = format!("/documents/{document}/sync");
        let (status, body) = api.post(&path, &json!({ "outgoingUpdates": [update] }));
        (status, body["code"].as_str().unwrap_or("").to_owned())
    };
    let accepted = (200, String::new());
    let id_conflict = (409, "document_sync_update_id_conflict".to_owned());
    assert_eq!(push("note", &[]), accepted);
    assert_eq!(push("note", &[]), accepted);

    // Encrypted again, an update has another ciphertext and another header.
    let header = |ciphertext: &str, signature: &str| {
        let header = json!({ "ciphertextHash": ciphertext, "signature": signature });
        ("writeHeader", header)
    };
    let encrypted_again = [("encryptedData", json!("sealed twice")), header("c2", "s2")];
    assert_eq!(push("note", &encrypted_again), id_conflict);
    for field in [
        "encryptedData",
        "dependencyVersionVector",
        "partialStartVersionVector",
        "partialEndVersionVector",
        "plaintextHash",
    ] {
        assert_eq!(push("note", &[(field, json!("changed"))]), id_conflict);
    }
    // Only signed again, it is refused for its header.
    let header_conflict = (409, "document_sync_conflict".to_owned());
    assert_eq!(push("note", &[header("c1", "s2")]), header_conflict);
    // An ID belongs to one document.
    assert_eq!(push("other", &[]), id_conflict);

    let server = api.server.lock().unwrap();
    assert_eq!(server.documents["note"].updates.len(), 1);
    assert_eq!(server.documents["other"].updates.len(), 0);
}

#[test]
fn a_long_pull_is_paged_to_the_end_it_started_with() {
    let mut api = Api::new();
    api.add_document("note", "plans");
    for update in 0..70 {
        assert_eq!(api.push("note", &format!("u{update}"), "h").0, 200);
    }
    let sync = "/documents/note/sync";
    let (_, first) = api.post(sync, &json!({ "processedThroughUpdateId": "u1" }));
    assert_eq!(first["updates"].as_array().unwrap().len(), 64);
    // Every page names the end that the pull was given when it began.
    assert_eq!(first["pullPage"]["throughUpdateId"], "u69");
    assert_eq!(first["pullPage"]["throughUpdateCount"], 70);
    assert_eq!(api.push("note", "late", "h").0, 200);

    let cursor = &first["pullPage"]["nextCursor"];
    let (_, last) = api.post(sync, &json!({ "pullCursor": cursor }));
    assert_eq!(ids(&last["updates"]), ["u66", "u67", "u68", "u69"]);
    assert_eq!(last["pullPage"]["hasMore"], false);
    assert_eq!(last["pullPage"]["throughUpdateId"], "u69");
    let (status, stale) = api.post(sync, &json!({ "pullCursor": "note:66/900" }));
    assert_eq!(status, 409);
    assert_eq!(stale["code"], "document_sync_state_stale");

    let items = json!([
        { "documentId": "note", "processedThroughUpdateId": "u69" },
        { "documentId": "gone" },
    ]);
    let (_, batch) = api.post("/documents/pulls/query", &json!({ "items": items }));
    assert_eq!(ids(&batch["results"][0]["sync"]["updates"]), ["late"]);
    assert_eq!(batch["results"][1]["failure"]["status"], 404);
}

#[test]
fn a_refused_pull_spends_no_fault() {
    let mut api = Api::new();
    for document in ["note", "other"] {
        api.add_document(document, "plans");
        for update in 0..70 {
            let id = format!("{document}-{update}");
            assert_eq!(api.push(document, &id, "h").0, 200);
        }
    }
    let (_, page) = api.post("/documents/note/sync", &json!({}));
    let cursor = &page["pullPage"]["nextCursor"];
    let faults_left = |api: &Api| {
        let server = api.server.lock().unwrap();
        server.faults.forge_pulled_write_headers
    };
    api.server.lock().unwrap().faults.forge_pulled_write_headers = 1;

    // A cursor resumes the pull of its own document only.
    let resume = json!({ "pullCursor": cursor });
    assert_eq!(api.post("/documents/other/sync", &resume).0, 409);
    assert_eq!(faults_left(&api), 1);
    let up_to_date = json!({ "processedThroughUpdateId": "note-69" });
    assert_eq!(api.post("/documents/note/sync", &up_to_date).0, 200);
    assert_eq!(faults_left(&api), 1);

    assert_eq!(api.post("/documents/note/sync", &resume).0, 200);
    assert_eq!(faults_left(&api), 0);
}

/// Sends a declaration and returns the folders its acknowledgement names.
fn declare(socket: &mut SimWebSocketPort, kind: &str, folders: &[&str]) -> Value {
    let frame = json!({ "type": kind, "containerIds": folders, "declarationId": kind });
    socket
        .send(WebSocketFrame::Text(frame.to_string()))
        .unwrap();
    let ack = received(socket).expect("an acknowledgement");
    assert_eq!(ack["type"], "known_containers_ack");
    assert_eq!(ack["declarationId"], kind);
    ack["containerIds"].clone()
}

/// Connects `device` and declares its interest in `folders`.
fn listen(api: &Api, device: &str, folders: &[&str]) -> SimWebSocketPort {
    let ticket = format!("{device}-ticket");
    let mut server = api.server.lock().unwrap();
    server.ws_tickets.insert(ticket.clone(), "ada".to_owned());
    drop(server);
    let mut socket = SimWebSocketPort::new(device.to_owned(), Arc::clone(&api.server));
    socket
        .connect(&format!("wss://sim?ticket={ticket}"))
        .unwrap();
    assert!(socket.complete_handshake());
    declare(&mut socket, "known_containers", folders);
    socket
}

fn received(socket: &SimWebSocketPort) -> Option<Value> {
    match socket.pop_next_server_frame()? {
        WebSocketFrame::Text(text) => Some(serde_json::from_str(&text).unwrap()),
        WebSocketFrame::Binary(_) => None,
    }
}

#[test]
fn a_hint_reaches_peers_that_cover_the_folder() {
    let mut api = Api::new();
    api.add_document("note", "trips");
    let author = listen(&api, "laptop", &["root"]);
    let above = listen(&api, "phone", &["root", "missing"]);
    let beside = listen(&api, "tablet", &["books"]);

    api.push("note", "u1", "h1");
    let hint = received(&above).expect("a declared folder covers those below it");
    assert_eq!(hint["type"], "document_update_created");
    assert_eq!(hint["containerIds"], json!(["trips"]));
    assert_eq!(hint["documentId"], "note");
    assert_eq!(hint["updateIds"], json!(["u1"]));
    assert!(received(&beside).is_none());
    assert!(received(&author).is_none());

    // A retry adds nothing, so it hints nobody.
    api.push("note", "u1", "h1");
    assert!(received(&above).is_none());

    let mut server = api.server.lock().unwrap();
    server.faults.lost_hint_devices.insert("phone".to_owned());
    drop(server);
    api.push("note", "u2", "h2");
    assert!(received(&above).is_none());
}

#[test]
fn a_revoked_folder_hints_nobody() {
    let mut api = Api::new();
    api.add_document("note", "trips");
    let above = listen(&api, "phone", &["root"]);
    let mut direct = listen(&api, "tablet", &["trips"]);
    let mut server = api.server.lock().unwrap();
    server.containers.get_mut("trips").unwrap().revoked = true;
    drop(server);
    let refused = declare(&mut direct, "known_containers.add", &["trips", "books"]);
    assert_eq!(refused, json!(["books"]));
    api.push("note", "u1", "h1");
    assert!(received(&above).is_none());

    // The refusal ended the earlier grant, so a restored folder stays silent
    // for the device until it declares it again.
    let mut server = api.server.lock().unwrap();
    server.containers.get_mut("trips").unwrap().revoked = false;
    drop(server);
    api.push("note", "u2", "h2");
    assert!(received(&above).is_some());
    assert!(received(&direct).is_none());
}
