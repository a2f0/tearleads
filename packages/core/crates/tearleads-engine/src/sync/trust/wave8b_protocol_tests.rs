//! Targeted Wave 8B protocol tests for local-queue coalescing, realtime
//! desired-org updates, container lane batch caps + metadata catch-up,
//! executor cache eviction/carry-over, frozen initial seeds, and local-hold
//! attachment hydration skipping.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::similar_names,
    clippy::too_many_lines
)]

use serde_json::json;
use tearleads_client::ports::{
    HttpHeader, HttpResponse, PortError, WebSocketFrame, WebSocketPort, WebSocketState,
};
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, upsert_attachment_blob_projection,
};
use tearleads_client::repos::documents::{get_document, upsert_document};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange, append_history_updates,
    list_queued_history_updates,
};
use tearleads_client::repos::verdicts::{
    DocumentSyncVerdictInput, PullPageKind, PullPagePosition, record_document_sync_verdicts,
};
use tearleads_client::repos::watermarks::ContainerSyncLane;
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::StringSet;
use tearleads_core::hash::sha256_bytes;
use tearleads_sqlite::NativeSqliteConnection;

use crate::blobs::{BlobStorePort, MemoryBlobStore};
use crate::crdt::document_shape::{
    DocumentAttachment, add_document_attachments, initialize_document_kind, read_document_text,
    set_document_text,
};
use crate::crdt::{
    create_document_with_peer_id, decode_base64, encode_base64, encode_version_vector,
    export_updates_since, get_import_blob_metadata, import_updates,
};
use crate::sync::tests::sync_container_test_helpers::{DynamicMockHttp, authed_mock_client};
use crate::test_support::{FixedClock, TestRng, seed_document_stub};

use crate::sync::crawl::container_restorations::containers_batch_entry::LatePages;
use crate::sync::crawl::containers::{
    DocumentLaneBatchEntry, DocumentLaneCrawlOutcome, ParentLaneBatchEntry, ParentLaneCrawlOutcome,
    step_container_document_lanes_batch, step_container_parent_lanes_batch,
};
use crate::sync::crawl::containers_apply::{ParentLanePageApplyOptions, apply_parent_lane_page};
use crate::sync::crawl::containers_wire::ContainerSummaryWire;
use crate::sync::documents::document_pull::DOCUMENT_VERDICT_JUDGE;
use crate::sync::documents::document_push::{
    settle_committed_initial_seed_update, snapshot_initial_seed_for_local_doc,
};
use crate::sync::documents::document_queue_merge::coalesce_queued_local_updates;
use crate::sync::documents::tail_settlement::reconstruct_document_from_storage;
use crate::sync::hex_lower;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::attach::step_attach_hydrate::HydrateAttachmentsStep;
use crate::sync::steps::attach::step_attach_hydrate_download::HydrateDownloadLimits;
use crate::sync::steps::step_http::SyncStepProgress;
use crate::sync::steps::step_machine_attach_security_tests::{SEC_ENV, sec_deps};
use crate::sync::steps::step_machine_repair_fixture::TestActor;
use crate::sync::transport::realtime::RealtimeController;

struct RecordingWs {
    state: WebSocketState,
    sent: Vec<String>,
}

impl WebSocketPort for RecordingWs {
    fn connect(&mut self, _url: &str) -> Result<(), PortError> {
        self.state = WebSocketState::Open;
        Ok(())
    }
    fn send(&mut self, frame: WebSocketFrame) -> Result<(), PortError> {
        if let WebSocketFrame::Text(t) = frame {
            self.sent.push(t);
        }
        Ok(())
    }
    fn close(&mut self, _code: Option<u16>, _reason: Option<&str>) {
        self.state = WebSocketState::Closed;
    }
    fn state(&self) -> WebSocketState {
        self.state
    }
}

