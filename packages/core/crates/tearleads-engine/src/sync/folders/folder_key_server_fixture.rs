//! A server for the folders of [`super::fixture`].
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpPort, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::attachments::upsert_pending_attachment;
use tearleads_sqlite::NativeSqliteConnection;

use crate::blobs::{BlobStorePort, MemoryBlobStore, PureRustBulkCrypto};
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, encode_document_query_response,
};
use crate::sync::tests::sync_container_repair_tests::build_updated_proj_from_req;
use crate::sync::tests::sync_container_stale_projection_helpers::NOW;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, RecordedRequest, SplitMixRng, ack_from_mutation_request, authed_mock_client,
    status_resp,
};
use crate::sync::tests::sync_device_chain_tests::DeviceChainFixture;
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, staged_pending_attachment};

use super::fixture::{DOCUMENT, NOTE, Removed, SECRET, SLOT, last_kek, served_in};
use crate::sync::SyncError;
use crate::sync::mutations::rebase_container_writer_projection;
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::runner::executor_attach::execute_attachment_sync;
use crate::sync::steps::repair::step_recipient_refresh_identity_tests::introduce;
use crate::sync::steps::repair::step_recipient_refresh_user_tests::answer;
use crate::sync::steps::step_machine_repair_tests::seed_typed_places_from_projection;
use crate::sync::transport::http::SyncHttpClient;

/// A server that keeps the folder keys it is sent, and answers queries with them.
pub(super) struct Server {
    folders: RefCell<Vec<Value>>,
    /// A document that is in `SUB`, or in `HOME` before a link.
    document: RefCell<Option<Value>>,
    /// A folder that this user may not open, and the code of the refusal.
    closed: Option<(&'static str, &'static str)>,
    /// The status and the body that refuse each new folder key.
    refused_rekey: Option<(u16, Value)>,
    /// What the document has become when a file is first bound to it, and the 409 code.
    next_document: RefCell<Option<(Value, &'static str)>>,
    /// The only people whom it says something of, and whether each has removed a device.
    people: Vec<(Rc<DeviceChainFixture>, Cell<bool>)>,
    pub(super) now_ms: Cell<u64>,
    /// How long it takes to say something of somebody.
    people_take_ms: u64,
    /// The status that it answers with when it is asked for anybody else.
    others_fail: Option<u16>,
    /// Whether it takes the next folder key and answers with an error.
    loses_an_answer: Cell<bool>,
    /// Whether it answers folder queries with an error once it has taken a folder key.
    leaves_after_a_rekey: bool,
    has_rekeyed: Cell<bool>,
    /// Folders and the document from before another device changed them. It shows each once.
    earlier: RefCell<Vec<Value>>,
}

impl Server {
    pub(super) fn of(folders: &[&Value], document: Option<&Value>) -> Self {
        Self {
            folders: RefCell::new(folders.iter().map(|&f| f.clone()).collect()),
            document: RefCell::new(document.cloned()),
            closed: None,
            refused_rekey: None,
            next_document: RefCell::new(None),
            people: Vec::new(),
            now_ms: Cell::new(2_000),
            people_take_ms: 0,
            others_fail: None,
            loses_an_answer: Cell::new(false),
            leaves_after_a_rekey: false,
            has_rekeyed: Cell::new(false),
            earlier: RefCell::new(Vec::new()),
        }
    }

    pub(super) fn changing_to(self, document: Value) -> Self {
        *self.next_document.borrow_mut() = Some((document, "attachment_document_changed"));
        self
    }

    pub(super) fn changing_access_to(self, document: Value) -> Self {
        *self.next_document.borrow_mut() = Some((document, "attachment_access_state_stale"));
        self
    }

    pub(super) fn introducing(mut self, person: &Rc<DeviceChainFixture>) -> Self {
        self.people.push((Rc::clone(person), Cell::new(false)));
        self
    }

    /// Introduces `person`, who has removed a device since. It takes no folder key any more
    /// that is wrapped for their older one.
    pub(super) fn introducing_with_a_newer_key(mut self, person: &Rc<DeviceChainFixture>) -> Self {
        self.people.push((Rc::clone(person), Cell::new(true)));
        self
    }

    /// Everybody whom it has introduced removes a device now.
    pub(super) fn devices_are_removed(&self) {
        self.people
            .iter()
            .for_each(|(_, has_newer)| has_newer.set(true));
    }

    pub(super) fn taking_ms_for_people(mut self, people_take_ms: u64) -> Self {
        self.people_take_ms = people_take_ms;
        self
    }

    pub(super) fn losing_the_first_answer(self) -> Self {
        self.loses_an_answer.set(true);
        self
    }

    pub(super) fn gone_after_a_rekey(mut self) -> Self {
        self.leaves_after_a_rekey = true;
        self
    }

