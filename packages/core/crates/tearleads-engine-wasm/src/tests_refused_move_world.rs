//! A device with folders, and a server that refuses its folder moves.
//!
//! [`Server`] answers every request the engine sends and records the moves, so
//! a move counts as sent only when its own request reaches the wire.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus};
use tearleads_client::repos::watermarks::{
    ContainerSyncLane, ContainerSyncWatermark, save_container_sync_watermark,
};

use crate::WasmEngineState;
use crate::host_bridge::{EngineHostCallbacks as _, HostRng, HostStoragePort};
use crate::test_host::NativeCallbackHost;
use crate::tests_child_projection_fixtures::{
    add_metadata_document, build_container_fixture, build_container_fixture_impl, projection_batch,
};
use crate::tests_intent_replay_extra::upsert_synced_ctr;
use crate::tests_live_sync::{
    DEV_ID, ORG_ID, RUNTIME_SEED, USER_ID, empty_sync_ok_response, setup_authed_engine,
};
use crate::tests_live_sync_fixtures::{
    ContainerFixture, LiveActor, build_doc_projection_for_container, call_ok, deliver_http_json,
    find_http_effect,
};
use crate::tests_mutations::ROOT_ID;
use crate::tests_wave8b_runtime::send_known_containers_ack;

pub(crate) const FOLDER: &str = "20000000-0000-4000-8000-000000000071";
pub(crate) const OTHER: &str = "20000000-0000-4000-8000-000000000072";
pub(crate) const DEST: &str = "20000000-0000-4000-8000-000000000073";
pub(crate) const ELSEWHERE: &str = "20000000-0000-4000-8000-000000000074";
pub(crate) const FOLDERS: [&str; 4] = [FOLDER, OTHER, DEST, ELSEWHERE];

const DENIED: LocalIntentSyncStatus = LocalIntentSyncStatus::Denied;

/// Answers the engine's requests and keeps what it was asked, in order.
pub(crate) struct Server {
    /// The verified projection batch of each folder it serves. It refuses to
    /// show any other.
    pub(crate) folders: BTreeMap<String, Value>,
    /// The batch of the document that holds the name of each of these folders.
    pub(crate) names: BTreeMap<String, Value>,
    /// Its answer to a move, and to a question about a folder it does not serve.
    pub(crate) refusal: Value,
    /// HTTP status returned for `/move` requests (defaults to 403).
    pub(crate) move_status: u16,
    /// What the next listing of each parent reports.
    pub(crate) listed: Vec<Value>,
    pub(crate) removed: Vec<Value>,
    /// Compact `idsPage` items returned for `idsOnly: true` root-membership sweeps.
    pub(crate) root_ids_items: Vec<Value>,
    pub(crate) requests: Vec<String>,
}

impl Server {
    fn answer(&mut self, url: &str, body: &Value) -> (u16, Value) {
        let path = url.strip_prefix("https://api.example").unwrap_or(url);
        self.requests.push(path.to_owned());
        if path.ends_with("/move")
            || path.ends_with("/containers/with-metadata-document")
            || path.ends_with("/documents")
        {
            return (self.move_status, self.refusal.clone());
        }
        if path.ends_with("/containers/writer-projections/query") {
            return self.projections(body);
        }
        if path.ends_with("/containers/parent-lanes/query") {
            return (200, self.listing(body));
        }
        if let Some(id) = path.strip_prefix("/documents/")
            && let Some(id) = id.strip_suffix("/sync")
        {
            let mut answer = empty_sync_ok_response(&[]);
            answer["documentId"] = json!(id);
            return (200, answer);
        }
        if path.contains("/organization-memberships") {
            return (200, json!({ "memberships": [], "revision": "rev-0" }));
        }
        if path.ends_with("/auth/ws-ticket") {
            return (200, json!({ "ticket": "ws-again" }));
        }
        (200, json!({ "results": [] }))
    }

    /// One answer for all folders `body` asks for, sharing their bundles.
    fn projections(&self, body: &Value) -> (u16, Value) {
        let mut all = Value::Null;
        for id in body["containerIds"].as_array().unwrap() {
            let id = id.as_str().unwrap();
            let Some(mut batch) = self.folders.get(id).cloned() else {
                return (403, self.refusal.clone());
            };
            if body["includeMetadataDocument"] == json!(true)
                && let Some(name) = self.names.get(id)
            {
                add_metadata_document(&mut batch, name);
            }
            if all.is_null() {
                all = batch;
                continue;
            }
            for (hash, bundle) in batch["bundles"].as_object().unwrap() {
                all["bundles"][hash] = bundle.clone();
            }
            let results = batch["results"].as_array().unwrap().clone();
            all["results"].as_array_mut().unwrap().extend(results);
        }
        (200, all)
    }

