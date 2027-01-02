//! Bob's device, which has removed folders that Alice shared, and a server that
//! answers about each of them on its own.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::containers::{get_container, quarantine_containers_discovery};
use tearleads_client::repos::documents::{get_document, upsert_document};
use tearleads_client::repos::history::{DocumentHistoryCheckpoint, save_history_checkpoint_cas};
use tearleads_client::repos::watermarks::ContainerSyncLane;
use tearleads_core::canonical::StringSet;
use tearleads_sqlite::NativeSqliteConnection;

use crate::blobs::PureRustBulkCrypto;
use crate::crdt::{
    create_document_with_peer_id, encode_base64, encode_version_vector, export_all_updates,
};
use crate::editing::CONTAINER_METADATA_APP_KIND;
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, share_container_at,
};
use crate::sync::tests::sync_container_stale_projection_helpers::{NOW, World, folder_in};
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, RecordedRequest, SplitMixRng, UserActor, authed_mock_client,
};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, seed_container, seed_document_stub, seed_founder};

use super::containers_batch_entry::LatePages;
use super::step_container_restore::{
    ContainerRestorationOutcome, ContainerRestorationStep, RestorationResult,
};
use crate::sync::crawl::containers_apply::{
    PageApplication, ParentLanePageApplyOptions, apply_parent_lane_page,
};
use crate::sync::crawl::containers_types::{ContainerSummaryWire, ParentLaneCrawlOutcome};
use crate::sync::document_sync_wire::WriterKeyIdentity;
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::step_http::run_step_machine_blocking;
use crate::sync::steps::repair::step_repair_stale_tests::lane_of;
use crate::sync::transport::lane_ports::SyncLanePorts;

pub(super) const FOLDER_QUERY: &str = "/containers/writer-projections/query";

/// What the server says about a folder, or the status of its refusal.
pub(super) type Answer = Result<Value, u16>;

/// Answers the folder query for each folder of `answers`, in the order of the
/// query. It leaves out a folder that `answers` does not name.
pub(super) fn folder_answer(
    answers: &BTreeMap<String, Answer>,
    request: &HttpRequest,
) -> HttpResponse {
    let body: Value = serde_json::from_slice(&request.body).unwrap();
    let ids: Vec<String> = serde_json::from_value(body["containerIds"].clone()).unwrap();
    let found: Vec<&Value> = ids
        .iter()
        .filter_map(|id| answers.get(id)?.as_ref().ok())
        .collect();
    let mut response: Value =
        serde_json::from_slice(&encode_container_query_response(&found).body).unwrap();
    let mut served = response["results"].as_array().unwrap().clone().into_iter();
    let results: Vec<Value> = ids
        .iter()
        .filter_map(|id| match answers.get(id)? {
            Ok(_) => served.next(),
            Err(status) => Some(json!({
                "containerId": id,
                "failure": { "status": status, "code": "refused", "error": "refused" },
            })),
        })
        .collect();
    response["results"] = Value::Array(results);
    json_resp(200, &response)
}

/// What one run of the lane asked for and did.
pub(super) struct Run {
    pub(super) requests: Vec<RecordedRequest>,
    pub(super) outcome: ContainerRestorationOutcome,
}

impl Run {
    pub(super) fn shown(&self) -> bool {
        self.outcome.result == RestorationResult::Shown
    }

    pub(super) fn turned_down(&self) -> bool {
        self.outcome.result == RestorationResult::TurnedDown
    }

    /// The folders that each folder query named.
    pub(super) fn folders_asked(&self) -> Vec<Vec<String>> {
        self.requests
            .iter()
            .filter(|request| request.url.ends_with(FOLDER_QUERY))
            .map(|request| {
                let ids = &request.body.as_ref().unwrap()["containerIds"];
                serde_json::from_value(ids.clone()).unwrap()
            })
            .collect()
    }
}

/// A device that keeps what listings and signed states tell it about folders.
pub(super) struct Device {
    pub(super) db: NativeSqliteConnection,
    pub(super) lane: DefaultSyncLaneExecutor,
    pub(super) organization_id: String,
    /// What it has verified, which it keeps from run to run as a host does.
    pub(super) held: HeldProjectionCitations,
}