    /// Answers the next read of each of these with this earlier state.
    pub(super) fn show_first(&self, earlier: &[&Value]) {
        *self.earlier.borrow_mut() = earlier.iter().map(|&it| it.clone()).collect();
    }

    fn take_earlier(&self, id_field: &str, id: &Value) -> Option<Value> {
        let mut earlier = self.earlier.borrow_mut();
        let at = earlier.iter().position(|it| it[id_field] == *id)?;
        Some(earlier.swap_remove(at))
    }

    /// Says of everybody else that there is no such user.
    pub(super) fn knowing_nobody(self) -> Self {
        self.failing_for_others(404)
    }

    pub(super) fn failing_for_others(mut self, status: u16) -> Self {
        self.others_fail = Some(status);
        self
    }

    pub(super) fn closing(self, folder: &'static str) -> Self {
        self.closing_with(folder, "forbidden")
    }

    pub(super) fn closing_with(mut self, folder: &'static str, code: &'static str) -> Self {
        self.closed = Some((folder, code));
        self
    }

    pub(super) fn refusing_rekeys(mut self, status: u16, body: Value) -> Self {
        self.refused_rekey = Some((status, body));
        self
    }

    /// Whether `person` has a newer key than the one that `body` names.
    fn is_overtaken(
        (person, has_newer): &(Rc<DeviceChainFixture>, Cell<bool>),
        body: &Value,
    ) -> bool {
        has_newer.get() && body.to_string().contains(&person.hash1)
    }

    /// The folder `id` as this server has it now.
    pub(super) fn folder(&self, id: &Value) -> Value {
        let folders = self.folders.borrow();
        folders
            .iter()
            .find(|f| f["containerId"] == *id)
            .unwrap()
            .clone()
    }

    /// The document as this server has it now.
    pub(super) fn document(&self) -> Value {
        self.document.borrow().clone().unwrap()
    }

    /// Gives the folder `id` the key or the grant in `body`.
    fn change(&self, id: &Value, body: &Value) -> HttpResponse {
        let before = self.folder(id);
        let path = before["path"].as_array().unwrap();
        let above = path
            .len()
            .checked_sub(2)
            .map(|i| &path[i]["state"]["containerId"]);
        let leaf = path.last().unwrap();
        if !body
            .to_string()
            .contains(leaf["manifestHash"].as_str().unwrap())
        {
            let stale = json!({ "code": "stale", "error": "of an earlier state" });
            return status_resp(409, &stale);
        }
        let (state, kek) = (&leaf["state"], last_kek(&before));
        let is_other_wrap = |old: &Value, new: &Value| {
            let is_same_key = ["containerKeyEpochId", "recipientId", "recipientKeyEpochId"]
                .iter()
                .all(|&field| old[field] == new[field]);
            is_same_key && old != new
        };
        let mut wraps = kek["wraps"].as_array().unwrap().iter();
        let sent = body["wraps"].as_array().unwrap();
        if wraps.any(|old| sent.iter().any(|new| is_other_wrap(old, new))) {
            return status_resp(500, &json!({ "error": "Container key wrap conflict" }));
        }
        let above = above.and_then(Value::as_str);
        let keyring = Some(&kek["keyring"]).filter(|it| !it.is_null());
        let ack = ack_from_mutation_request(body, Some(state), keyring, above, None);
        let next = build_updated_proj_from_req(&before, body, &ack);
        for folder in self.folders.borrow_mut().iter_mut() {
            if folder["containerId"] == *id {
                *folder = next.clone();
            } else if let Some(below) = rebase_container_writer_projection(folder, &next) {
                *folder = below;
            }
        }
        let mut document = self.document.borrow_mut();
        if let Some(inside) = document.as_mut() {
            let home = &inside["authorizingContainerPaths"][0];
            let mut above = home["path"].as_array().unwrap().iter();
            if above.any(|folder| folder["state"]["containerId"] == *id) {
                *inside = served_in(inside, &self.folder(&home["containerId"]));
            }
        }
        json_resp(200, &ack)
    }

    /// That `id` is deleted, as the API says it of each folder in a query.
    fn gone(id: &Value) -> HttpResponse {
        let code = "container_not_found";
        let failure = json!({ "status": 404, "code": code, "error": "Container not found" });
        json_resp(
            200,
            &json!({
                "bundles": {}, "omittedBundles": [], "policyEvidenceByOrganization": {},
                "results": [{ "containerId": id, "failure": failure }],
            }),
        )
    }

