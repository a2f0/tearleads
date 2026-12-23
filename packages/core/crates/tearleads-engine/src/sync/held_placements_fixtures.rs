//! Alice's device with her notes, her other device, which moves them, and a server
//! that lists what it likes.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_client::repos::containers::{get_container, upsert_container};
use tearleads_client::repos::document_discovery::find_document_listing_revalidation;
use tearleads_client::repos::documents::{
    DocumentRecord, get_document, get_document_projection, list_document_container_links,
    upsert_document,
};
use tearleads_client::repos::tombstone_holds::{
    list_shown_document_container_links, list_tombstone_holds_of_document,
};
use tearleads_client::repos::watermarks::{ContainerSyncLane, get_container_sync_watermark};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::StringSet;
use tearleads_sqlite::NativeSqliteConnection;

use super::evidence::PlacementEvidence;
use super::places::evidence_of;
use super::step_held_placements::{HeldPlacementOutcome, HeldPlacementStep};
use super::{note_known_holds, settle_document_by_verified_head};
use crate::blobs::PureRustBulkCrypto;
use crate::editing::{RelinkDocumentInput, relink_document};
use crate::sync::SyncError;
use crate::sync::containers_docs::apply_document_lane_page;
use crate::sync::containers_types::{
    ContainerDocumentSummaryWire, ContainerDocumentTombstoneWire, DocumentLaneCrawlOutcome,
    SyncWatermarkWire,
};
use crate::sync::document_link_set::{DocumentLinkSetOp, mutate_document_link_set};
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::executor_doc_adopt_tests::seed_projection;
use crate::sync::invented_signer_batch_tests::answer_for;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::served_organization_tests::document_named;
use crate::sync::step_doc::DocumentSyncStepMachine;
use crate::sync::step_http::run_step_machine_blocking;
use crate::sync::step_projection_checkpoints::advance_document_manifest_checkpoint;
use crate::sync::step_repair_stale_tests::lane_of;
use crate::sync_container_query_helpers::encode_document_query_response;
use crate::sync_container_stale_projection_helpers::World;
use crate::sync_container_test_helpers::{
    DynamicMockHttp, RecordedRequest, SplitMixRng, authed_mock_client, status_resp,
};
use crate::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, TestRng, seed_container, seed_document_stub, seed_founder};

/// The folder that each note is made in.
pub(super) const HOME: &str = "ctr-root";
/// Another folder of Alice's.
pub(super) const OTHER: &str = "ctr-other";

const KIND: &str = "documents";
const ORIGIN: &str = "https://api.tearleads.test";
pub(super) const NONE: [&str; 0] = [];

/// The time `minutes` after the notes were stored.
pub(super) fn after(minutes: u32) -> String {
    let (days, hours) = (minutes / 1_440, minutes / 60 % 24);
    format!(
        "2026-04-{:02}T{hours:02}:{:02}:00.000Z",
        days + 1,
        minutes % 60
    )
}

/// A note with every head that it has had, the newest last.
pub(super) struct Note {
    pub(super) id: String,
    pub(super) local_id: String,
    pub(super) heads: Vec<Value>,
}

impl Note {
    pub(super) fn head(&self) -> &Value {
        self.heads.last().unwrap()
    }

    pub(super) fn hash_of(head: &Value) -> &str {
        head["documentManifest"]["manifestHash"].as_str().unwrap()
    }

    /// The honest row of the note while `head` is its newest.
    pub(super) fn row(&self, head: &Value) -> ContainerDocumentSummaryWire {
        let state = &head["documentManifest"]["state"];
        ContainerDocumentSummaryWire {
            id: self.id.clone(),
            linked_container_ids: serde_json::from_value(state["linkedContainerIds"].clone())
                .unwrap(),
            current_access_epoch: state["epoch"].as_i64().unwrap(),
            current_access_state_hash: Self::hash_of(head).to_owned(),
            effective_access_level: "admin".to_owned(),
            update_count: 0,
            created_at: after(0),
            updated_at: after(0),
        }
    }

    /// Says that the note has left `folder`.
    pub(super) fn tombstone(&self, folder: &str, minutes: u32) -> ContainerDocumentTombstoneWire {
        ContainerDocumentTombstoneWire {
            container_id: folder.to_owned(),
            document_id: self.id.clone(),
            updated_at: after(minutes),
        }
    }
}

/// Where a device shows a note.
#[derive(Debug, PartialEq, Eq)]
pub(super) struct Shown {
    pub(super) folders: Vec<String>,
    /// The folder that shows it first. Without one it is in Recovery.
    pub(super) main: Option<String>,
}

