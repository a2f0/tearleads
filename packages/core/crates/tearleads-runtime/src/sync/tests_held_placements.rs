//! What it costs that somebody takes notes out of a folder, and what asks for the
//! head of a note that is hidden there.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::documents::{
    DocumentProjectionRecord, delete_document_projection, get_document_projection,
    list_document_container_links, replace_document_container_links, upsert_document_projection,
};
use tearleads_client::repos::tombstone_holds::{
    ContainerDocumentTombstoneHold, list_shown_document_container_links, save_tombstone_hold,
};

use crate::WasmEngineState;
use crate::documents::tests_moved_note_place::nothing_listed;
use crate::host_bridge::{HostRng, HostStoragePort};
use crate::remote::tests_mutations::ROOT_ID;
use crate::sync::intents::tests_intent_replay_extra::upsert_synced_ctr;
use crate::sync::recovery::tests_root_membership_sweep::has_slice;
use crate::sync::tests_live_sync::{
    self as live, ORG_ID, setup_authed_engine, start_authed_engine,
};
use crate::sync::tests_live_sync_fixtures::{self as signed, call_ok, deliver_http_json};
use crate::sync::tests_wave8b_runtime::{covered_document, seed_doc_row};
use crate::test_host::NativeCallbackHost;

const HOME: &str = "20000000-0000-4000-8000-0000000000b1";
const NEXT: &str = "20000000-0000-4000-8000-0000000000b2";
/// The version of a note without any edit.
const NO_VERSION: &str = "AA==";
const SINCE: &str = "2026-04-07T00:00:00.000Z";

/// A device that shows notes in [`HOME`], and a server on which they are in [`NEXT`].
struct Device {
    host: NativeCallbackHost,
    state: WasmEngineState,
    user: signed::LiveActor,
    /// The answer to a query for the head of each note alone.
    heads: Vec<(String, signed::DocProjectionFixture)>,
    /// A folder, and what its next listing says.
    news: Option<(&'static str, Value)>,
    /// How the server answers a query for heads.
    status: u16,
    /// How many heads each query asked for, and how many notes each pull.
    head_queries: Vec<usize>,
    pulls: Vec<usize>,
    listings: usize,
    others: Vec<String>,
    /// Whether the folder was drawn again after a head had come.
    is_drawn_again: bool,
}

/// How a listing ends before its last page.
#[derive(Debug, Clone, Copy)]
enum Cut {
    Unavailable,
    Stalled,
    Interrupted,
}

impl Device {
    fn with_notes(count: usize) -> Self {
        let (host, mut state, user) = setup_authed_engine(true);
        upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
        for folder in [HOME, NEXT] {
            upsert_synced_ctr(&host, &mut state, folder, Some(ROOT_ID), folder, None);
        }
        let mut rng = HostRng::new(&host);
        let next = signed::build_container_fixture(&mut rng, ORG_ID, NEXT, &user);
        let mut heads = Vec::new();
        for n in 0..count {
            let id = format!("30000000-0000-4000-8000-0000000002{n:02}");
            let head = signed::build_doc_projection_for_container(
                &mut rng, ORG_ID, NEXT, &next, None, &id, &user,
            );
            seed_doc_row(&host, &format!("note-{n:02}"), &id, NO_VERSION);
            let mut storage = HostStoragePort::new(&host);
            replace_document_container_links(&mut storage, &id, &[HOME], SINCE).unwrap();
            heads.push((id, head));
        }
        let mut device = Self {
            host,
            state,
            user,
            heads,
            news: None,
            status: 200,
            head_queries: Vec::new(),
            pulls: Vec::new(),
            listings: 0,
            others: Vec::new(),
            is_drawn_again: false,
        };
        // What a new session asks for in any case.
        device.serve();
        device.forget_requests();
        device
    }

    fn forget_requests(&mut self) {
        self.head_queries.clear();
        self.pulls.clear();
        self.others.clear();
        self.listings = 0;
    }

