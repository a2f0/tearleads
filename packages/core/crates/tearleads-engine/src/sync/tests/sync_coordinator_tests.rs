#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{
    BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort, WebSocketFrame,
};
use tearleads_client::repos::containers::{get_container, upsert_container};
use tearleads_client::repos::documents::replace_document_container_links;
use tearleads_client::repos::history::{HistoryUpdateState, list_history_tail_updates};
use tearleads_client::repos::watermarks::{
    DocumentLaneRevalidation, request_document_lane_revalidations,
};
use tearleads_client::sync::attention::SyncRefusalCode;
use tearleads_core::canonical::StringSet;

use super::sync_realtime_tests::MockWs;
use super::sync_transport_tests::{ScriptedHttp, json_resp};
use crate::blobs::{BlobStorePort, MemoryBlobStore, PureRustBulkCrypto};
use crate::crdt::document_shape::{initialize_document_kind, set_document_text};
use crate::crdt::{create_document_with_peer_id, export_all_updates};
use crate::sync::SyncError;
use crate::sync::coordinator::{SyncEngine, SyncEngineConfig, SyncEngineDeps, SyncLaneExecutor};
use crate::sync::coordinator_lanes::{SyncLaneKind, SyncLaneScheduler};
use crate::sync::http::{LoginWsTicket, SessionContext, SyncHttpClient};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::test_support::{
    FixedClock, TempTestDir, TestRng, open_chacha_db, seed_container, seed_document_stub,
};

pub(crate) struct RecordingExecutor {
    pub(crate) synced_docs: Vec<String>,
    pub(crate) synced_attachments: Vec<String>,
    pub(crate) fail_doc_id: Option<String>,
}

impl<S, H, B, C, K, R> SyncLaneExecutor<S, H, B, C, K, R> for RecordingExecutor
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    B: BlobStorePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    fn sync_document(
        &mut self,
        _storage: &mut S,
        _client: &mut SyncHttpClient<'_, H, K>,
        _crypto: &C,
        _rng: &mut R,
        _held_citations: &mut HeldProjectionCitations,
        _app_kind: &str,
        _local_id: &str,
        document_id: &str,
        _now_iso: &str,
    ) -> Result<(), SyncError> {
        if self.fail_doc_id.as_deref() == Some(document_id) {
            return Err(SyncError::http_status(
                400,
                Some("bad_request".to_owned()),
                "rejected".to_owned(),
                None,
                None,
            ));
        }
        self.synced_docs.push(document_id.to_owned());
        Ok(())
    }

    fn sync_attachments(
        &mut self,
        _storage: &mut S,
        _client: &mut SyncHttpClient<'_, H, K>,
        _blob_store: &mut B,
        _crypto: &C,
        _rng: &mut R,
        _held_citations: &mut HeldProjectionCitations,
        _local_id: &str,
        document_id: &str,
        _now_iso: &str,
    ) -> Result<(), SyncError> {
        self.synced_attachments.push(document_id.to_owned());
        Ok(())
    }
}

fn test_engine() -> SyncEngine {
    SyncEngine::new(SyncEngineConfig {
        api_origin: "https://api.tearleads.test".to_owned(),
        app_kind: "notes".to_owned(),
        user_id: "user-test".to_owned(),
        device_id: "dev-test".to_owned(),
    })
}

fn sign_in(engine: &mut SyncEngine, clock: &FixedClock) {
    engine
        .set_session(SessionContext {
            user_id: "user-test".to_owned(),
            token: "tok-secret".to_owned(),
            issued_at_ms: clock.0,
            login_ws_ticket: Some(LoginWsTicket {
                ticket: "ws-tkt-coord".to_owned(),
                issued_at_ms: clock.0,
            }),
        })
        .unwrap();
}