impl Device {
    /// The device of `user`, which knows `signer`'s key.
    pub(super) fn new(db: NativeSqliteConnection, user: &UserActor, signer: &UserActor) -> Self {
        let mut lane = lane_of(user);
        let author = &signer.author;
        lane.register_trusted_signer_key(
            WriterKeyIdentity::new(
                &author.signer_user_id,
                &author.signer_device_id,
                &author.signer_key_fingerprint(),
            ),
            author.signer_public_key.clone(),
        )
        .unwrap();
        Self {
            db,
            lane,
            organization_id: author.organization_id.clone(),
            held: HeldProjectionCitations::default(),
        }
    }

    /// Records that a listing left out each of `ids`, which were shown before.
    pub(super) fn remove(&mut self, ids: &[&str]) {
        for id in ids {
            if !self.shows(id) {
                seed_container(&mut self.db, id, &self.organization_id, None, true);
            }
            let removed = quarantine_containers_discovery(&mut self.db, &[(*id, NOW)]).unwrap();
            assert_eq!(removed, [*id]);
        }
    }

    /// Stores the folder's decrypted name document, as a sync of it leaves it.
    pub(super) fn store_name(&mut self, id: &str, name: &str, icon: &str) {
        let document = create_document_with_peer_id(710).unwrap();
        let fields = document.get_map("container");
        fields.insert("name", name).unwrap();
        fields.insert("icon", icon).unwrap();
        document.commit();
        let snapshot = encode_base64(&export_all_updates(&document).unwrap());
        self.store_name_document(id, snapshot, encode_version_vector(&document));
    }

    pub(super) fn store_name_document(&mut self, id: &str, snapshot: String, version: String) {
        let (db, kind) = (&mut self.db, CONTAINER_METADATA_APP_KIND);
        seed_document_stub(db, kind, id, &format!("meta-{id}"));
        let mut row = get_document(db, kind, id).unwrap().unwrap();
        row.snapshot_end_version.clone_from(&version);
        assert!(upsert_document(db, &row).unwrap());
        let checkpoint = DocumentHistoryCheckpoint {
            app_kind: kind.to_owned(),
            local_id: id.to_owned(),
            snapshot,
            end_version_vector: version,
            revision: "stored".to_owned(),
            updated_at: NOW.to_owned(),
        };
        assert!(save_history_checkpoint_cas(db, &checkpoint, None).unwrap());
    }

    pub(super) fn shows(&mut self, id: &str) -> bool {
        get_container(&mut self.db, id).unwrap().is_some()
    }

    /// The row with which the server lists a folder in `parent_id`. It claims
    /// more access than anybody in these tests has.
    pub(super) fn row(&self, id: &str, parent_id: &str) -> ContainerSummaryWire {
        ContainerSummaryWire {
            id: id.to_owned(),
            organization_id: self.organization_id.clone(),
            parent_id: Some(parent_id.to_owned()),
            effective_access_level: "admin".to_owned(),
            metadata_document_id: format!("meta-{id}"),
            system_slot: None,
            has_child_containers: false,
            metadata_update_count: 0,
            created_at: NOW.to_owned(),
            updated_at: NOW.to_owned(),
        }
    }

    /// Takes in a page of the root lane.
    pub(super) fn list(&mut self, rows: &[ContainerSummaryWire]) -> ParentLaneCrawlOutcome {
        self.list_in(None, rows)
    }

    /// Takes in a page of the folders in `parent_id`, or of the root lane.
    pub(super) fn list_in(
        &mut self,
        parent_id: Option<&str>,
        rows: &[ContainerSummaryWire],
    ) -> ParentLaneCrawlOutcome {
        let mut outcome = ParentLaneCrawlOutcome::default();
        let applied = apply_parent_lane_page(
            &mut self.db,
            &ParentLanePageApplyOptions {
                lane_key: &ContainerSyncLane::Parent(parent_id.map(str::to_owned)),
                expected_parent_id: parent_id,
                next_watermark: None,
                revalidation_revision: "listed",
                now_iso: NOW,
                skip_watermark_write: false,
                paused_org_ids: &StringSet::new(),
                extra_preserved_root_ids: &StringSet::new(),
                removals_at_request: None,
                late_pages: LatePages::AskAgain(0),
            },
            rows,
            &[],
            &mut outcome,
            &mut Vec::new(),
        )
        .unwrap();
        assert_eq!(applied, PageApplication::Applied);
        outcome
    }