pub(super) fn shown(folders: &[&str], main: Option<&str>) -> Shown {
    Shown {
        folders: folders.iter().map(|&id| id.to_owned()).collect(),
        main: main.map(str::to_owned),
    }
}

pub(super) struct Run {
    pub(super) requests: Vec<RecordedRequest>,
    pub(super) result: Result<HeldPlacementOutcome, SyncError>,
}

impl Run {
    /// The notes that each request asked for.
    pub(super) fn asked(&self) -> Vec<Vec<String>> {
        let ids_in = |request: &RecordedRequest| {
            assert!(
                request.url.ends_with("/documents/writer-projections/query"),
                "{}",
                request.url
            );
            serde_json::from_value(request.body.as_ref().unwrap()["documentIds"].clone()).unwrap()
        };
        self.requests.iter().map(ids_in).collect()
    }

    pub(super) fn outcome(&self) -> &HeldPlacementOutcome {
        self.result.as_ref().unwrap()
    }
}

pub(super) struct Device {
    pub(super) world: World,
    pub(super) lane: DefaultSyncLaneExecutor,
    held: HeldProjectionCitations,
}

impl Device {
    pub(super) fn new() -> Self {
        let mut world = World::new();
        let author = world.alice.author.clone();
        seed_founder(
            &mut world.db,
            &author.organization_id,
            &author.signer_user_id,
        );
        for folder in [HOME, OTHER] {
            seed_container(&mut world.db, folder, &author.organization_id, None, true);
        }
        Self {
            lane: lane_of(&world.alice),
            world,
            held: HeldProjectionCitations::default(),
        }
    }

    /// A new note in [`HOME`] that this device has read.
    pub(super) fn note(&mut self, name: &str) -> Note {
        let note = self.unread_note(name);
        let local_id = note.local_id.as_str();
        seed_document_stub(&mut self.world.db, KIND, local_id, &note.id);
        seed_projection(&mut self.world.db, local_id, Some(&note.id), HOME);
        let mut row = self.record(&note);
        // The version of a note without any text.
        "AA==".clone_into(&mut row.snapshot_end_version);
        let _ = upsert_document(&mut self.world.db, &row).unwrap();
        self.read(&note, note.head());
        note
    }

    /// A new note in [`HOME`] that this device has not heard of.
    pub(super) fn unread_note(&self, name: &str) -> Note {
        let head = document_named(name, &self.world.alice, &self.world.root.writer_projection);
        Note {
            id: name.to_owned(),
            local_id: format!("local-{name}"),
            heads: vec![head],
        }
    }

    /// A new note in both folders that this device has read.
    pub(super) fn note_in_both(&mut self, name: &str) -> Note {
        let mut note = self.note(name);
        self.relinked(&mut note, DocumentLinkSetOp::Link, OTHER);
        self.read(&note, note.head());
        note
    }

    /// Verifies `head` and stores what it says, like every read of the note.
    pub(super) fn read(&mut self, note: &Note, head: &Value) {
        advance_document_manifest_checkpoint(&mut self.world.db, head, None, &after(0)).unwrap();
        self.settle(note, head);
    }

    /// Stores what `head` says, as if it had been verified a while ago.
    pub(super) fn settle(&mut self, note: &Note, head: &Value) {
        let (db, now) = (&mut self.world.db, after(0));
        let mut head = head.clone();
        let known = list_tombstone_holds_of_document(db, &note.id).unwrap();
        note_known_holds(&mut head, &known);
        let (local, id) = (&note.local_id, &note.id);
        let _ = settle_document_by_verified_head(db, KIND, local, id, &head, &now).unwrap();
    }