/// A listing named the wrong document for a folder's name, and reading it brought
/// the signed head, which names another one.
#[test]
fn a_folder_whose_name_document_was_corrected_is_asked_for_again() {
    let dir = TempTestDir::new("sync-coordinator-name");
    let mut db = open_chacha_db(&dir, "coord.db", 0x62);
    let clock = FixedClock(100_000);
    seed_container(&mut db, "ctr", "org-active", None, true);
    let mut folder = get_container(&mut db, "ctr").unwrap().unwrap();
    folder.metadata_document_id = Some("meta-signed".to_owned());
    upsert_container(&mut db, &folder).unwrap();

    let mut engine = test_engine();
    sign_in(&mut engine, &clock);
    engine.load_organization_pauses(
        StringSet::new(),
        tearleads_core::canonical::StringMap::new(),
    );
    engine.request_metadata_document_sync("ctr".to_owned(), "meta-listed".to_owned());

    let mut exec = RecordingExecutor {
        synced_docs: Vec::new(),
        synced_attachments: Vec::new(),
        fail_doc_id: None,
    };
    let mut deps = SyncEngineDeps {
        storage: &mut db,
        http: &mut ScriptedHttp::new(Vec::new()),
        ws: &mut MockWs::new(),
        blob_store: &mut MemoryBlobStore::new(),
        crypto: &PureRustBulkCrypto,
        clock: &clock,
        rng: &mut TestRng(0x34),
    };
    for _ in 0..3 {
        let _ = engine
            .step(&mut deps, &mut exec, "2026-04-01T00:00:02Z")
            .unwrap();
    }
    assert_eq!(exec.synced_docs, ["meta-listed", "meta-signed"]);
}

#[test]
fn a_structural_lane_that_keeps_failing_waits_alone_and_goes_first_when_due() {
    let mut lanes = SyncLaneScheduler::new();
    let documents = ["a", "b", "c"].map(|id| SyncLaneKind::DocumentSync {
        local_id: format!("loc-{id}"),
        document_id: id.to_owned(),
    });
    lanes.request_immediate(SyncLaneKind::LocalIntents, None);
    let mut tries = Vec::new();
    for now_ms in (0..=130_000).step_by(500) {
        for document in &documents {
            lanes.request_immediate(document.clone(), None);
        }
        let mut started = Vec::new();
        while let Some(lane) = lanes.admit_next(now_ms) {
            if lane.kind == SyncLaneKind::LocalIntents {
                assert_eq!(started.len(), 0, "{now_ms} ms: it goes first");
                let _ = lanes.settle_failure(&lane.key, lane.token, now_ms, true);
                tries.push(now_ms);
            } else {
                lanes.settle_success(&lane.key, lane.token);
                started.push(lane.key);
            }
        }
        assert_eq!(started, ["doc:a", "doc:b", "doc:c"], "{now_ms} ms");
    }
    assert_eq!(tries, [0, 2_000, 6_000, 14_000, 30_000, 62_000, 122_000]);
}

