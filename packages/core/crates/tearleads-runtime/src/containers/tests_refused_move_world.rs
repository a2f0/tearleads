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
use crate::documents::tests_child_projection_fixtures::{
    build_container_fixture, build_container_fixture_impl, projection_batch,
};
use crate::host_bridge::{EngineHostCallbacks as _, HostRng, HostStoragePort};
use crate::remote::tests_mutations::ROOT_ID;
use crate::sync::intents::tests_intent_replay_extra::upsert_synced_ctr;
use crate::sync::tests_live_sync::{DEV_ID, ORG_ID, RUNTIME_SEED, USER_ID, setup_authed_engine};
use crate::sync::tests_live_sync_fixtures::{
    ContainerFixture, LiveActor, build_doc_projection_for_container, call_ok, deliver_http_json,
    find_http_effect,
};
use crate::test_host::{
    NativeCallbackHost, call_proto_ok, deliver_http_json_proto, find_proto_http,
    find_send_ws_text_effect, send_known_containers_ack_proto, sync_init_origin_proto,
    sync_on_ws_open_proto, sync_set_session_proto,
};

pub(crate) const FOLDER: &str = "20000000-0000-4000-8000-000000000071";
pub(crate) const OTHER: &str = "20000000-0000-4000-8000-000000000072";
pub(crate) const DEST: &str = "20000000-0000-4000-8000-000000000073";
pub(crate) const ELSEWHERE: &str = "20000000-0000-4000-8000-000000000074";
pub(crate) const FOLDERS: [&str; 4] = [FOLDER, OTHER, DEST, ELSEWHERE];

const DENIED: LocalIntentSyncStatus = LocalIntentSyncStatus::Denied;

#[path = "tests_refused_move_access.rs"]
pub(crate) mod access;
#[path = "tests_refused_move_server.rs"]
pub(crate) mod server;
use server::Server;

