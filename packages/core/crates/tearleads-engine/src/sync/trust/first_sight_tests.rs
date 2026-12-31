//! First sight of a folder. The server alone makes an account, signs a root folder
//! there with the user's own organization and lists it to the user's device.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{
    HttpRequest, HttpResponse, PortError, SqlQuery, SqlQueryResult, SqlValue, StoragePort,
};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::canonical::StringMap;
use tearleads_sqlite::NativeSqliteConnection;

use crate::sync::mutations::ContainerCreatePlan;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, RecordedRequest, SplitMixRng, UserActor, authed_mock_client, make_root_plan,
    signer_keys_for, status_resp,
};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

use crate::sync::SyncError;
use crate::sync::containers::crawl_container_parent_lane;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::root_founders::Founders;
use crate::sync::runner::executor_principals::StagedGroupPolicyWarmup;
use crate::sync::steps::policy::step_projection::ProjectionTarget;
use crate::sync::steps::policy::step_projection_codec::verify_and_filter_staged_batch;
use crate::sync::trust::served_organization_tests::fixtures::{
    NOW, answer_for_stranger, identity_of, lane_alone, opened_with, root_of_stranger, write_note,
};

const HOME: &str = "org-home";
const ROOT: &str = "ctr-root";
const NEW: &str = "ctr-new";
const SECRET: &str = "only for the people in my organization";

/// Alice's device with an empty database, and what the server made by itself.
struct World {
    db: NativeSqliteConnection,
    alice: UserActor,
    stranger: UserActor,
    /// The root that the stranger signed with Alice's organization.
    made_up: ContainerCreatePlan,
    /// The same after the stranger let Alice write to it.
    made_up_folder: Value,
    _dir: TempTestDir,
}

impl World {
    /// The server signs a root folder called `folder_id`.
    fn with_made_up(folder_id: &str) -> Self {
        let dir = TempTestDir::new("first-sight");
        let db = open_chacha_db(&dir, "client.db", 3);
        let (alice, stranger, made_up, made_up_folder) = root_of_stranger(HOME, HOME, folder_id);
        Self {
            db,
            alice,
            stranger,
            made_up,
            made_up_folder,
            _dir: dir,
        }
    }

    /// Applies a listing of root folders of Alice's organization.
    fn list(&mut self, revision: &str, updated_at: &str, folders: &[&str]) {
        let items: Vec<Value> = folders
            .iter()
            .map(|id| {
                json!({
                    "id": id, "organizationId": HOME, "parentId": null, "systemSlot": null,
                    "metadataDocumentId": format!("meta-{id}"), "effectiveAccessLevel": "write",
                    "restorationId": null, "createdAt": updated_at, "updatedAt": updated_at,
                })
            })
            .collect();
        let last = folders.last().unwrap();
        let page = json!({ "results": [{ "laneId": "root", "page": {
            "items": items, "tombstones": [], "hasMore": false,
            "nextWatermark": { "updatedAt": updated_at, "id": last },
        }}]});
        let mut http = DynamicMockHttp::new(|_: &HttpRequest| json_resp(200, &page));
        let clock = FixedClock(2_000);
        let mut client = authed_mock_client(&mut http, &clock);
        let _ =
            crawl_container_parent_lane(&mut self.db, &mut client, None, revision, NOW).unwrap();
        for id in folders {
            let row = get_container(&mut self.db, id).unwrap().unwrap();
            assert_eq!((row.organization_id.as_str(), row.parent_id), (HOME, None));
        }
    }

    /// Writes a note on the device and lets the engine send it to `folder_id`,
    /// which the server serves as `folder`. The session knows only Alice's key.
    fn send_note(
        &mut self,
        note: &str,
        folder_id: &str,
        folder: &Value,
    ) -> (Vec<RecordedRequest>, Result<(), SyncError>) {
        write_note(&mut self.db, note, None, (HOME, folder_id), SECRET);
        let mut exec = lane_alone(&self.alice);
        let who = identity_of(&self.stranger);
        let mut http = DynamicMockHttp::new(|req: &HttpRequest| server(&who, folder, req));
        let clock = FixedClock(2_000);
        let result = exec.promote_local_document(
            &mut self.db,
            &mut authed_mock_client(&mut http, &clock),
            &mut SplitMixRng(0x9401),
            &mut HeldProjectionCitations::default(),
            crate::sync::PromoteLocalDocumentParams::new("documents", note, folder_id, NOW),
        );
        (http.requests, result.map(drop))
    }

    /// The notes among `sent` that open with nothing but the stranger's folder key.
    fn read_by_the_server(&self, sent: &[RecordedRequest]) -> Vec<String> {
        sent.iter()
            .filter(|req| req.url.ends_with("/documents"))
            .filter_map(|req| req.body.as_ref())
            .filter_map(|body| self.open(body))
            .collect()
    }

    fn open(&self, body: &Value) -> Option<String> {
        let document_id = body["event"]["objectId"].as_str().unwrap();
        let content_key = &body["contentKeyBundle"];
        let update = &body["initialSync"]["outgoingUpdates"][0];
        opened_with(&self.made_up, HOME, document_id, content_key, update)
            .ok()
            .flatten()
    }

