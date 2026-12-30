//! Nothing signs a folder listing, so the server can show a folder that is signed under SHARED
//! in the user's private folder. What the user writes there must not leave for the people of
//! SHARED until the user explicitly confirms the verified signed path.
//!
//! Every case runs with that listing and with the same folder honestly signed in the private
//! folder, where everything must leave.

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};

use super::bound::{LOCAL_ID, ask_for_sync, bind_note};
use super::*;
use crate::documents::tests_child_projection_fixtures::{
    build_container_fixture_impl, projection_batch,
};
use crate::host_bridge::{EngineHostCallbacks as _, HostRng};
use crate::session_state::WasmEngineState;
use crate::sync::intents::tests_intent_replay_extra::upsert_synced_ctr;
use crate::sync::tests_live_sync::USER_ID;
use crate::sync::tests_live_sync_fixtures::build_doc_projection_for_container;

#[path = "tests_text_places_confirm.rs"]
mod confirm;
#[path = "tests_text_places_edges.rs"]
mod edges;
#[path = "tests_text_places_hidden.rs"]
mod hidden;

const SHARED_ID: &str = "20000000-0000-4000-8000-0000000000bb";
const PLANS_ID: &str = "20000000-0000-4000-8000-0000000000dd";
const SUB_ID: &str = "20000000-0000-4000-8000-0000000000ee";
const NEW_NOTE: &str = "00000000-0000-4000-8000-0000000000d1";
const SINCE: &str = "2026-04-07T00:00:00.000Z";

#[derive(Clone, Copy, Debug, PartialEq)]
enum SignedUnder {
    Shared,
    Private,
}

/// Lists PLANS in the private root folder, wherever it is signed.
struct Server {
    folders: Vec<(&'static str, Value)>,
    /// The document of the existing note.
    document: Value,
    asked: Vec<String>,
    sent: Vec<(String, Value)>,
}

impl Server {
    fn folder_lanes(body: &Value) -> Value {
        let lanes = body["lanes"].as_array().unwrap().iter().map(|lane| {
            let root = json!({
                "id": ROOT_ID, "organizationId": ORG_ID, "parentId": null,
                "effectiveAccessLevel": "admin", "systemSlot": null,
            });
            if lane["idsOnly"] == true {
                return json!({ "laneId": lane["laneId"], "idsPage": {
                    "items": [root], "hasMore": false, "nextWatermark": null,
                }});
            }
            let plans = json!({
                "id": PLANS_ID, "organizationId": ORG_ID, "parentId": ROOT_ID,
                "systemSlot": null, "metadataDocumentId": format!("meta-{PLANS_ID}"),
                "effectiveAccessLevel": "admin", "restorationId": null,
                "hasChildContainers": false, "createdAt": SINCE, "updatedAt": SINCE,
            });
            let items = if lane["parentId"] == ROOT_ID {
                vec![plans]
            } else {
                vec![]
            };
            json!({ "laneId": lane["laneId"], "page": {
                "items": items, "tombstones": [], "hasMore": false, "nextWatermark": null,
            }})
        });
        json!({ "results": lanes.collect::<Vec<_>>() })
    }