#[test]
#[allow(clippy::too_many_lines)]
fn coordinator_enforces_structural_barrier_local_backoff_fail_closed_pauses_and_eviction() {
    let dir = TempTestDir::new("sync-coordinator-e2e");
    let mut db = open_chacha_db(&dir, "coord.db", 0x61);
    let clock = FixedClock(100_000);
    let mut rng = TestRng(0x33);
    let crypto = PureRustBulkCrypto;
    let mut blob_store = MemoryBlobStore::new();
    let mut ws = MockWs::new();

    seed_container(&mut db, "ctr-active", "org-active", None, true);
    seed_container(&mut db, "ctr-paused", "org-paused", None, true);
    request_document_lane_revalidations(
        &mut db,
        &[DocumentLaneRevalidation {
            container_id: "ctr-active".to_owned(),
            revision: "rev-0".to_owned(),
            requested_at: "2026-04-01T00:00:00Z".to_owned(),
        }],
    )
    .unwrap();
    replace_document_container_links(&mut db, "doc-a", &["ctr-active"], "2026-04-01T00:00:00Z")
        .unwrap();
    replace_document_container_links(&mut db, "doc-b", &["ctr-active"], "2026-04-01T00:00:00Z")
        .unwrap();
    replace_document_container_links(&mut db, "doc-p", &["ctr-paused"], "2026-04-01T00:00:00Z")
        .unwrap();
    seed_document_stub(&mut db, "notes", "loc-a", "doc-a");

    let mut engine = test_engine();
    // Reject mismatched initial session actor against config.user_id.
    let wrong_actor = engine
        .set_session(SessionContext {
            user_id: "user-other".to_owned(),
            token: "tok-wrong".to_owned(),
            issued_at_ms: clock.0,
            login_ws_ticket: None,
        })
        .unwrap_err();
    assert!(matches!(wrong_actor, SyncError::SessionActorChanged(_)));

    sign_in(&mut engine, &clock);

    // 1. Pauses are fail-closed BEFORE the first read (Unread) AND after a failed read!
    assert!(engine.is_organization_sync_blocked("org-active"));
    engine.mark_organization_pauses_read_failed();
    assert!(engine.is_organization_sync_blocked("org-active"));

    let mut paused = StringSet::new();
    paused.insert("org-paused".to_owned());
    engine.load_organization_pauses(paused, tearleads_core::canonical::StringMap::new());
    assert!(!engine.is_organization_sync_blocked("org-active"));
    assert!(engine.is_organization_sync_blocked("org-paused"));

    // 2. Local edit rejects malformed non-Loro bytes and records PartialVersionRange for valid deltas.
    assert!(
        engine
            .on_local_edit(
                &mut db,
                &mut rng,
                "loc-a",
                "doc-a",
                b"not-a-valid-loro-blob",
                "2026-04-01T00:00:00Z",
            )
            .is_err()
    );
    assert_eq!(
        list_history_tail_updates(&mut db, "notes", "loc-a")
            .unwrap()
            .len(),
        0
    );
    let edit_doc = create_document_with_peer_id(777).unwrap();
    initialize_document_kind(&edit_doc, "note").unwrap();
    set_document_text(&edit_doc, "hello coordinator").unwrap();
    let valid_delta = export_all_updates(&edit_doc).unwrap();
    let _upd_id = engine
        .on_local_edit(
            &mut db,
            &mut rng,
            "loc-a",
            "doc-a",
            &valid_delta,
            "2026-04-01T00:00:01Z",
        )
        .unwrap();
    let queued_rows = list_history_tail_updates(&mut db, "notes", "loc-a").unwrap();
    assert_eq!(queued_rows.len(), 1);
    assert!(
        matches!(
            &queued_rows[0].state,
            HistoryUpdateState::QueuedLocal {
                partial: Some(p),
                ..
            } if !p.end_version_vector.is_empty()
        ),
        "on_local_edit must persist PartialVersionRange bounds from Loro blob metadata"
    );
    engine.request_document_sync("loc-b".to_owned(), "doc-b".to_owned());
    engine.request_document_sync("loc-p".to_owned(), "doc-p".to_owned());
    engine.request_attachment_sync("loc-b".to_owned(), "doc-b".to_owned());

    // 3. Hydrating local tree resumes owed structural document lane (ctr-active).
    let mut http = ScriptedHttp::new(vec![
        json_resp(
            200,
            &json!({
                "results": [{
                    "laneId": "docs:ctr-active",
                    "page": {
                        "items": [],
                        "tombstones": [],
                        "hasMore": false,
                        "nextWatermark": Value::Null,
                    },
                }],
            }),
        ),
        // Restoration destination failure response (container refused/unavailable).
        json_resp(
            200,
            &json!({
                "bundles": {},
                "omittedBundles": [],
                "policyEvidenceByOrganization": {},
                "results": [{
                    "containerId": "ctr-revoked",
                    "failure": {
                        "status": 403,
                        "code": "access_denied",
                        "error": "revoked",
                    },
                }],
            }),
        ),
    ]);
    let mut exec = RecordingExecutor {
        synced_docs: Vec::new(),
        synced_attachments: Vec::new(),
        fail_doc_id: Some("doc-a".to_owned()),
    };

    let mut deps = SyncEngineDeps {
        storage: &mut db,
        http: &mut http,
        ws: &mut ws,
        blob_store: &mut blob_store,
        crypto: &crypto,
        clock: &clock,
        rng: &mut rng,
    };
    engine.on_local_tree_hydrated(&mut deps).unwrap();

    // Tick 1: StructuralBarrier MUST run ContainerDocuments(ctr-active) before doc-a/doc-b.
    let r1 = engine
        .step(&mut deps, &mut exec, "2026-04-01T00:00:02Z")
        .unwrap();
    assert!(r1.realtime_connect_started);
    assert_eq!(
        r1.executed_lane_key.as_deref(),
        Some("struct:docs:ctr-active")
    );
    assert_eq!(r1.lane_succeeded, Some(true));
    assert_eq!(exec.synced_docs.len(), 0);

    // Tick 2: doc-a fails (HTTP 400 refusal) -> enters local backoff & sets primary_attention.
    let r2 = engine
        .step(&mut deps, &mut exec, "2026-04-01T00:00:03Z")
        .unwrap();
    assert_eq!(r2.executed_lane_key.as_deref(), Some("doc:doc-a"));
    assert_eq!(r2.lane_succeeded, Some(false));
    assert_eq!(r2.primary_attention, Some(SyncRefusalCode::ServerRejected));

    // Tick 3: BackoffIsLocal — sibling doc-b still runs immediately.
    let r3 = engine
        .step(&mut deps, &mut exec, "2026-04-01T00:00:04Z")
        .unwrap();
    assert_eq!(r3.executed_lane_key.as_deref(), Some("doc:doc-b"));
    assert_eq!(r3.lane_succeeded, Some(true));
    assert_eq!(exec.synced_docs, vec!["doc-b"]);

    // Tick 4: doc-p belongs to org-paused -> parked (NOT dropped!).
    let r4 = engine
        .step(&mut deps, &mut exec, "2026-04-01T00:00:05Z")
        .unwrap();
    assert_eq!(r4.executed_lane_key.as_deref(), Some("doc:doc-p"));
    assert_eq!(r4.lane_succeeded, None);
    assert_eq!(exec.synced_docs, vec!["doc-b"]);

    // Tick 5: AttachmentSync(doc-b) runs after document phase drains.
    let r5 = engine
        .step(&mut deps, &mut exec, "2026-04-01T00:00:06Z")
        .unwrap();
    assert_eq!(r5.executed_lane_key.as_deref(), Some("blob:doc-b"));
    assert_eq!(r5.lane_succeeded, Some(true));
    assert_eq!(exec.synced_attachments, vec!["doc-b"]);

    // Unpausing org-paused replays parked doc-p automatically!
    engine.load_organization_pauses(
        StringSet::new(),
        tearleads_core::canonical::StringMap::new(),
    );
    let r6 = engine
        .step(&mut deps, &mut exec, "2026-04-01T00:00:06Z")
        .unwrap();
    assert_eq!(r6.executed_lane_key.as_deref(), Some("doc:doc-p"));
    assert_eq!(r6.lane_succeeded, Some(true));
    assert_eq!(exec.synced_docs, vec!["doc-b", "doc-p"]);

    // ContainerPathChanged WS frame evicts held_citations.
    engine
        .held_citations_mut()
        .bundles
        .insert("a".repeat(64), json!({ "manifestHash": "a".repeat(64) }));
    let _ = engine
        .on_ws_frame(
            &mut deps,
            &WebSocketFrame::Text(
                json!({ "type": "container_path_changed", "containerIds": ["ctr-active"] })
                    .to_string(),
            ),
        )
        .unwrap();
    assert!(engine.held_citations().bundles.is_empty());
}