    fn listing(&mut self, body: &Value) -> Value {
        let lanes = body["lanes"].as_array().unwrap();
        let of_lane = |rows: &mut Vec<Value>, lane: &Value| -> Vec<Value> {
            rows.extract_if(.., |row| row["parentId"] == lane["parentId"])
                .collect()
        };
        let results: Vec<Value> = lanes
            .iter()
            .map(|lane| {
                if lane["idsOnly"].as_bool().unwrap_or(false) {
                    return json!({
                        "laneId": lane["laneId"],
                        "idsPage": {
                            "items": self.root_ids_items,
                            "hasMore": false,
                            "nextWatermark": null
                        }
                    });
                }
                json!({
                    "laneId": lane["laneId"],
                    "page": {
                        "items": of_lane(&mut self.listed, lane),
                        "tombstones": of_lane(&mut self.removed, lane),
                        "hasMore": false, "nextWatermark": null
                    }
                })
            })
            .collect();
        json!({ "results": results })
    }
}

/// A device and the server it talks to.
pub(crate) struct World {
    host: NativeCallbackHost,
    state: WasmEngineState,
    pub(crate) server: Server,
    actor: LiveActor,
    root: ContainerFixture,
    /// The last frame that the engine sent over the connection.
    sent_frame: Option<String>,
}

impl World {
    pub(crate) fn new() -> Self {
        let (host, mut state, actor) = setup_authed_engine(true);
        upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
        let root = build_container_fixture(&mut HostRng::new(&host), ORG_ID, ROOT_ID, &actor);
        for id in FOLDERS {
            upsert_synced_ctr(&host, &mut state, id, Some(ROOT_ID), id, None);
        }
        let server = Server {
            folders: BTreeMap::new(),
            names: BTreeMap::new(),
            refusal: json!({ "error": "denied" }),
            move_status: 403,
            listed: Vec::new(),
            removed: Vec::new(),
            root_ids_items: Vec::new(),
            requests: Vec::new(),
        };
        let mut world = Self {
            host,
            state,
            server,
            actor,
            root,
            sent_frame: None,
        };
        for id in FOLDERS {
            world.serve_under(id, ROOT_ID);
        }
        world
    }

    /// Serves `folder` as made in `parent`, which is a root to the server.
    pub(crate) fn serve_under(&mut self, folder: &str, parent: &str) {
        let rng = &mut HostRng::new(&self.host);
        let other = build_container_fixture(rng, ORG_ID, parent, &self.actor);
        let above = if parent == ROOT_ID {
            &self.root
        } else {
            &other
        };
        let within = Some((parent, above));
        let made =
            build_container_fixture_impl(rng, ORG_ID, folder, within, None, &self.actor, None);
        let batch = projection_batch(ORG_ID, &[above, &made]);
        let _ = self.server.folders.insert(folder.to_owned(), batch);
    }

    /// Serves `folder` under `parent`, which itself lives under `grandparent`.
    pub(crate) fn serve_nested_under(&mut self, folder: &str, parent: &str, grandparent: &str) {
        let rng = &mut HostRng::new(&self.host);
        let grand = build_container_fixture(rng, ORG_ID, grandparent, &self.actor);
        let mid = build_container_fixture_impl(
            rng,
            ORG_ID,
            parent,
            Some((grandparent, &grand)),
            None,
            &self.actor,
            None,
        );
        let leaf = build_container_fixture_impl(
            rng,
            ORG_ID,
            folder,
            Some((parent, &mid)),
            None,
            &self.actor,
            None,
        );
        let batch = projection_batch(ORG_ID, &[&grand, &mid, &leaf]);
        let _ = self.server.folders.insert(folder.to_owned(), batch);
    }

    /// Serves `folders` with their names, the first one made in the root and each other one
    /// in the one before it.
    pub(crate) fn serve_in_each_other(&mut self, folders: &[&str]) {
        let rng = &mut HostRng::new(&self.host);
        let mut made: Vec<ContainerFixture> = Vec::new();
        for (at, folder) in folders.iter().enumerate() {
            let within = match at.checked_sub(1) {
                Some(above) => (folders[above], &made[above]),
                None => (ROOT_ID, &self.root),
            };
            let next = build_container_fixture_impl(
                rng,
                ORG_ID,
                folder,
                Some(within),
                None,
                &self.actor,
                None,
            );
            let name_id = format!("meta-{folder}");
            let name = build_doc_projection_for_container(
                rng,
                ORG_ID,
                folder,
                &next,
                Some(within.1),
                &name_id,
                &self.actor,
            );
            let name = name.projection;
            let _ = self.server.names.insert((*folder).to_owned(), name);
            made.push(next);
            let path: Vec<_> = [&self.root].into_iter().chain(&made).collect();
            let batch = projection_batch(ORG_ID, &path);
            let _ = self.server.folders.insert((*folder).to_owned(), batch);
        }
    }