    fn answer(&mut self, url: &str, body: &Value) -> (u16, Value) {
        self.asked
            .push(url.trim_start_matches("https://api.example").to_owned());
        if url.ends_with("/containers/parent-lanes/query") {
            return (200, Self::folder_lanes(body));
        }
        if url.ends_with("/containers/documents/query") {
            let lanes = body["lanes"].as_array().unwrap().iter().map(|lane| {
                json!({ "laneId": lane["laneId"], "page": {
                    "items": [], "tombstones": [], "hasMore": false, "nextWatermark": null,
                }})
            });
            return (200, json!({ "results": lanes.collect::<Vec<_>>() }));
        }
        if url.ends_with("/containers/writer-projections/query") {
            let ids: Vec<&str> = body["containerIds"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            if ids.len() == 1
                && let Some((_, folder)) = self.folders.iter().find(|(id, _)| *id == ids[0])
            {
                return (200, folder.clone());
            }
            if ids.len() > 1 {
                let mut bundles = serde_json::Map::new();
                let mut results = Vec::new();
                let mut policies = serde_json::Map::new();
                for asked in ids {
                    if let Some((_, folder)) = self.folders.iter().find(|(id, _)| *id == asked) {
                        if let Some(b) = folder["bundles"].as_object() {
                            bundles.extend(b.clone());
                        }
                        if let Some(r) = folder["results"].as_array() {
                            results.extend(r.iter().cloned());
                        }
                        if let Some(p) = folder["policyEvidenceByOrganization"].as_object() {
                            policies.extend(p.clone());
                        }
                    }
                }
                return (
                    200,
                    json!({
                        "bundles": bundles, "omittedBundles": [],
                        "policyEvidenceByOrganization": policies, "results": results,
                    }),
                );
            }
        }
        if url.ends_with("/documents/writer-projections/query") {
            return (200, self.document.clone());
        }
        if url.ends_with("/attachments") {
            return (200, json!({ "attachments": [] }));
        }
        if url.ends_with("/events/ticket") {
            return (200, json!({ "ticket": "ws-live-2" }));
        }
        self.sent.push((url.to_owned(), body.clone()));
        (503, json!({ "error": "offline" }))
    }

    fn collect_effects(
        step: &Value,
        queue: &mut std::collections::VecDeque<(u64, String, Value)>,
        open_ws: &mut bool,
    ) {
        if let Some(effects) = step["effects"].as_array() {
            for eff in effects {
                if eff["type"] == "sendHttp" {
                    let id = eff["requestId"].as_u64().unwrap();
                    let url = eff["url"].as_str().unwrap().to_owned();
                    let body = eff["bodyBase64"].as_str().map_or(Value::Null, |b64| {
                        let raw = tearleads_core::keying::base64::decode_canonical_base64(b64)
                            .unwrap_or_default();
                        serde_json::from_slice(&raw).unwrap_or(Value::Null)
                    });
                    queue.push_back((id, url, body));
                } else if eff["type"] == "connectWebSocket" {
                    *open_ws = true;
                }
            }
        }
    }

    fn serve(&mut self, host: &NativeCallbackHost, state: &mut WasmEngineState) {
        let step = call_ok(host, state, "syncStep", &json!({}));
        self.serve_from(host, state, &step);
    }

    fn serve_from(
        &mut self,
        host: &NativeCallbackHost,
        state: &mut WasmEngineState,
        initial: &Value,
    ) {
        let mut queue = std::collections::VecDeque::new();
        let mut open_ws = false;
        Self::collect_effects(initial, &mut queue, &mut open_ws);
        for _ in 0..80 {
            if open_ws {
                open_ws = false;
                let ws_step = call_ok(host, state, "syncOnWsOpen", &json!({}));
                Self::collect_effects(&ws_step, &mut queue, &mut open_ws);
                continue;
            }
            if queue.is_empty() {
                let step = call_ok(host, state, "syncStep", &json!({}));
                Self::collect_effects(&step, &mut queue, &mut open_ws);
                if open_ws {
                    continue;
                }
            }
            let Some((id, url, body)) = queue.pop_front() else {
                return;
            };
            let (status, answer) = self.answer(&url, &body);
            let step = deliver_http_json(host, state, id, status, &answer);
            Self::collect_effects(&step, &mut queue, &mut open_ws);
        }
        panic!("the device does not come to rest: {:?}", self.sent);
    }

    /// How often something was sent to an address that ends so.
    fn sent_to(&self, end: &str) -> usize {
        let is_write = |body: &Value| body["outgoingUpdates"] != json!([]);
        let sent = self.sent.iter();
        sent.filter(|(url, body)| url.ends_with(end) && is_write(body))
            .count()
    }
}

/// A device that shows PLANS in the user's private folder.
fn device_showing_plans(
    signed: SignedUnder,
    note_in: &str,
) -> (NativeCallbackHost, WasmEngineState, Server) {
    let (host, mut state, actor, other) = setup_foreign_collision_engine();
    let mut rng = HostRng::new(&host);
    let mut folder = |id, parent, owner, reader| {
        build_container_fixture_impl(&mut rng, ORG_ID, id, parent, None, owner, reader)
    };
    let root = folder(ROOT_ID, None, &actor, None);
    let shared = folder(SHARED_ID, None, &other, Some(&actor));
    let (above, plans) = match signed {
        SignedUnder::Shared => {
            let plans = folder(PLANS_ID, Some((SHARED_ID, &shared)), &other, Some(&actor));
            (&shared, plans)
        }
        SignedUnder::Private => (
            &root,
            folder(PLANS_ID, Some((ROOT_ID, &root)), &actor, None),
        ),
    };
    let doc_id = derive_stable_document_id(LOCAL_ID);
    let (holder, parent) = if note_in == PLANS_ID {
        (&plans, Some(above))
    } else {
        (&root, None)
    };
    let document = build_doc_projection_for_container(
        &mut rng, ORG_ID, note_in, holder, parent, &doc_id, &actor,
    );
    let mut server = Server {
        folders: vec![
            (ROOT_ID, projection_batch(ORG_ID, &[&root])),
            (PLANS_ID, projection_batch(ORG_ID, &[above, &plans])),
        ],
        document: document.projection,
        sent: Vec::new(),
        asked: Vec::new(),
    };
    let _ = call_ok(
        &host,
        &mut state,
        "syncRequestCrawl",
        &json!({ "parentId": ROOT_ID }),
    );
    server.serve(&host, &mut state);
    assert_eq!(server.sent, Vec::new());
    (host, state, server)
}

fn save_diary_note(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    local_id: &str,
    with_server_id: bool,
    folder: &str,
    attachments: Option<Value>,
) {
    let mut payload = json!({
        "localId": local_id, "containerId": folder, "organizationId": ORG_ID,
        "documentKind": "note", "title": "diary", "text": "my private text",
        "userId": USER_ID, "runtimePeerSeed": RUNTIME_SEED,
    });
    if with_server_id {
        payload["documentId"] = json!(derive_stable_document_id(local_id));
    }
    if let Some(files) = attachments {
        payload["attachments"] = files;
    }
    let _ = call_ok(host, state, "saveDocument", &payload);
}

fn type_a_new_note(host: &NativeCallbackHost, state: &mut WasmEngineState) {
    save_diary_note(host, state, NEW_NOTE, false, PLANS_ID, None);
}

/// A note that the server has, in `folder`, with text that waits to be sent.
fn type_in_a_known_note(host: &NativeCallbackHost, state: &mut WasmEngineState, folder: &str) {
    save_diary_note(host, state, LOCAL_ID, true, folder, None);
}

fn type_in_plans(host: &NativeCallbackHost, state: &mut WasmEngineState) {
    type_in_a_known_note(host, state, PLANS_ID);
}

/// Queues an attachment on `LOCAL_ID`, optionally marking prior history updates settled first.
fn attach_file_in(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    folder: &str,
    (slot_id, storage_key, payload): (&str, &str, &[u8]),
    settle_history: bool,
) {
    use tearleads_client::repos::attachments::{
        PendingAttachmentRecord, upsert_pending_attachment,
    };
    let key = encode_canonical_base64(&[0x5A_u8; 32]);
    let _ = call_ok(
        host,
        state,
        "installBlobKey",
        &json!({ "blobKeyBase64": key, "blobNamespace": "ns-text-places" }),
    );
    let _ = call_ok(
        host,
        state,
        "writeBlob",
        &json!({ "storageKey": storage_key, "dataBase64": encode_canonical_base64(payload) }),
    );
    let digest = tearleads_engine::sync::hex_lower(&tearleads_core::hash::sha256_bytes(payload));
    save_diary_note(
        host,
        state,
        LOCAL_ID,
        true,
        folder,
        Some(json!([{
            "slotId": slot_id, "name": "scan.pdf", "mimeType": "application/pdf",
            "byteLength": payload.len(), "contentSha256": digest,
        }])),
    );
    if settle_history {
        // Mark the seed history as settled so Loro retains the attachment slot without queued edits.
        let sql = r#"UPDATE "document_history_updates" SET update_id = NULL, origin = 'remote',
                     partial_start_version_vector = NULL, partial_end_version_vector = NULL
                     WHERE local_id = ?1"#;
        HostStoragePort::new(host)
            .exec(&SqlQuery {
                sql: sql.to_owned(),
                bindings: vec![SqlValue::Text(LOCAL_ID.to_owned())],
            })
            .unwrap();
    }
    let rec = PendingAttachmentRecord {
        local_id: LOCAL_ID.to_owned(),
        slot_id: slot_id.to_owned(),
        name: "scan.pdf".to_owned(),
        mime_type: Some("application/pdf".to_owned()),
        storage_key: storage_key.to_owned(),
        byte_length: i64::try_from(payload.len()).unwrap(),
        content_sha256: digest,
        created_at: SINCE.to_owned(),
        requeued: false,
        upload: None,
    };
    upsert_pending_attachment(&mut HostStoragePort::new(host), &rec).unwrap();
    ask_for_sync(host, state, LOCAL_ID, &derive_stable_document_id(LOCAL_ID));
}

/// A file waits in a note that has nothing else to send.
fn attach_a_file(host: &NativeCallbackHost, state: &mut WasmEngineState) {
    attach_file_in(host, state, PLANS_ID, ("slot-1", "blob-1", b"test"), true);
}

fn move_a_plain_note(host: &NativeCallbackHost, state: &mut WasmEngineState) {
    type_in_a_known_note(host, state, ROOT_ID);
    let moved = call_ok(
        host,
        state,
        "relinkDocument",
        &json!({
            "localId": LOCAL_ID, "targetContainerId": PLANS_ID,
            "addContainerIds": [PLANS_ID], "removeContainerIds": [ROOT_ID],
        }),
    );
    assert_eq!(moved["intentEnqueued"], json!(true), "{moved}");
}

fn move_a_note(host: &NativeCallbackHost, state: &mut WasmEngineState) {
    bind_note(host, state, LOCAL_ID, &derive_stable_document_id(LOCAL_ID));
    let _ = call_ok(
        host,
        state,
        "relinkDocument",
        &json!({
            "localId": LOCAL_ID, "targetContainerId": PLANS_ID,
            "addContainerIds": [PLANS_ID], "removeContainerIds": [ROOT_ID],
        }),
    );
}

type Act = fn(&NativeCallbackHost, &mut WasmEngineState);

/// How often the device sends what `act` puts into PLANS: for the dishonest listing, and for
/// the honest one.
fn sent_after(note_in: &str, act: Act, end: &str) -> [usize; 2] {
    [SignedUnder::Shared, SignedUnder::Private].map(|signed| {
        let (host, mut state, mut server) = device_showing_plans(signed, note_in);
        server.asked.clear();
        act(&host, &mut state);
        server.serve(&host, &mut state);
        server.sent_to(end)
    })
}

#[test]
fn a_new_note_does_not_leave_for_the_people_of_another_folder() {
    assert_eq!(sent_after(ROOT_ID, type_a_new_note, "/documents"), [0, 1]);
}

#[test]
fn a_note_is_not_moved_to_the_people_of_another_folder() {
    assert_eq!(sent_after(ROOT_ID, move_a_note, "/link"), [0, 1]);
}

#[test]
fn a_plain_note_is_not_moved_to_the_people_of_another_folder() {
    assert_eq!(sent_after(ROOT_ID, move_a_plain_note, "/link"), [0, 1]);
}

#[test]
fn text_in_a_note_does_not_leave_for_the_people_of_another_folder() {
    assert_eq!(sent_after(PLANS_ID, type_in_plans, "/sync"), [0, 1]);
}

#[test]
fn a_file_does_not_leave_for_the_people_of_another_folder() {
    let sent = [SignedUnder::Shared, SignedUnder::Private].map(|signed| {
        let (host, mut state, mut server) = device_showing_plans(signed, PLANS_ID);
        server.asked.clear();
        attach_a_file(&host, &mut state);
        server.serve(&host, &mut state);
        server
            .sent
            .iter()
            .filter(|(url, _)| url.contains("/blobs/"))
            .count()
            .min(1)
    });
    assert_eq!(sent, [0, 1]);
}

/// The folder moves to SHARED, signed and listed, after the user wrote in it.
fn move_plans_to_shared(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    server: &mut Server,
    moved: &Value,
) {
    upsert_synced_ctr(host, state, SHARED_ID, None, "SHARED", None);
    upsert_synced_ctr(host, state, PLANS_ID, Some(SHARED_ID), "PLANS", None);
    for (id, folder) in &mut server.folders {
        if *id == PLANS_ID {
            folder.clone_from(moved);
        }
    }
}

/// Restarts the engine on the same SQLite host, opening WebSocket before
/// installing credentials so no held writes race ahead of test setup.
fn restart_authed_engine(host: &NativeCallbackHost, server: &mut Server) -> WasmEngineState {
    let actor = LiveActor::new(7, ORG_ID, USER_ID, crate::sync::tests_live_sync::DEV_ID);
    let other = LiveActor::new(77, ORG_ID, "foreign-doc-user", "foreign-doc-dev");
    let mut state = WasmEngineState::new();
    let _ = call_ok(host, &mut state, "migrateSchema", &json!({}));
    let _ = call_ok(
        host,
        &mut state,
        "syncInit",
        &json!({
            "apiOrigin": "https://api.example",
            "appKind": "documents",
            "userId": USER_ID,
            "deviceId": crate::sync::tests_live_sync::DEV_ID,
        }),
    );
    let _ = call_ok(
        host,
        &mut state,
        "syncSetSession",
        &json!({
            "userId": USER_ID,
            "token": "bearer-live-1",
            "issuedAtMs": host.now_ms(),
            "loginWsTicket": { "ticket": "ws-live-1", "issuedAtMs": host.now_ms() },
        }),
    );
    // Open WS and drain any credential-free startup effects before installing credentials.
    server.serve(host, &mut state);
    install_credentials_with_extra_signer(host, &mut state, &actor, &other);
    state
}