    /// Gives the folder `id` a new key, unless this server refuses all of them.
    fn rekey(&self, id: &Value, body: &Value) -> HttpResponse {
        if let Some((status, refusal)) = &self.refused_rekey {
            return status_resp(*status, refusal);
        }
        if self.people.iter().any(|it| Self::is_overtaken(it, body)) {
            return status_resp(409, &json!({ "code": "stale", "error": "an older key" }));
        }
        self.has_rekeyed.set(true);
        let taken = self.change(id, body);
        if self.loses_an_answer.take() {
            return status_resp(503, &json!({ "error": "lost" }));
        }
        taken
    }

    /// Takes everything else it is sent with an error, and keeps it.
    pub(super) fn answer(&self, req: &HttpRequest) -> HttpResponse {
        if req.url.contains("/auth/") {
            self.now_ms.set(self.now_ms.get() + self.people_take_ms);
        }
        let mut people = self.people.iter();
        if let Some((person, has_newer)) = people.find(|it| req.url.contains(it.0.user_id))
            && let Some(answer) =
                answer(person, has_newer.get(), req).or_else(|| introduce(person, req))
        {
            return answer;
        }
        if let Some(status) = self.others_fail
            && req.url.contains("/auth/")
        {
            return status_resp(status, &json!({ "error": "User not found" }));
        }
        let body: Value = serde_json::from_slice(&req.body).unwrap_or_default();
        if req.url.ends_with("/containers/writer-projections/query") {
            if self.leaves_after_a_rekey && self.has_rekeyed.get() {
                return status_resp(503, &json!({ "error": "gone" }));
            }
            let asked = body["containerIds"].as_array().unwrap();
            if let Some((folder, code)) = self.closed
                && asked.iter().any(|id| id == folder)
            {
                return status_resp(403, &json!({ "code": code, "error": "no access" }));
            }
            let is_here = |id: &&Value| {
                let folders = self.folders.borrow();
                folders.iter().any(|f| f["containerId"] == **id)
            };
            if let Some(gone) = asked.iter().find(|id| !is_here(id)) {
                return Self::gone(gone);
            }
            let earlier = |id| self.take_earlier("containerId", id);
            let found = asked
                .iter()
                .map(|id| earlier(id).unwrap_or_else(|| self.folder(id)));
            let found: Vec<Value> = found.collect();
            return encode_container_query_response(&found.iter().collect::<Vec<_>>());
        }
        if req.url.ends_with("/documents/writer-projections/query") {
            let earlier = self.take_earlier("documentId", &json!(DOCUMENT));
            let now = || self.document();
            return encode_document_query_response(&earlier.unwrap_or_else(now));
        }
        if let Some(url) = req.url.strip_suffix("/rekey") {
            return self.rekey(&json!(url.rsplit('/').next()), &body);
        }
        if let Some(url) = req.url.strip_suffix("/share") {
            return self.change(&json!(url.rsplit('/').next()), &body);
        }
        if req.url.ends_with("/link") || req.url.ends_with("/unlink") {
            return json_resp(200, &json!({}));
        }
        if req.url.ends_with("/purge") {
            let proof = json!({
                "documentId": DOCUMENT, "documentManifest": self.document()["documentManifest"],
                "purgeEvent": { "event": body["event"], "body": body["body"] },
            });
            return json_resp(200, &proof);
        }
        if req.url.ends_with("/delete") {
            return json_resp(200, &json!({ "deletedAt": NOW }));
        }
        if req.url.ends_with("/attachments") {
            return json_resp(200, &json!({ "attachments": [] }));
        }
        if req.url.ends_with("/attachment-bindings") {
            if let Some((next, code)) = self.next_document.borrow_mut().take() {
                *self.document.borrow_mut() = Some(next);
                return status_resp(409, &json!({ "code": code, "error": "changed" }));
            }
            return json_resp(200, &json!({ "bindingId": "bind-1" }));
        }
        if req.url.ends_with("/blobs/stages/multipart") {
            return json_resp(
                200,
                &json!({
                    "stageId": "stage-1", "uploadId": "upload-1", "completed": true,
                    "organizationId": body["organizationId"], "byteLength": body["byteLength"],
                    "sha256": body["sha256"], "expiresAt": "2026-04-02T00:00:00.000Z",
                }),
            );
        }
        if !req.url.ends_with("/sync") {
            return status_resp(500, &json!({ "error": "kept what it was sent" }));
        }
        let updates = body["outgoingUpdates"].as_array().into_iter().flatten();
        let ids: Vec<Value> = updates.map(|update| update["id"].clone()).collect();
        json_resp(
            200,
            &json!({
                "documentId": DOCUMENT, "acceptedOutgoingUpdateIds": ids,
                "commitLsn": "0/16B3748", "commitLsnMode": "tracked", "contentKeyBundles": [],
                "pullPage": { "hasMore": false, "nextCursor": null,
                    "throughUpdateCount": 0, "throughUpdateId": null },
                "updates": [],
            }),
        )
    }
}

/// Brings the answers of a server, and its time.
struct Line<'s, H> {
    http: H,
    now_ms: &'s Cell<u64>,
}