#[test]
fn queued_document_and_attachment_syncs_filter_to_runnable_idle_lanes() {
    let mut sched = SyncLaneScheduler::new();
    let doc = |l: &str, d: &str| SyncLaneKind::DocumentSync {
        local_id: l.to_owned(),
        document_id: d.to_owned(),
    };
    sched.request_immediate(SyncLaneKind::ContainerParent { parent_id: None }, None);
    sched.request_immediate(doc("loc-b", "doc-b"), None);
    sched.request_immediate(doc("loc-a", "doc-a"), None);
    sched.request_immediate(
        SyncLaneKind::MetadataDocumentSync {
            container_id: "ctr-1".to_owned(),
            document_id: "meta-1".to_owned(),
        },
        None,
    );
    sched.request_immediate(doc("", "doc-synthetic"), None);
    sched.request_immediate(
        SyncLaneKind::AttachmentSync {
            local_id: "loc-a".to_owned(),
            document_id: "doc-a".to_owned(),
        },
        None,
    );
    sched.request_after(doc("loc-later", "doc-later"), 5_000);

    assert_eq!(
        sched.queued_document_syncs(),
        vec![("loc-a", "doc-a"), ("loc-b", "doc-b")]
    );
    assert_eq!(sched.queued_attachment_syncs(), vec![("loc-a", "doc-a")]);

    let parent = sched.admit_next(100).unwrap();
    sched.settle_success(&parent.key, parent.token);

    let meta = sched.admit_next(100).unwrap();
    assert!(matches!(
        meta.kind,
        SyncLaneKind::MetadataDocumentSync { .. }
    ));
    sched.settle_success(&meta.key, meta.token);

    let admitted = sched.admit_next(100).unwrap();
    let SyncLaneKind::DocumentSync {
        local_id,
        document_id,
    } = &admitted.kind
    else {
        panic!("expected DocumentSync, got {:?}", admitted.kind);
    };
    let active_pair = (local_id.as_str(), document_id.as_str());
    assert!(!sched.queued_document_syncs().contains(&active_pair));

    // A trailing queued request on a running lane (e.g. re-requested across a
    // credential swap) stays reported, while BackingOff is excluded.
    sched.request_immediate(admitted.kind.clone(), None);
    assert!(sched.queued_document_syncs().contains(&active_pair));

    let _ = sched.settle_failure(&admitted.key, admitted.token, 100, true);
    assert!(!sched.queued_document_syncs().contains(&active_pair));
    sched.clear_backoff(&admitted.key);
    assert!(sched.queued_document_syncs().contains(&active_pair));

    sched.expire_timers(5_000);
    assert!(
        sched
            .queued_document_syncs()
            .contains(&("loc-later", "doc-later"))
    );

    sched.dispose();
    assert_eq!(sched.queued_document_syncs(), Vec::<(&str, &str)>::new());
    assert_eq!(sched.queued_attachment_syncs(), Vec::<(&str, &str)>::new());
}