    fn answer(&mut self, url: &str, body: &Value) -> (u16, Value) {
        if url.ends_with("/documents/writer-projections/query") {
            let asked = body["documentIds"].as_array().unwrap();
            self.head_queries.push(asked.len());
            if self.status != 200 {
                return (self.status, json!({ "error": "refused" }));
            }
            let mut found = self
                .heads
                .iter()
                .filter(|(id, _)| asked.contains(&json!(id)));
            let mut all = found.next().unwrap().1.projection.clone();
            for (_, one) in found {
                let bundles = one.projection["bundles"].as_object().unwrap().clone();
                all["bundles"].as_object_mut().unwrap().extend(bundles);
                let results = one.projection["results"].as_array().unwrap().clone();
                all["results"].as_array_mut().unwrap().extend(results);
            }
            return (200, all);
        }
        if url.ends_with("/documents/pulls/query") || url.ends_with("/sync") {
            let one = [json!({ "documentId": url.rsplit('/').nth(1) })];
            let asked = body["items"].as_array().map_or(&one[..], Vec::as_slice);
            self.pulls.push(asked.len());
            let mut results = Vec::from_iter(asked.iter().map(|item| {
                let mut sync = live::empty_sync_ok_response(&[]);
                sync["documentId"] = item["documentId"].clone();
                json!({ "documentId": item["documentId"], "sync": sync })
            }));
            let answer = if url.ends_with("/sync") {
                results[0]["sync"].take()
            } else {
                json!({ "results": results })
            };
            return (200, answer);
        }
        if body.get("lanes").is_none() {
            self.others.push(url.to_owned());
            return (404, json!({ "error": "not found" }));
        }
        let mut answer = nothing_listed(body);
        if url.ends_with("/containers/documents/query") {
            self.listings += 1;
            let news = self.news.take_if(|(folder, _)| {
                let mut lanes = body["lanes"].as_array().unwrap().iter();
                lanes.any(|lane| lane["containerId"] == *folder)
            });
            if let Some((folder, page)) = news {
                let results = answer["results"].as_array_mut().unwrap();
                let lane = format!("docs:{folder}");
                let result = results.iter_mut().find(|result| result["laneId"] == lane);
                result.unwrap()["page"] = page;
            }
        }
        (200, answer)
    }

    /// Answers until the device asks for nothing more. No time passes.
    fn serve(&mut self) {
        let step = call_ok(&self.host, &mut self.state, "syncStep", &json!({}));
        self.serve_from(step);
    }

    fn serve_from(&mut self, mut step: Value) {
        for _ in 0..60 {
            let Some((id, _, url, body)) = signed::find_http_effect(&step) else {
                return;
            };
            let (status, answer) = self.answer(&url, &body);
            step = deliver_http_json(&self.host, &mut self.state, id, status, &answer);
            self.is_drawn_again |= !self.head_queries.is_empty() && has_slice(&step, "explorer");
        }
        panic!(
            "the device does not come to rest: {} listings, heads {:?}, pulls {:?}, {:?}",
            self.listings, self.head_queries, self.pulls, self.others
        );
    }

    /// The server tells the device that the notes have left [`HOME`].
    fn take_away(&mut self) {
        let gone = self
            .heads
            .iter()
            .map(|(id, _)| json!({ "containerId": HOME, "documentId": id, "updatedAt": SINCE }));
        let gone: Value = gone.collect();
        self.list(HOME, &json!([]), &gone);
    }

    /// The server lists the notes in [`NEXT`], at the heads that they have.
    fn list_in_next(&mut self) {
        let notes = self.heads.iter().map(|(id, head)| {
            json!({
                "id": id, "linkedContainerIds": [NEXT],
                "currentAccessEpoch": 1, "currentAccessStateHash": head.doc_manifest_hash,
                "effectiveAccessLevel": "admin", "updateCount": 0,
                "createdAt": SINCE, "updatedAt": SINCE,
            })
        });
        let notes: Value = notes.collect();
        self.list(NEXT, &notes, &json!([]));
    }

    /// The server tells the device that the notes have left [`HOME`], on the first of
    /// two pages. The second one does not come.
    fn take_away_on_a_first_page(&mut self, end: Cut) {
        let gone = self
            .heads
            .iter()
            .map(|(id, _)| json!({ "containerId": HOME, "documentId": id, "updatedAt": SINCE }));
        let page = json!({
            "items": [], "tombstones": gone.collect::<Value>(), "hasMore": true,
            "nextWatermark": { "id": "1", "updatedAt": SINCE },
        });
        self.news = Some((HOME, page.clone()));
        let sync = self.state.sync.as_mut().unwrap();
        sync.engine.request_document_lane_crawl(HOME.to_owned());
        let step = call_ok(&self.host, &mut self.state, "syncStep", &json!({}));
        let (id, _, url, body) = signed::find_http_effect(&step).unwrap();
        let (status, answer) = self.answer(&url, &body);
        let step = deliver_http_json(&self.host, &mut self.state, id, status, &answer);
        let (id, _, url, body) = signed::find_http_effect(&step).unwrap();
        assert!(url.ends_with("/containers/documents/query"), "{url}");
        let (status, answer) = match end {
            Cut::Interrupted => {
                let sync = self.state.sync.as_mut().unwrap();
                sync.cancel_inflight_http(&self.host, &mut Vec::new());
                return self.serve();
            }
            Cut::Unavailable => (503, json!({ "error": "unavailable" })),
            // The page does not go on from where the first one ended.
            Cut::Stalled => {
                self.news = Some((HOME, page));
                self.answer(&url, &body)
            }
        };
        let step = deliver_http_json(&self.host, &mut self.state, id, status, &answer);
        self.serve_from(step);
    }