#[test]
fn coalesce_queued_local_updates_merges_connected_local_runs_and_preserves_outbox() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_775_044_800_000).unwrap();
    seed_document_stub(&mut db, "note", "loc-coal", "doc-coal");
    let doc = create_document_with_peer_id(99).unwrap();
    initialize_document_kind(&doc, "note").unwrap();

    let mut rows = Vec::new();
    let mut prev_vv = None;
    for (idx, text) in ["a", "ab", "abc", "abcd"].iter().enumerate() {
        set_document_text(&doc, text).unwrap();
        let blob = export_updates_since(&doc, prev_vv.as_deref()).unwrap();
        let meta = get_import_blob_metadata(&blob).unwrap();
        let next_vv = encode_version_vector(&doc);
        let state = if idx < 3 {
            HistoryUpdateState::QueuedLocal {
                update_id: format!("upd-{idx}"),
                partial: Some(PartialVersionRange {
                    start_version_vector: meta.partial_start_version_vector,
                    end_version_vector: meta.partial_end_version_vector,
                }),
                rekey_count: 0,
            }
        } else {
            HistoryUpdateState::Outbox {
                update_id: "upd-outbox".to_owned(),
                partial: None,
                rekey_count: 0,
            }
        };
        rows.push(DocumentHistoryUpdate {
            id: format!("row-coal-{idx}"),
            app_kind: "note".to_owned(),
            local_id: "loc-coal".to_owned(),
            update_data: encode_base64(&blob),
            state,
            created_at: SEC_ENV.now_iso.to_owned(),
        });
        prev_vv = Some(next_vv);
    }
    append_history_updates(&mut db, &rows).unwrap();
    let initial = list_queued_history_updates(&mut db, "note", "loc-coal").unwrap();
    assert_eq!(initial.len(), 4);

    let mut rng = TestRng(0x88);
    let coalesced =
        coalesce_queued_local_updates(&mut db, &mut rng, "note", "loc-coal", 99, initial).unwrap();
    assert_eq!(
        coalesced.len(),
        2,
        "3 connected local rows merge into 1 + 1 outbox"
    );
    assert!(matches!(
        coalesced[1].state,
        HistoryUpdateState::Outbox { ref update_id, .. } if update_id == "upd-outbox"
    ));
    let recon = reconstruct_document_from_storage(&mut db, "note", "loc-coal", 99).unwrap();
    assert_eq!(read_document_text(&recon.doc), "abc");
    let outbox_bytes = decode_base64(&coalesced[1].update_data).unwrap();
    import_updates(&recon.doc, &[outbox_bytes]).unwrap();
    assert_eq!(read_document_text(&recon.doc), "abcd");
}

#[test]
fn realtime_set_desired_organization_sends_deduplicates_and_defers_when_closed() {
    let mut ctrl = RealtimeController::new();
    let mut closed_ws = RecordingWs {
        state: WebSocketState::Closed,
        sent: Vec::new(),
    };
    assert_eq!(
        ctrl.set_desired_organization(&mut closed_ws, Some("org-1"))
            .unwrap(),
        None
    );
    assert_eq!(closed_ws.sent, Vec::<String>::new());

    let mut open_ws = RecordingWs {
        state: WebSocketState::Open,
        sent: Vec::new(),
    };
    assert!(
        ctrl.set_desired_organization(&mut open_ws, Some("org-1"))
            .unwrap()
            .is_some()
    );
    assert_eq!(open_ws.sent.len(), 1);
    assert!(open_ws.sent[0].contains("\"org-1\""));
    assert_eq!(
        ctrl.set_desired_organization(&mut open_ws, Some("org-1"))
            .unwrap(),
        None
    );
    assert_eq!(open_ws.sent.len(), 1);
    assert!(
        ctrl.set_desired_organization(&mut open_ws, Some("org-2"))
            .unwrap()
            .is_some()
    );
    assert!(
        ctrl.set_desired_organization(&mut open_ws, None)
            .unwrap()
            .is_some()
    );
    assert_eq!(open_ws.sent.len(), 3);
}