impl<H: HttpPort> HttpPort for Line<'_, H> {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        self.http.send(request)
    }

    fn answered_at_ms(&self) -> Option<u64> {
        Some(self.now_ms.get())
    }
}

/// What was sent, and how it ended.
pub(super) struct Sent {
    pub(super) requests: Vec<RecordedRequest>,
    pub(super) result: Result<(), SyncError>,
}

impl Sent {
    /// The routes that were asked, in order.
    pub(super) fn steps(&self) -> Vec<&str> {
        let route = |url: &'_ str| url.find(".test/").map_or(0, |at| at + 5);
        let urls = self.requests.iter().map(|req| req.url.as_str());
        urls.map(|url| &url[route(url)..]).collect()
    }

    /// The bodies sent to routes that end with `route`.
    pub(super) fn bodies(&self, route: &str) -> Vec<&Value> {
        let sent = self.requests.iter().filter(|req| req.url.ends_with(route));
        sent.filter_map(|req| req.body.as_ref()).collect()
    }

    /// Nothing was written, because the server's answer contradicts a signature.
    pub(super) fn assert_refused_as_forged(&self, label: &str) {
        let queries = ["/writer-projections/query", "/attachments"];
        let writes: Vec<_> = self
            .requests
            .iter()
            .filter(|req| !queries.iter().any(|route| req.url.ends_with(route)))
            .map(|req| req.url.as_str())
            .collect();
        assert!(writes.is_empty(), "{label}: {writes:?}");
        match &self.result {
            Err(SyncError::Crypto(why)) => {
                assert!(
                    why.contains("disagrees with its signed parent"),
                    "{label}: {why}"
                );
            }
            other => panic!("{label}: {other:?}"),
        }
    }
}

impl Removed {
    /// A file that the note has, and no server yet.
    pub(super) fn attach_file(&mut self) -> MemoryBlobStore {
        let (mut blobs, file) = (MemoryBlobStore::new(), SECRET.as_bytes());
        blobs.write_blob("blob-file", file).unwrap();
        let mut pending = staged_pending_attachment(NOTE, SLOT, "blob-file", file, "", "");
        pending.upload = None;
        upsert_pending_attachment(&mut self.world.db, &pending).unwrap();
        blobs
    }

    /// Runs `op` with the lane of `user` against `server`.
    pub(super) fn run(
        &mut self,
        mut exec: DefaultSyncLaneExecutor,
        server: &Server,
        op: impl FnOnce(&mut Lane<'_, '_>) -> Result<(), SyncError>,
    ) -> Sent {
        if let Some(doc) = server.document.borrow().as_ref() {
            seed_typed_places_from_projection(&mut self.world.db, "documents", NOTE, doc);
        }
        for folder in server.folders.borrow().iter() {
            seed_typed_places_from_projection(&mut self.world.db, "documents", NOTE, folder);
        }
        let mut line = Line {
            http: DynamicMockHttp::new(|req: &HttpRequest| server.answer(req)),
            now_ms: &server.now_ms,
        };
        let clock = FixedClock(2_000);
        let result = op(&mut Lane {
            exec: &mut exec,
            db: &mut self.world.db,
            client: &mut authed_mock_client(&mut line as &mut dyn HttpPort, &clock),
            rng: &mut SplitMixRng(0xC0DE),
            held: &mut HeldProjectionCitations::default(),
        });
        Sent {
            requests: line.http.requests,
            result,
        }
    }
}

/// Uploads the file of [`Removed::attach_file`], which `blobs` has.
pub(super) fn sync_the_file(
    l: &mut Lane<'_, '_>,
    blobs: &mut MemoryBlobStore,
) -> Result<(), SyncError> {
    let aes = &PureRustBulkCrypto;
    let mut ports = crate::sync::transport::coordinator_types::SyncLanePorts::new(
        l.db, l.client, aes, l.rng, l.held,
    );
    execute_attachment_sync(
        l.exec,
        &mut ports,
        blobs,
        crate::sync::transport::coordinator_types::AttachmentSyncTarget::new(NOTE, DOCUMENT, NOW),
    )
    .map(drop)
}

/// What an operation of the lane is run with.
pub(super) struct Lane<'a, 'c> {
    pub(super) exec: &'a mut DefaultSyncLaneExecutor,
    pub(super) db: &'a mut NativeSqliteConnection,
    pub(super) client: &'a mut SyncHttpClient<'c, dyn HttpPort + 'c, FixedClock>,
    pub(super) rng: &'a mut SplitMixRng,
    pub(super) held: &'a mut HeldProjectionCitations,
}