/// A device and the server it talks to.
pub(crate) struct World {
    host: NativeCallbackHost,
    state: WasmEngineState,
    pub(crate) server: Server,
    actor: LiveActor,
    root: ContainerFixture,
    /// The last frame that the engine sent over the connection.
    sent_frame: Option<String>,
    /// The requests whose answers made the page read its folders again.
    pub(crate) shown_after: Vec<String>,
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
            pull_status: 200,
            listed: Vec::new(),
            removed: Vec::new(),
            root_ids_items: Vec::new(),
            revoke_prev_states: BTreeMap::new(),
            requests: Vec::new(),
        };
        let mut world = Self {
            host,
            state,
            server,
            actor,
            root,
            sent_frame: None,
            shown_after: Vec::new(),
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
        let _ = crate::test_host::move_container_proto(&self.host, &mut self.state, folder, parent)
            .unwrap();
    }

    pub(crate) fn create_child(&mut self, parent_id: &str, name: &str) -> String {
        crate::test_host::create_child_id_proto(
            &self.host,
            &mut self.state,
            parent_id,
            Some(ORG_ID),
            name,
            RUNTIME_SEED,
        )
    }

    pub(crate) fn set_pause(&mut self, org_id: &str, paused: bool) {
        crate::test_host::set_org_sync_pause_proto(&self.host, &mut self.state, org_id, paused);
    }

    /// What the app sends for "Retry sync" on one item.
    pub(crate) fn retry(&mut self, folder: &str) {
        let _ = self.call("syncRequestCrawl", &json!({ "retryItemId": folder }));
    }

    pub(crate) fn cancel_move(&mut self, folder: &str) {
        let _ = crate::test_host::cancel_container_move_proto(&self.host, &mut self.state, folder)
            .unwrap();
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
        let _ = sync_set_session_proto(&self.host, &mut self.state, USER_ID, token, issued, None);
    }

    /// What the app sends when it starts on the same database.
    pub(crate) fn relaunch(&mut self) {
        self.start();
        self.install_credentials();
    }

    /// The first half of a launch: nothing can be sent in a user's name yet.
    pub(crate) fn start(&mut self) {
        self.state = WasmEngineState::new();
        crate::test_host::migrate_schema_proto(&self.host, &mut self.state);
        let _ = sync_init_origin_proto(
            &self.host,
            &mut self.state,
            "https://api.example",
            Some("documents"),
            USER_ID,
            DEV_ID,
        );
        self.set_session("bearer-relaunch");
        let _ = self.run();
        let open = sync_on_ws_open_proto(&self.host, &mut self.state);
        if let Some(frame) = find_send_ws_text_effect(&open) {
            self.sent_frame = Some(frame.to_owned());
        }
    }

    /// The server confirms the connection. Only then does the engine ask for what it
    /// has missed.
    pub(crate) fn confirm_connection(&mut self) {
        let declared = self.sent_frame.take().expect("the held folders");
        let confirmed = send_known_containers_ack_proto(&self.host, &mut self.state, &declared);
        let _ = self.answer_all_proto(confirmed);
    }

    /// Launch ordering where credentials are installed before the first session.
    pub(crate) fn relaunch_credentials_first(&mut self) -> Vec<String> {
        self.state = WasmEngineState::new();
        crate::test_host::migrate_schema_proto(&self.host, &mut self.state);
        let _ = sync_init_origin_proto(
            &self.host,
            &mut self.state,
            "https://api.example",
            Some("documents"),
            USER_ID,
            DEV_ID,
        );
        self.install_credentials();
        self.set_session("bearer-relaunch");
        let mut moves = self.run();
        let open = sync_on_ws_open_proto(&self.host, &mut self.state);
        if let Some(frame) = find_send_ws_text_effect(&open) {
            self.sent_frame = Some(frame.to_owned());
        }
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

    fn answer_all_proto(&mut self, mut step: tearleads_proto::engine::v1::SyncStatus) -> bool {
        let mut was_asked = false;
        while let Some((id, _, url, body)) = find_proto_http(&step) {
            was_asked = true;
            let (status, answer) = self.server.answer(&url, &body);
            step = deliver_http_json_proto(
                &self.host,
                &mut self.state,
                id,
                u32::from(status),
                &answer,
            );
            if step.effects.iter().any(|eff| {
                matches!(
                    &eff.effect,
                    Some(tearleads_proto::engine::v1::host_effect::Effect::InvalidateSlices(s))
                        if s.slice_keys.iter().any(|k| k == "explorer")
                )
            }) {
                self.shown_after
                    .extend(self.server.requests.last().cloned());
            }
        }
        was_asked
    }

    /// Answers the request in `step` and each that follows. Returns whether there was one.
    fn answer_all(&mut self, mut step: Value) -> bool {
        let mut was_asked = false;
        while let Some((id, _, url, body)) = find_http_effect(&step) {
            was_asked = true;
            let (status, answer) = self.server.answer(&url, &body);
            step = deliver_http_json(&self.host, &mut self.state, id, status, &answer);
            let mut effects = step["effects"].as_array().into_iter().flatten();
            if effects.any(|effect| has_slice(effect, "explorer")) {
                self.shown_after
                    .extend(self.server.requests.last().cloned());
            }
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

    pub(crate) fn from_parts(
        host: NativeCallbackHost,
        state: WasmEngineState,
        server: Server,
        actor: LiveActor,
        root: ContainerFixture,
    ) -> Self {
        Self {
            host,
            state,
            server,
            actor,
            root,
            sent_frame: None,
            shown_after: Vec::new(),
        }
    }

    pub(crate) fn actor(&self) -> &LiveActor {
        &self.actor
    }

    pub(crate) fn with_host_and_state<T>(
        &mut self,
        f: impl FnOnce(&NativeCallbackHost, &mut WasmEngineState) -> T,
    ) -> T {
        f(&self.host, &mut self.state)
    }

    pub(crate) fn list_local_sync_notices(
        &mut self,
    ) -> Vec<tearleads_proto::engine::v1::LocalSyncNoticeSummary> {
        call_proto_ok::<_, tearleads_proto::engine::v1::ListLocalSyncNoticesResponse>(
            &self.host,
            &mut self.state,
            "tearleads.engine.v1.EngineOrgService/ListLocalSyncNotices",
            &tearleads_proto::engine::v1::ListLocalSyncNoticesRequest {},
        )
        .notices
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

fn has_slice(effect: &Value, slice: &str) -> bool {
    let mut slices = effect["sliceKeys"].as_array().into_iter().flatten();
    slices.any(|key| key == slice)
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