    /// How often each waiting folder was read in vain.
    pub(super) fn tries(&mut self) -> Vec<(String, i64)> {
        let found = self
            .db
            .exec(&SqlQuery {
                sql: r#"SELECT container_id, tries FROM "container_restorations"
                        ORDER BY container_id"#
                    .to_owned(),
                bindings: Vec::new(),
            })
            .unwrap();
        found
            .rows
            .iter()
            .map(
                |row| match (row.columns.get("container_id"), row.columns.get("tries")) {
                    (Some(SqlValue::Text(id)), Some(SqlValue::Integer(tries))) => {
                        (id.clone(), *tries)
                    }
                    other => panic!("{other:?}"),
                },
            )
            .collect()
    }

    pub(super) fn run(&mut self, answer: impl FnMut(&HttpRequest) -> HttpResponse) -> Run {
        self.run_while(StringSet::new(), answer, |_| ())
    }

    /// Runs the lane once, with `meanwhile` before each of its steps.
    pub(super) fn run_while(
        &mut self,
        paused_org_ids: StringSet,
        answer: impl FnMut(&HttpRequest) -> HttpResponse,
        mut meanwhile: impl FnMut(&mut NativeSqliteConnection),
    ) -> Run {
        self.run_beside(paused_org_ids, answer, |db, _| meanwhile(db))
    }

    /// The same beside an operation that shares the executor with the lane.
    pub(super) fn run_beside(
        &mut self,
        paused_org_ids: StringSet,
        answer: impl FnMut(&HttpRequest) -> HttpResponse,
        mut beside: impl FnMut(&mut NativeSqliteConnection, &mut DefaultSyncLaneExecutor),
    ) -> Run {
        let mut http = DynamicMockHttp::new(answer);
        let mut step = ContainerRestorationStep::new(paused_org_ids, "shown".to_owned());
        let outcome = run_step_machine_blocking(
            &mut self.lane,
            &mut SyncLanePorts::new(
                &mut self.db,
                &mut authed_mock_client(&mut http, &FixedClock(2_000)),
                &PureRustBulkCrypto,
                &mut SplitMixRng(0xB0B),
                &mut self.held,
            ),
            NOW,
            |deps, incoming| {
                beside(deps.storage, deps.exec);
                step.step(deps, incoming)
            },
        )
        .unwrap();
        Run {
            requests: http.requests,
            outcome,
        }
    }
}

/// Alice's folders in one of hers that Bob cannot see.
pub(super) struct Shared {
    pub(super) world: World,
    pub(super) device: Device,
}

/// The folder that [`Shared`]'s folders lie in.
pub(super) const PARENT: &str = "ctr-other";

impl Shared {
    pub(super) fn new() -> Self {
        Self::with(World::new())
    }

    /// With what Bob's device has recorded in the database of `world`.
    pub(super) fn with(mut world: World) -> Self {
        let empty = NativeSqliteConnection::open_memory().unwrap();
        let mut db = std::mem::replace(&mut world.db, empty);
        seed_founder(
            &mut db,
            &world.alice.author.organization_id,
            &world.alice.author.signer_user_id,
        );
        Self {
            device: Device::new(db, &world.bob, &world.alice),
            world,
        }
    }

    /// A folder that only Alice can reach.
    pub(super) fn private(&self, id: &str) -> Value {
        let parent = &self.world.other.writer_projection;
        folder_in(&mut SplitMixRng(11), parent, id, &self.world.alice)
    }

    /// `folder` once Alice has shared it with Bob.
    pub(super) fn share(&self, folder: &Value, level: &str) -> Value {
        share_container_at(
            &mut SplitMixRng(12),
            folder,
            &self.world.alice,
            &self.world.bob,
            level,
            NOW,
        )
        .0
    }

    /// Removes each of `ids` and lists it again, as the server does when access
    /// comes back.
    pub(super) fn remove_and_list(&mut self, ids: &[&str]) {
        self.device.remove(ids);
        let rows: Vec<_> = ids.iter().map(|id| self.device.row(id, PARENT)).collect();
        let listed = self.device.list(&rows);
        assert!(listed.owes_restoration);
        assert_eq!(listed.fenced_container_ids, ids);
        assert!(!ids.iter().any(|id| self.device.shows(id)));
    }
}