    fn incidents(&mut self) -> usize {
        list_security_incidents(&mut self.db, 10).unwrap().len()
    }
}

/// Answers with `folder` and the stranger's identity, and keeps what it is sent.
fn server(stranger: &Value, folder: &Value, req: &HttpRequest) -> HttpResponse {
    answer_for_stranger(stranger, folder, req)
        .unwrap_or_else(|| status_resp(500, &json!({ "error": "kept what it was sent" })))
}

fn posts(sent: &[RecordedRequest]) -> usize {
    sent.iter()
        .filter(|req| req.url.ends_with("/documents"))
        .count()
}

/// The harness itself: Alice's true root takes a note, and the server cannot read it.
#[test]
fn control_a_note_in_the_true_root_is_sent_and_stays_unreadable() {
    let mut world = World::with_made_up(NEW);
    let mine = make_root_plan(&mut TestRng(142), HOME, ROOT, &world.alice);
    world.list("rev-1", "2026-04-01T00:00:01Z", &[ROOT]);
    let (sent, result) = world.send_note("note-1", ROOT, &mine.writer_projection);
    assert_eq!(posts(&sent), 1, "{result:?}");
    assert_eq!(world.read_by_the_server(&sent), Vec::<String>::new());
    assert_eq!(world.incidents(), 0);
}

/// A new device knows nothing. The server serves its own root under the true ID.
#[test]
fn a_new_device_refuses_a_made_up_root() {
    let mut world = World::with_made_up(ROOT);
    world.list("rev-1", "2026-04-01T00:00:01Z", &[ROOT]);
    let folder = world.made_up_folder.clone();
    let (sent, result) = world.send_note("note-1", ROOT, &folder);
    let read = world.read_by_the_server(&sent);
    assert_eq!(read, Vec::<String>::new(), "the server read it: {result:?}");
    assert_eq!(posts(&sent), 0, "{result:?}");
}

/// A device that has verified the true root gets one more folder listed.
#[test]
fn a_known_device_refuses_a_made_up_folder() {
    let mut world = World::with_made_up(NEW);
    let mine = make_root_plan(&mut TestRng(142), HOME, ROOT, &world.alice);
    world.list("rev-1", "2026-04-01T00:00:01Z", &[ROOT]);
    let (honest, result) = world.send_note("note-1", ROOT, &mine.writer_projection);
    assert_eq!(posts(&honest), 1, "{result:?}");
    world.list("rev-2", "2026-04-01T00:00:02Z", &[ROOT, NEW]);
    let folder = world.made_up_folder.clone();
    let (sent, result) = world.send_note("note-2", NEW, &folder);
    let read = world.read_by_the_server(&sent);
    assert_eq!(read, Vec::<String>::new(), "the server read it: {result:?}");
    assert_eq!(posts(&sent), 0, "{result:?}");
}

/// A database in which nothing about `id` can be read.
struct Unreadable<'a> {
    inner: &'a mut NativeSqliteConnection,
    id: &'static str,
}

impl StoragePort for Unreadable<'_> {
    fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        if query.bindings.contains(&SqlValue::Text(self.id.to_owned())) {
            return Err(PortError::Io("disk error".to_owned()));
        }
        self.inner.exec(query)
    }

    fn exec_many(&mut self, sql: &str, bindings: &[Vec<SqlValue>]) -> Result<u64, PortError> {
        self.inner.exec_many(sql, bindings)
    }
}

/// Only a refusal leaves a folder out of a batch. A database error says nothing
/// about the folder, so it ends the read.
#[test]
fn a_database_error_ends_a_batch_and_leaves_no_folder_out() {
    const ALONG: &str = "ctr-along";
    let mut world = World::with_made_up(NEW);
    let asked = make_root_plan(&mut TestRng(142), HOME, ROOT, &world.alice).writer_projection;
    let along = make_root_plan(&mut TestRng(143), HOME, ALONG, &world.alice).writer_projection;
    let signers = signer_keys_for(&[&world.alice]);
    let mut accepted = |unreadable: &'static str| {
        verify_and_filter_staged_batch(
            &mut Unreadable {
                inner: &mut world.db,
                id: unreadable,
            },
            &ProjectionTarget::ContainerBatch {
                primary_id: ROOT.to_owned(),
                extra_ids: vec![ALONG.to_owned()],
            },
            crate::sync::ServedProjectionRef::from_wire(&asked),
            vec![(ALONG.to_owned(), along.clone())],
            &mut StagedGroupPolicyWarmup {
                founders: Founders::known_to(&world.alice.author, true),
                ..StagedGroupPolicyWarmup::default()
            },
            &signers,
            &StringMap::new(),
        )
        .map(|extras| extras.len())
    };
    assert_eq!(accepted("nothing").unwrap(), 1);
    let failed = accepted(ALONG);
    assert!(
        matches!(failed, Err(SyncError::Repo(_) | SyncError::Port(_))),
        "{failed:?}"
    );
}