#[test]
fn container_batch_caps_per_lane_limit_and_parent_lane_tracks_metadata_update_count() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_775_044_800_000).unwrap();
    let clock = FixedClock(1_775_044_800_000);
    let mut http = DynamicMockHttp::new(|req| {
        let body: serde_json::Value = serde_json::from_slice(&req.body).unwrap();
        let lanes = body["lanes"].as_array().unwrap();
        for lane in lanes {
            let lim = lane["limit"].as_u64().unwrap();
            assert!(
                (1..=500).contains(&lim),
                "per_lane_limit {lim} out of 1..=500"
            );
        }
        let results: Vec<serde_json::Value> = lanes
            .iter()
            .map(|l| {
                json!({
                    "laneId": l["laneId"],
                    "page": {
                        "items": [],
                        "tombstones": [],
                        "hasMore": false,
                        "nextWatermark": serde_json::Value::Null,
                    },
                })
            })
            .collect();
        HttpResponse {
            status: 200,
            headers: vec![HttpHeader {
                name: "content-type".to_owned(),
                value: "application/json".to_owned(),
            }],
            body: serde_json::to_vec(&json!({ "results": results })).unwrap(),
        }
    });
    let mut client = authed_mock_client(&mut http, &clock);
    let mut doc_entries: Vec<DocumentLaneBatchEntry> = (0..10)
        .map(|i| DocumentLaneBatchEntry {
            container_id: format!("c-{i}"),
            lane_id: format!("docs:c-{i}"),
            watermark: None,
            revalidation_revision: None,
            outcome: DocumentLaneCrawlOutcome::default(),
        })
        .collect();
    let _ = step_container_document_lanes_batch(
        &mut db,
        &mut TestRng(7),
        &mut client,
        "documents",
        SEC_ENV.now_iso,
        &mut doc_entries,
    )
    .unwrap();
    let mut parent_entries = vec![ParentLaneBatchEntry::new(
        None,
        "parent:root".to_owned(),
        None,
        "rev-1".to_owned(),
        StringSet::new(),
    )];
    let _ = step_container_parent_lanes_batch(
        &mut db,
        &mut client,
        SEC_ENV.now_iso,
        &mut parent_entries,
    )
    .unwrap();
    assert_eq!(
        http.requests[0].body.as_ref().unwrap()["lanes"][0]["limit"],
        50
    );
    assert_eq!(
        http.requests[1].body.as_ref().unwrap()["lanes"][0]["limit"],
        100
    );

    // Metadata catch-up: seed caught-up metadata doc at count=2; page with count=2
    // skips re-queuing, while count=3 queues metadata sync.
    let meta_kind = crate::editing::CONTAINER_METADATA_APP_KIND;
    seed_document_stub(&mut db, meta_kind, "c-meta", "doc-meta");
    let mut meta_doc = get_document(&mut db, meta_kind, "c-meta").unwrap().unwrap();
    meta_doc.snapshot_end_version = "vv-2".to_owned();
    let _ = upsert_document(&mut db, &meta_doc).unwrap();
    let _ = record_document_sync_verdicts(
        &mut db,
        &DocumentSyncVerdictInput {
            app_kind: meta_kind,
            local_id: "c-meta",
            document_id: "doc-meta",
            judge: DOCUMENT_VERDICT_JUDGE,
            now_iso: SEC_ENV.now_iso,
            accepted_update_ids: &[],
            voids: &[],
            preemptions: &[],
            pull_page: Some(&PullPagePosition {
                kind: PullPageKind::Single,
                sent_cursor: None,
                through_update_count: 2,
                through_update_id: Some("u2".to_owned()),
            }),
        },
    )
    .unwrap();
    let make_item = |meta_count: i64| ContainerSummaryWire {
        id: "c-meta".to_owned(),
        organization_id: "org-1".to_owned(),
        parent_id: None,
        metadata_document_id: "doc-meta".to_owned(),
        metadata_update_count: meta_count,
        has_child_containers: false,
        system_slot: None,
        effective_access_level: "admin".to_owned(),
        created_at: SEC_ENV.now_iso.to_owned(),
        updated_at: SEC_ENV.now_iso.to_owned(),
    };
    let empty_paused = StringSet::new();
    let root_lane = ContainerSyncLane::Parent(None);
    let mut out1 = ParentLaneCrawlOutcome::default();
    let _ = apply_parent_lane_page(
        &mut db,
        &ParentLanePageApplyOptions {
            lane_key: &root_lane,
            expected_parent_id: None,
            next_watermark: None,
            revalidation_revision: "rev-1",
            now_iso: SEC_ENV.now_iso,
            skip_watermark_write: false,
            paused_org_ids: &empty_paused,
            extra_preserved_root_ids: &empty_paused,
            removals_at_request: None,
            late_pages: LatePages::AskAgain(0),
        },
        &[make_item(2)],
        &[],
        &mut out1,
        &mut Vec::new(),
    )
    .unwrap();
    assert_eq!(
        out1.metadata_sync_container_ids,
        Vec::<(String, String)>::new()
    );

    let mut out2 = ParentLaneCrawlOutcome::default();
    let _ = apply_parent_lane_page(
        &mut db,
        &ParentLanePageApplyOptions {
            lane_key: &root_lane,
            expected_parent_id: None,
            next_watermark: None,
            revalidation_revision: "rev-2",
            now_iso: SEC_ENV.now_iso,
            skip_watermark_write: false,
            paused_org_ids: &empty_paused,
            extra_preserved_root_ids: &empty_paused,
            removals_at_request: None,
            late_pages: LatePages::AskAgain(0),
        },
        &[make_item(3)],
        &[],
        &mut out2,
        &mut Vec::new(),
    )
    .unwrap();
    assert_eq!(
        out2.metadata_sync_container_ids,
        vec![("c-meta".to_owned(), "doc-meta".to_owned())]
    );
}