    /// Persists a root watermark so the next root crawl pairs an `idsOnly` sweep.
    pub(crate) fn save_root_watermark(&mut self) {
        let mut storage = HostStoragePort::new(&self.host);
        let wm = ContainerSyncWatermark {
            watermark_updated_at: "2026-04-07T00:00:00.000Z".to_owned(),
            watermark_id: ROOT_ID.to_owned(),
            updated_at: "2026-04-07T00:00:00.000Z".to_owned(),
        };
        let _ = save_container_sync_watermark(
            &mut storage,
            &ContainerSyncLane::Parent(None),
            &wm,
            None,
        )
        .unwrap();
    }

    /// A world where the server has refused to move `FOLDER` into `DEST`.
    pub(crate) fn with_refused_move() -> Self {
        let mut world = Self::new();
        world.move_folder(FOLDER, DEST);
        assert_eq!(world.run(), [sent(FOLDER)], "sent once, then refused");
        world.assert_parked(FOLDER);
        world
    }

    pub(crate) fn call(&mut self, method: &str, params: &Value) -> Value {
        let done = call_ok(&self.host, &mut self.state, method, params);
        let mut effects = done["effects"].as_array().into_iter().flatten();
        if let Some(frame) = effects.find_map(|effect| effect["text"].as_str()) {
            self.sent_frame = Some(frame.to_owned());
        }
        done
    }

    pub(crate) fn move_folder(&mut self, folder: &str, parent: &str) {
        let params = json!({ "containerId": folder, "targetParentId": parent });
        let _ = self.call("moveContainer", &params);
    }

    /// What the app sends for "Retry sync" on one item.
    pub(crate) fn retry(&mut self, folder: &str) {
        let _ = self.call("syncRequestCrawl", &json!({ "retryItemId": folder }));
    }

    /// Lists the root folder again, with `items` changed since the last time.
    pub(crate) fn list(&mut self, items: Vec<Value>) -> Vec<String> {
        self.list_in(ROOT_ID, items)
    }

    pub(crate) fn list_in(&mut self, parent: &str, items: Vec<Value>) -> Vec<String> {
        self.server.listed = items;
        let _ = self.call("syncRequestCrawl", &json!({ "parentId": parent }));
        let moves = self.run();
        assert!(self.server.listed.is_empty(), "the listing was asked for");
        moves
    }

    pub(crate) fn set_session(&mut self, token: &str) {
        let issued = self.host.now_ms();
        let session = json!({ "userId": USER_ID, "token": token, "issuedAtMs": issued });
        let _ = self.call("syncSetSession", &session);
    }

    /// What the app sends when it starts on the same database.
    pub(crate) fn relaunch(&mut self) {
        self.start();
        self.install_credentials();
    }

    /// The first half of a launch: nothing can be sent in a user's name yet.
    pub(crate) fn start(&mut self) {
        self.state = WasmEngineState::new();
        let _ = self.call("migrateSchema", &json!({}));
        let init = json!({
            "apiOrigin": "https://api.example", "appKind": "documents",
            "userId": USER_ID, "deviceId": DEV_ID,
        });
        let _ = self.call("syncInit", &init);
        self.set_session("bearer-relaunch");
        let _ = self.run();
        let _ = self.call("syncOnWsOpen", &json!({}));
    }

    /// The server confirms the connection. Only then does the engine ask for what it
    /// has missed.
    pub(crate) fn confirm_connection(&mut self) {
        let declared = self.sent_frame.take().expect("the held folders");
        let confirmed = send_known_containers_ack(&self.host, &mut self.state, &declared);
        let _ = self.answer_all(confirmed);
    }

    /// Launch ordering where credentials are installed before the first session.
    pub(crate) fn relaunch_credentials_first(&mut self) -> Vec<String> {
        self.state = WasmEngineState::new();
        let _ = self.call("migrateSchema", &json!({}));
        let init = json!({
            "apiOrigin": "https://api.example", "appKind": "documents",
            "userId": USER_ID, "deviceId": DEV_ID,
        });
        let _ = self.call("syncInit", &init);
        self.install_credentials();
        self.set_session("bearer-relaunch");
        let mut moves = self.run();
        let _ = self.call("syncOnWsOpen", &json!({}));
        moves.extend(self.run());
        moves
    }