    fn list(&mut self, folder: &'static str, items: &Value, tombstones: &Value) {
        let page = json!({
            "items": items, "tombstones": tombstones, "hasMore": false, "nextWatermark": null,
        });
        self.news = Some((folder, page));
        let sync = self.state.sync.as_mut().unwrap();
        sync.engine.request_document_lane_crawl(folder.to_owned());
        self.serve();
        assert_eq!(self.news, None, "the folder was listed");
        let after = call_ok(&self.host, &mut self.state, "syncStep", &json!({}));
        let refused = after["lastLaneErrors"].get(format!("struct:docs:{folder}"));
        assert_eq!(refused, None, "the page was taken in");
    }

    /// The folders that the first note is linked to, and those that show it.
    fn folders(&self) -> [Vec<String>; 2] {
        let (id, mut storage) = (&self.heads[0].0, HostStoragePort::new(&self.host));
        [
            list_document_container_links(&mut storage, id).unwrap(),
            list_shown_document_container_links(&mut storage, id).unwrap(),
        ]
    }
}

/// `docs/sync/request-budgets.md` states these numbers.
#[test]
fn notes_that_somebody_takes_away_cost_one_request_for_32_of_them() {
    for (count, queries) in [(1, vec![1]), (33, vec![32, 1])] {
        let mut device = Device::with_notes(count);
        device.take_away();
        assert_eq!(device.listings, 1, "{count}");
        assert_eq!(device.head_queries, queries, "{count}");
        assert_eq!(device.others, [] as [String; 0], "{count}");
        assert_eq!(device.folders(), [[NEXT], [NEXT]], "{count}");
        assert!(device.is_drawn_again, "{count}");
        device.serve();
        assert_eq!(device.head_queries, queries, "{count}: nothing more is due");
        // The listing of the other folder names the heads that the device has read.
        device.list_in_next();
        assert_eq!((device.listings, &device.head_queries), (2, &queries));
        assert_eq!(device.pulls, [] as [usize; 0], "{count}");
    }
}

/// The links of a note go together with a folder that the device loses.
#[test]
fn the_notes_of_a_folder_that_is_back_cost_one_request_for_32_of_them() {
    for (count, queries) in [(1, vec![1]), (33, vec![32, 1])] {
        let mut device = Device::with_notes(count);
        device.take_away();
        let mut storage = HostStoragePort::new(&device.host);
        for (id, _) in &device.heads {
            replace_document_container_links(&mut storage, id, &[], SINCE).unwrap();
        }
        device.state = start_authed_engine(&device.host, &device.user, true);
        device.serve();
        device.forget_requests();
        for _ in 0..2 {
            device.list_in_next();
            assert_eq!(device.head_queries, queries, "{count}");
            assert_eq!(device.pulls, [] as [usize; 0], "{count}");
            assert_eq!(device.others, [] as [String; 0], "{count}");
            assert_eq!(device.folders(), [[NEXT], [NEXT]], "{count}");
        }
    }
}

/// The next listing starts after the page that hid the note.
#[test]
fn a_note_is_asked_for_also_if_a_later_page_of_the_listing_does_not_come() {
    for end in [Cut::Unavailable, Cut::Stalled, Cut::Interrupted] {
        let mut device = Device::with_notes(1);
        device.take_away_on_a_first_page(end);
        assert_eq!(device.head_queries, [1], "{end:?}");
        assert_eq!(device.folders(), [[NEXT], [NEXT]], "{end:?}");
    }
}

#[test]
fn a_refused_head_hides_the_note_and_is_not_asked_for_again_at_once() {
    let mut device = Device::with_notes(1);
    device.status = 403;
    device.take_away();
    assert_eq!(device.head_queries, [1]);
    assert_eq!(device.folders(), [vec![HOME.to_owned()], Vec::new()]);
    device.serve();
    assert_eq!(device.head_queries, [1]);
    // The next read is planned, so the page wakes the engine for it.
    let lanes = format!(
        "{:?}",
        device.state.sync.as_ref().unwrap().engine.scheduler()
    );
    assert!(lanes.contains("HeldPlacements"), "{lanes}");
}

/// The user moves a hidden note, and the server refuses that. Nothing else would ask for
/// the head now, for the listing does not say it again.
#[test]
fn a_tombstone_is_asked_about_right_after_a_refused_move() {
    let mut device = Device::with_notes(1);
    device.status = 403;
    device.take_away();
    assert_eq!(device.head_queries, [1]);
    let to_root = crate::test_host::relink_links_req("note-00", &[ROOT_ID], &[]);
    let _ =
        crate::test_host::relink_document_proto(&device.host, &mut device.state, &to_root).unwrap();
    device.serve();
    // The move asks for it first, and then the tombstone does.
    assert_eq!(device.head_queries, [1, 1, 1]);
}

/// The first listing that hides a note can come while the device has no answer. The
/// folders of the new session can be listed before its credentials are there.
#[test]
fn a_new_session_asks_for_a_head_that_the_last_one_did_not_get() {
    for has_credentials in [true, false] {
        let mut device = Device::with_notes(1);
        device.status = 503;
        device.take_away();
        assert_eq!(device.head_queries, [1]);
        assert_eq!(device.folders(), [vec![HOME.to_owned()], Vec::new()]);

        device.status = 200;
        device.state = start_authed_engine(&device.host, &device.user, has_credentials);
        let _ = call_ok(
            &device.host,
            &mut device.state,
            "syncRequestCrawl",
            &json!({}),
        );
        device.serve();
        if !has_credentials {
            assert!(device.state.sync.as_ref().unwrap().engine.is_tree_ready());
            assert_eq!(device.head_queries, [1]);
            let credentials = device.user.credentials_json(live::RUNTIME_SEED);
            let install = "syncInstallCredentials";
            let _ = call_ok(&device.host, &mut device.state, install, &credentials);
            device.serve();
        }
        assert_eq!(device.head_queries, [1, 1], "{has_credentials}");
        assert_eq!(device.folders(), [[NEXT], [NEXT]], "{has_credentials}");
    }
}

/// The page saves a note together with the folder that it shows, which the note may
/// have left meanwhile.
#[test]
fn a_save_does_not_move_a_synced_note() {
    // Also if this device has not stored yet what the note looks like.
    for is_stored in [true, false] {
        let mut device = Device::with_notes(1);
        let id = device.heads[0].0.clone();
        let mut storage = HostStoragePort::new(&device.host);
        let summary = DocumentProjectionRecord {
            local_id: "note-00".to_owned(),
            document_id: Some(id.clone()),
            container_id: Some(NEXT.to_owned()),
            organization_id: Some(ORG_ID.to_owned()),
            document_kind: "note".to_owned(),
            icon: None,
            title: String::new(),
            updated_at: SINCE.to_owned(),
        };
        if is_stored {
            upsert_document_projection(&mut storage, &summary, "", None).unwrap();
        } else {
            delete_document_projection(&mut storage, "note-00").unwrap();
        }
        replace_document_container_links(&mut storage, &id, &[NEXT], SINCE).unwrap();
        let note = json!({
            "localId": "note-00", "documentId": id, "containerId": HOME, "text": "later",
            "organizationId": ORG_ID, "documentKind": "note", "runtimePeerSeed": live::RUNTIME_SEED,
        });
        let _ = call_ok(&device.host, &mut device.state, "saveDocument", &note);
        let mut storage = HostStoragePort::new(&device.host);
        let saved = get_document_projection(&mut storage, "note-00").unwrap();
        let folder = saved.unwrap().container_id;
        assert_eq!(folder.as_deref(), Some(NEXT), "{is_stored}");
        // Such a row names the document by the device's own ID, so no head corrects it.
        let of_its_own = list_document_container_links(&mut storage, "note-00").unwrap();
        assert_eq!(of_its_own, [] as [String; 0]);
    }
}

#[test]
fn opening_a_note_that_a_folder_hides_asks_for_its_head() {
    for (hidden, is_asked) in [(true, true), (false, false)] {
        let (host, mut state) = covered_document();
        let hold = ContainerDocumentTombstoneHold {
            document_id: "doc-cov".to_owned(),
            container_id: "c-cov".to_owned(),
            tombstoned_at: SINCE.to_owned(),
            attempts: 8,
            hidden,
            updated_at: SINCE.to_owned(),
        };
        save_tombstone_hold(&mut HostStoragePort::new(&host), &hold).unwrap();
        let note = json!({ "localId": "loc-cov", "documentId": "doc-cov", "ifNeeded": true });
        let _ = call_ok(&host, &mut state, "syncRequestDocumentSync", &note);
        let lanes = format!("{:?}", state.sync.as_ref().unwrap().engine.scheduler());
        let asks = lanes.contains("DocumentSync { local_id: \"loc-cov\"");
        assert_eq!(asks, is_asked, "{lanes}");
    }
}