#[test]
fn metadata_sync_and_prefetch_prioritize_folders_over_documents_and_container_doc_crawls() {
    let mut sched = SyncLaneScheduler::new();
    let root_meta = SyncLaneKind::MetadataDocumentSync {
        container_id: "ctr-root".to_owned(),
        document_id: "meta-root".to_owned(),
    };
    let child_meta = SyncLaneKind::MetadataDocumentSync {
        container_id: "ctr-child".to_owned(),
        document_id: "meta-child".to_owned(),
    };

    // Simulate root metadata being admitted once before credentials were installed
    // (bumping its `last_run_order` past `NEVER_RUN_ORDER`), then re-queued alongside
    // `ContainerDocuments` and 45 newly discovered never-run `DocumentSync` lanes.
    sched.request_immediate(root_meta.clone(), Some(0.0));
    let early = sched.admit_next(10).unwrap();
    sched.settle_success(&early.key, early.token);

    for i in 0..45 {
        sched.request_immediate(
            SyncLaneKind::DocumentSync {
                local_id: format!("loc-{i:02}"),
                document_id: format!("doc-{i:02}"),
            },
            None,
        );
    }
    sched.request_immediate(
        SyncLaneKind::ContainerDocuments {
            container_id: "ctr-root".to_owned(),
        },
        None,
    );
    sched.request_immediate(
        SyncLaneKind::ContainerParent {
            parent_id: Some("ctr-root".to_owned()),
        },
        None,
    );
    sched.request_immediate(child_meta.clone(), Some(0.2));
    sched.request_immediate(root_meta.clone(), Some(0.0));

    // Even with 45 queued `doc:*` lanes sorting lexicographically ahead of `meta:*`,
    // `peek_ready_doc_lanes` must surface folder metadata lanes first in priority order.
    let peeked = sched.peek_ready_doc_lanes(20, "meta-other", 31);
    assert_eq!(peeked.len(), 31);
    assert_eq!(
        peeked[0],
        (true, "ctr-root".to_owned(), "meta-root".to_owned())
    );
    assert_eq!(
        peeked[1],
        (true, "ctr-child".to_owned(), "meta-child".to_owned())
    );

    // Structural lanes drain first, then within Document phase data-root metadata (0.0)
    // beats child metadata (0.2), both strictly ahead of all 45 never-run DocumentSync (1.0)
    // lanes even though `root_meta` has a higher `last_run_order`.
    let first = sched.admit_next(20).unwrap();
    assert_eq!(
        first.kind,
        SyncLaneKind::ContainerParent {
            parent_id: Some("ctr-root".to_owned()),
        }
    );
    sched.settle_success(&first.key, first.token);

    let second = sched.admit_next(20).unwrap();
    assert_eq!(
        second.kind,
        SyncLaneKind::ContainerDocuments {
            container_id: "ctr-root".to_owned(),
        }
    );
    sched.settle_success(&second.key, second.token);

    let third = sched.admit_next(20).unwrap();
    assert_eq!(third.kind, root_meta);
    sched.settle_success(&third.key, third.token);

    let fourth = sched.admit_next(20).unwrap();
    assert_eq!(fourth.kind, child_meta);
    sched.settle_success(&fourth.key, fourth.token);

    let fifth = sched.admit_next(20).unwrap();
    assert!(matches!(fifth.kind, SyncLaneKind::DocumentSync { .. }));
}