    /// Alice's other device puts the note into `folder`, or takes it out.
    pub(super) fn relinked(&self, note: &mut Note, op: DocumentLinkSetOp, folder: &str) {
        let mut db = NativeSqliteConnection::open_memory().unwrap();
        ensure_full_database_schema(&mut db, 1_000).unwrap();
        let mut peer = lane_of(&self.world.alice);
        let head = note.head().clone();
        peer.prime_verified_doc_projection(note.id.clone(), head.clone());
        for plan in [&self.world.root, &self.world.other] {
            let folder = plan.writer_projection.clone();
            let id = folder["containerId"].as_str().unwrap().to_owned();
            peer.prime_verified_container_projection(id, folder);
        }
        let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
            if request.url.ends_with("/documents/writer-projections/query") {
                return encode_document_query_response(&head);
            }
            status_resp(200, &json!([]))
        });
        let _ = mutate_document_link_set(
            &mut peer,
            &mut db,
            &mut authed_mock_client(&mut http, &FixedClock(2_000)),
            &PureRustBulkCrypto,
            &mut SplitMixRng(0x9EE5 + note.heads.len() as u64),
            &mut HeldProjectionCitations::default(),
            &note.id,
            folder,
            op,
            &after(0),
        )
        .unwrap();
        let next = peer.cached_document_projection(&mut db, &note.id).unwrap();
        note.heads.push(next.unwrap());
    }

    /// The user moves the note to [`OTHER`], which waits to be sent.
    pub(super) fn move_to_other(&mut self, note: &Note) {
        let _ = relink_document(
            &mut self.world.db,
            &mut TestRng(7),
            &RelinkDocumentInput {
                local_id: Some(&note.local_id),
                document_id: Some(&note.id),
                target_container_id: Some(OTHER),
                source_container_id: None,
                add_container_ids: &[OTHER.to_owned()],
                remove_container_ids: &[],
                replace_linked_containers: true,
                now_iso: &after(0),
            },
        )
        .unwrap();
    }

    pub(super) fn record(&mut self, note: &Note) -> DocumentRecord {
        get_document(&mut self.world.db, KIND, &note.local_id)
            .unwrap()
            .unwrap()
    }

    /// Takes in one page about `folder`.
    pub(super) fn list(
        &mut self,
        folder: &str,
        rows: &[ContainerDocumentSummaryWire],
        tombstones: &[ContainerDocumentTombstoneWire],
    ) -> DocumentLaneCrawlOutcome {
        list_into(&mut self.world.db, folder, rows, tombstones, 0)
    }

    pub(super) fn shown(&mut self, note: &Note) -> Shown {
        let db = &mut self.world.db;
        Shown {
            folders: list_shown_document_container_links(db, &note.id).unwrap(),
            main: get_document_projection(db, &note.local_id)
                .unwrap()
                .unwrap()
                .container_id,
        }
    }

    /// The folders of the last head that this device believed.
    pub(super) fn links(&mut self, note: &Note) -> Vec<String> {
        list_document_container_links(&mut self.world.db, &note.id).unwrap()
    }

    /// What the device holds against the note's places.
    pub(super) fn evidence(&mut self, note: &Note) -> Vec<(String, PlacementEvidence)> {
        let holds = list_tombstone_holds_of_document(&mut self.world.db, &note.id).unwrap();
        let of = |hold| evidence_of(Some(hold));
        holds
            .iter()
            .map(|hold| (hold.container_id.clone(), of(hold)))
            .collect()
    }

    pub(super) fn owes_read(&mut self, note: &Note) -> bool {
        find_document_listing_revalidation(&mut self.world.db, &note.local_id, &note.id)
            .unwrap()
            .is_some()
    }

    /// What the user may do in `folder`.
    pub(super) fn set_level(&mut self, folder: &str, level: &str) {
        let mut row = get_container(&mut self.world.db, folder).unwrap().unwrap();
        level.clone_into(&mut row.effective_access_level);
        upsert_container(&mut self.world.db, &row).unwrap();
    }

    /// Syncs `note`, with `beside` before each step, and returns what was asked for.
    pub(super) fn sync_beside(
        &mut self,
        note: &Note,
        answer: impl FnMut(&HttpRequest) -> HttpResponse,
        mut beside: impl FnMut(&mut NativeSqliteConnection, &mut DefaultSyncLaneExecutor),
    ) -> Vec<String> {
        let mut http = DynamicMockHttp::new(answer);
        let mut step = DocumentSyncStepMachine::new(KIND, &*note.local_id, &*note.id);
        run_step_machine_blocking(
            &mut self.lane,
            &mut self.world.db,
            &mut authed_mock_client(&mut http, &FixedClock(2_000)),
            &PureRustBulkCrypto,
            &mut SplitMixRng(0xB0B),
            &mut self.held,
            &after(0),
            |deps, incoming| {
                beside(deps.storage, deps.exec);
                step.step(deps, incoming)
            },
        )
        .unwrap();
        let paths = http.requests.iter().map(|sent| &sent.url[ORIGIN.len()..]);
        paths.map(str::to_owned).collect()
    }

    /// Runs the lane once, `minutes` after the notes were stored.
    pub(super) fn run(
        &mut self,
        minutes: u32,
        answer: impl FnMut(&HttpRequest) -> HttpResponse,
    ) -> Run {
        self.run_beside(&StringSet::new(), minutes, answer, |_, _| ())
    }

    /// The same with `beside` before each of the lane's steps.
    pub(super) fn run_beside(
        &mut self,
        paused: &StringSet,
        minutes: u32,
        answer: impl FnMut(&HttpRequest) -> HttpResponse,
        mut beside: impl FnMut(&mut NativeSqliteConnection, &mut DefaultSyncLaneExecutor),
    ) -> Run {
        let mut http = DynamicMockHttp::new(answer);
        let mut step = HeldPlacementStep::new(paused.clone());
        let result = run_step_machine_blocking(
            &mut self.lane,
            &mut self.world.db,
            &mut authed_mock_client(&mut http, &FixedClock(2_000)),
            &PureRustBulkCrypto,
            &mut SplitMixRng(0xB0B),
            &mut self.held,
            &after(minutes),
            |deps, incoming| {
                beside(deps.storage, deps.exec);
                step.step(deps, incoming)
            },
        );
        Run {
            requests: http.requests,
            result,
        }
    }
}