#[test]
fn frozen_initial_seed_and_hydrate_local_hold_skip_work_without_network() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_775_044_800_000).unwrap();
    seed_document_stub(&mut db, "note", "loc-seed", "doc-seed");
    assert!(
        snapshot_initial_seed_for_local_doc(&mut db, "note", "loc-seed")
            .unwrap()
            .is_none()
    );

    let doc = create_document_with_peer_id(11).unwrap();
    initialize_document_kind(&doc, "note").unwrap();
    let payload = b"already held attachment bytes";
    let sha = hex_lower(&sha256_bytes(payload));
    add_document_attachments(
        &doc,
        &[DocumentAttachment {
            slot_id: "slot-held".to_owned(),
            name: "a.bin".to_owned(),
            mime_type: Some("application/octet-stream".to_owned()),
            byte_length: payload.len() as u64,
            content_sha256: sha.clone(),
        }],
    )
    .unwrap();
    let blob = export_updates_since(&doc, None).unwrap();
    let vv = encode_version_vector(&doc);
    append_history_updates(
        &mut db,
        &[DocumentHistoryUpdate {
            id: "row-seed-1".to_owned(),
            app_kind: "note".to_owned(),
            local_id: "loc-seed".to_owned(),
            update_data: encode_base64(&blob),
            state: HistoryUpdateState::QueuedLocal {
                update_id: "seed-u1".to_owned(),
                partial: None,
                rekey_count: 0,
            },
            created_at: SEC_ENV.now_iso.to_owned(),
        }],
    )
    .unwrap();
    let frozen = snapshot_initial_seed_for_local_doc(&mut db, "note", "loc-seed")
        .unwrap()
        .expect("single queued update produces frozen seed");
    assert_eq!(frozen.update_id, "seed-u1");

    settle_committed_initial_seed_update(
        &mut db,
        &crate::sync::documents::document_push_seed::CommittedSeedSettlement {
            app_kind: "note",
            local_id: "loc-seed",
            document_id: crate::sync::ids::DocumentId::new("doc-seed"),
            seed_update_id: "seed-u1",
            frontier_vv: &vv,
            commit_lsn: Some("lsn-1"),
            attribution: None,
            record_own_peers: true,
            now_iso: SEC_ENV.now_iso,
        },
    )
    .unwrap();
    assert_eq!(
        list_queued_history_updates(&mut db, "note", "loc-seed").unwrap(),
        Vec::<DocumentHistoryUpdate>::new()
    );
    let doc_row = get_document(&mut db, "note", "loc-seed").unwrap().unwrap();
    assert_eq!(doc_row.last_commit_lsn.as_deref(), Some("lsn-1"));

    // Seed matching local blob + projection; HydrateAttachmentsStep must finish
    // in `enter_init` with zero HTTP requests.
    let mut blobs = MemoryBlobStore::default();
    blobs.write_blob("blob-held-1", payload).unwrap();
    upsert_attachment_blob_projection(
        &mut db,
        &AttachmentBlobProjectionRecord {
            local_id: "loc-seed".to_owned(),
            slot_id: "slot-held".to_owned(),
            blob_id: Some("held-1".to_owned()),
            storage_key: "blob-held-1".to_owned(),
            mime_type: Some("application/octet-stream".to_owned()),
            byte_length: i64::try_from(payload.len()).unwrap(),
            content_sha256: sha,
            updated_at: SEC_ENV.now_iso.to_owned(),
            detached_at: None,
        },
    )
    .unwrap();
    let actor = TestActor::new(85, "org-1", "alice", "dev-1");
    let mut exec = DefaultSyncLaneExecutor::new(actor.author, actor.caller_keys, "note", 11);
    let mut rng = TestRng(0x85);
    let mut held = HeldProjectionCitations::default();
    let mut deps = sec_deps(&mut exec, &mut db, Some(&mut blobs), &mut rng, &mut held);
    let mut step = HydrateAttachmentsStep::new(
        "loc-seed".to_owned(),
        "doc-seed".to_owned(),
        json!({}),
        HydrateDownloadLimits::default(),
    );
    let mut warmed = StringSet::new();
    assert!(matches!(
        step.step(&mut deps, None, &mut warmed).unwrap(),
        SyncStepProgress::Done(())
    ));
}