    pub(crate) fn install_credentials(&mut self) {
        let credentials = LiveActor::new(7, ORG_ID, USER_ID, DEV_ID).credentials_json(RUNTIME_SEED);
        let _ = self.call("syncInstallCredentials", &credentials);
    }

    /// Lists the root folder again, without `folder`.
    pub(crate) fn remove(&mut self, folder: &str, reason: &str) {
        self.server.removed = vec![removed(folder, reason)];
        let _ = self.list(Vec::new());
        assert!(self.server.removed.is_empty(), "the listing was asked for");
    }

    /// Runs the engine until it has nothing left to send, and returns the moves
    /// it sent on the way.
    pub(crate) fn run(&mut self) -> Vec<String> {
        let before = self.server.requests.len();
        for _ in 0..60 {
            let step = self.call("syncStep", &json!({}));
            if !self.answer_all(step) {
                let sent = self.server.requests[before..].iter();
                return sent
                    .filter(|path| path.ends_with("/move"))
                    .cloned()
                    .collect();
            }
        }
        panic!("the engine never came to rest: {:?}", self.server.requests);
    }

    /// Answers the request in `step` and each that follows. Returns whether there was one.
    fn answer_all(&mut self, mut step: Value) -> bool {
        let mut was_asked = false;
        while let Some((id, _, url, body)) = find_http_effect(&step) {
            was_asked = true;
            let (status, answer) = self.server.answer(&url, &body);
            step = deliver_http_json(&self.host, &mut self.state, id, status, &answer);
        }
        was_asked
    }

    /// Lets an hour pass in steps short enough to meet every retry timer.
    pub(crate) fn run_for_an_hour(&mut self) -> Vec<String> {
        let mut moves = Vec::new();
        for _ in 0..60 {
            self.host.advance_ms(60_000);
            moves.extend(self.run());
        }
        moves
    }

    pub(crate) fn host(&self) -> &NativeCallbackHost {
        &self.host
    }

    pub(crate) fn queued_move(&self, folder: &str) -> Option<LocalIntentRecord> {
        let mut storage = HostStoragePort::new(&self.host);
        get_local_intent(&mut storage, LocalIntentLane::ContainerMove, folder).unwrap()
    }

    pub(crate) fn parent_of(&self, folder: &str) -> Option<String> {
        let mut storage = HostStoragePort::new(&self.host);
        get_container(&mut storage, folder).unwrap()?.parent_id
    }

    pub(crate) fn assert_parked(&self, folder: &str) {
        let intent = self.queued_move(folder).expect("the move is still there");
        let state = (intent.sync_status, intent.failure_code.as_deref());
        assert_eq!(state, (DENIED, Some("move_access_denied")));
        assert!(intent.last_error.is_some_and(|reason| !reason.is_empty()));
    }
}

pub(crate) fn sent(folder: &str) -> String {
    format!("/containers/{folder}/move")
}

/// `folder` as a listing of its parent reports it.
pub(crate) fn listed(folder: &str, parent: &str, level: &str) -> Value {
    json!({
        "id": folder, "organizationId": ORG_ID, "parentId": parent,
        "systemSlot": null, "metadataDocumentId": format!("meta-{folder}"),
        "effectiveAccessLevel": level, "restorationId": null,
        "hasChildContainers": false, "createdAt": "2026-04-07T00:00:00.000Z",
        "updatedAt": "2026-04-08T00:00:00.000Z",
    })
}

/// `folder` as a listing of the root reports it once access to it is back.
pub(crate) fn restored(folder: &str) -> Value {
    let mut item = listed(folder, ROOT_ID, "admin");
    item["restorationId"] = json!("5e".repeat(32));
    item["updatedAt"] = json!("2026-04-10T00:00:00.000Z");
    item
}

/// `folder` as a listing of the root reports it once it is gone.
pub(crate) fn removed(folder: &str, reason: &str) -> Value {
    json!({
        "containerId": folder, "parentId": ROOT_ID, "reason": reason,
        "updatedAt": "2026-04-09T00:00:00.000Z",
    })
}

/// Compact `idsPage` root item returned by an `idsOnly: true` membership sweep.
pub(crate) fn root_ids_item(folder: &str, level: &str) -> Value {
    json!({
        "id": folder,
        "organizationId": ORG_ID,
        "parentId": Value::Null,
        "effectiveAccessLevel": level,
        "systemSlot": Value::Null,
    })
}

pub(crate) const NOTHING: [String; 0] = [];