/// Takes in one page about `folder`, `minutes` after the notes were stored. Only a
/// queued move holds its watermark back.
pub(super) fn list_into(
    db: &mut NativeSqliteConnection,
    folder: &str,
    rows: &[ContainerDocumentSummaryWire],
    tombstones: &[ContainerDocumentTombstoneWire],
    minutes: u32,
) -> DocumentLaneCrawlOutcome {
    let lane = ContainerSyncLane::Documents(folder.to_owned());
    let before = get_container_sync_watermark(db, &lane).unwrap();
    let page = before.map_or(1, |at| at.watermark_id.parse::<u32>().unwrap() + 1);
    let watermark = SyncWatermarkWire {
        id: page.to_string(),
        updated_at: after(page),
    };
    let mut outcome = DocumentLaneCrawlOutcome::default();
    let applied = apply_document_lane_page(
        db,
        &mut TestRng(7),
        folder,
        &lane,
        KIND,
        rows,
        tombstones,
        Some(&watermark),
        None,
        &after(minutes),
        &mut outcome,
    );
    assert!(applied.unwrap());
    let stored = get_container_sync_watermark(db, &lane).unwrap();
    let is_stored = stored.is_some_and(|at| at.watermark_id == watermark.id);
    assert_eq!(is_stored, !outcome.skipped_for_placement);
    outcome
}

/// Takes what a sync sends, and has nothing new for it.
pub(super) fn takes_text(note: &Note) -> impl Fn(&HttpRequest) -> HttpResponse + use<> {
    let id = note.id.clone();
    move |request| {
        let body: Value = serde_json::from_slice(&request.body).unwrap();
        let sent = body["outgoingUpdates"].as_array().cloned();
        let sent = sent.unwrap_or_default();
        json_resp(
            200,
            &json!({
                "documentId": id, "commitLsn": "0/0", "commitLsnMode": "untracked",
                "acceptedOutgoingUpdateIds": Vec::from_iter(sent.iter().map(|one| &one["id"])),
                "contentKeyBundles": [], "updates": [],
                "pullPage": {
                    "hasMore": false, "nextCursor": null,
                    "throughUpdateCount": 0, "throughUpdateId": null,
                },
            }),
        )
    }
}

/// Serves the newest head of each of `notes`.
pub(super) fn heads_of(notes: &[&Note]) -> impl Fn(&HttpRequest) -> HttpResponse + use<> {
    let heads = notes
        .iter()
        .map(|note| (note.id.clone(), Ok(note.head().clone())));
    answers(heads.collect())
}

/// Refuses every request with `status`.
pub(super) fn refuses(status: u16) -> impl Fn(&HttpRequest) -> HttpResponse {
    move |_| status_resp(status, &json!({ "error": "refused" }))
}

/// Answers for each note on its own, with a head or the status of a refusal.
pub(super) fn answers(
    of_notes: Vec<(String, Result<Value, u16>)>,
) -> impl Fn(&HttpRequest) -> HttpResponse {
    move |request| {
        let body: Value = serde_json::from_slice(&request.body).unwrap();
        let asked = body["documentIds"].as_array().unwrap();
        let of_asked = || of_notes.iter().filter(|(id, _)| asked.contains(&json!(id)));
        let heads = Vec::from_iter(of_asked().filter_map(|(_, answer)| answer.as_ref().ok()));
        let mut answer = if heads.is_empty() {
            json!({
                "bundles": {},
                "omittedBundles": [],
                "policyEvidenceByOrganization": {},
                "results": [],
            })
        } else {
            serde_json::from_slice(&answer_for(&heads).body).unwrap()
        };
        let results = answer["results"].as_array_mut().unwrap();
        results.extend(of_asked().filter_map(|(id, answer)| {
            let status = answer.as_ref().err()?;
            Some(json!({
                "documentId": id,
                "failure": { "status": status, "code": "refused", "error": "refused" },
            }))
        }));
        json_resp(200, &answer)
    }
}
