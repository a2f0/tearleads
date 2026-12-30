//! Unit tests for waking backed-off container, metadata, document, and
//! attachment lanes after verified container restoration and access-loss
//! document discovery, while preserving anti-loop backoff invariants.

#![allow(clippy::unwrap_used)]

use serde_json::json;
use tearleads_client::ports::PortError;
use tearleads_client::repos::containers::{
    TombstoneReason, clear_container_tombstone_if_generation, record_container_tombstone,
};
use tearleads_client::repos::documents::replace_document_container_links;
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
use tearleads_sqlite::NativeSqliteConnection;

use crate::blobs::{MemoryBlobStore, PureRustBulkCrypto};
use crate::sync::SyncError;
use crate::sync::coordinator::{SyncEngine, SyncEngineConfig, SyncEngineDeps};
use crate::sync::coordinator_lanes::SyncLaneKind;
use crate::sync::crawl::containers_types::ParentLaneCrawlOutcome;
use crate::sync::http::{LoginWsTicket, SessionContext};
use crate::sync::tests::sync_coordinator_tests::RecordingExecutor;
use crate::sync::tests::sync_realtime_tests::MockWs;
use crate::sync::tests::sync_transport_tests::{ScriptedHttp, json_resp};
use crate::test_support::{FixedClock, TestRng, seed_container, seed_document_stub};

const NOW: &str = "2026-06-01T00:00:00.000Z";
const NOW_MS: u64 = 10_000;

fn open_db() -> NativeSqliteConnection {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut conn, 0).unwrap();
    conn
}

fn engine() -> SyncEngine {
    SyncEngine::new(SyncEngineConfig {
        api_origin: "https://api.tearleads.test".to_owned(),
        app_kind: "documents".to_owned(),
        user_id: "carol".to_owned(),
        device_id: "carol-dev-1".to_owned(),
    })
}

fn http_err(status: u16) -> SyncError {
    http_err_with_code(status, None)
}

fn http_err_with_code(status: u16, code: Option<&str>) -> SyncError {
    SyncError::http_status(
        status,
        code.map(str::to_owned),
        format!("HTTP {status}"),
        None,
        None,
    )
}

fn put_in_backoff(engine: &mut SyncEngine, kind: SyncLaneKind, err: &SyncError) {
    put_in_backoff_at(engine, kind, NOW_MS, err);
}

fn put_in_backoff_at(engine: &mut SyncEngine, kind: SyncLaneKind, now_ms: u64, err: &SyncError) {
    let key = kind.key();
    engine.scheduler_mut().request_immediate(kind, None);
    let admitted = engine.scheduler_mut().admit_next(now_ms).unwrap();
    assert_eq!(admitted.key, key);
    engine.settle_failed_lane(&admitted.key, admitted.token, now_ms, err);
    assert_eq!(engine.scheduler_mut().admit_next(now_ms + 500), None);
}

fn doc_lane(local: &str, doc: &str) -> SyncLaneKind {
    SyncLaneKind::DocumentSync {
        local_id: local.to_owned(),
        document_id: doc.to_owned(),
    }
}

fn blob_lane(local: &str, doc: &str) -> SyncLaneKind {
    SyncLaneKind::AttachmentSync {
        local_id: local.to_owned(),
        document_id: doc.to_owned(),
    }
}

fn restored_outcome(cid: &str, meta_id: Option<&str>) -> ParentLaneCrawlOutcome {
    ParentLaneCrawlOutcome {
        hydrated_container_ids: vec![cid.to_owned()],
        metadata_sync_container_ids: meta_id
            .map(|mid| vec![(cid.to_owned(), mid.to_owned())])
            .unwrap_or_default(),
        ..ParentLaneCrawlOutcome::default()
    }
}

fn drain_admitted_keys(engine: &mut SyncEngine, now_ms: u64) -> Vec<String> {
    let mut keys = Vec::new();
    while let Some(admitted) = engine.scheduler_mut().admit_next(now_ms) {
        keys.push(admitted.key.clone());
        engine.settle_lane(&admitted.key, admitted.token);
    }
    keys
}

#[test]
fn restoration_wakes_backed_off_container_metadata_doc_and_blob_lanes() {
    let mut db = open_db();
    seed_document_stub(&mut db, "documents", "local-note", "doc-note");
    replace_document_container_links(&mut db, "doc-note", &["ctr-inside"], NOW).unwrap();

    let mut engine = engine();
    let e403 = http_err(403);
    for lane in [
        SyncLaneKind::ContainerParent {
            parent_id: Some("ctr-inside".to_owned()),
        },
        SyncLaneKind::ContainerDocuments {
            container_id: "ctr-inside".to_owned(),
        },
        SyncLaneKind::MetadataDocumentSync {
            container_id: "ctr-inside".to_owned(),
            document_id: "meta-inside".to_owned(),
        },
        doc_lane("local-note", "doc-note"),
        blob_lane("local-note", "doc-note"),
    ] {
        put_in_backoff(&mut engine, lane, &e403);
    }

    engine.wake_restored_container_lanes(&restored_outcome("ctr-inside", Some("meta-inside")));

    let container_keys = drain_admitted_keys(&mut engine, NOW_MS + 100);
    assert!(container_keys.contains(&"struct:parent:ctr-inside".to_owned()));
    assert!(container_keys.contains(&"struct:docs:ctr-inside".to_owned()));
    assert!(container_keys.contains(&"meta:ctr-inside:meta-inside".to_owned()));
    assert!(!container_keys.contains(&"doc:doc-note".to_owned()));
    assert!(!container_keys.contains(&"blob:doc-note".to_owned()));

    engine.enqueue_document_lane_followups(
        &mut db,
        "documents",
        "ctr-inside",
        &["doc-note".to_owned()],
        true,
    );
    let doc_keys = drain_admitted_keys(&mut engine, NOW_MS + 100);
    assert!(doc_keys.contains(&"doc:doc-note".to_owned()));
    assert!(doc_keys.contains(&"blob:doc-note".to_owned()));
}

#[test]
fn restoration_wake_is_one_shot_and_preserves_exponential_backoff_if_still_failing() {
    let mut db = open_db();
    seed_document_stub(&mut db, "documents", "local-note", "doc-note");
    replace_document_container_links(&mut db, "doc-note", &["ctr-inside"], NOW).unwrap();

    let mut engine = engine();
    let e403 = http_err(403);
    put_in_backoff(&mut engine, doc_lane("local-note", "doc-note"), &e403);
    put_in_backoff(&mut engine, blob_lane("local-note", "doc-note"), &e403);

    engine.wake_restored_container_lanes(&restored_outcome("ctr-inside", None));
    engine.enqueue_document_lane_followups(&mut db, "documents", "ctr-inside", &[], true);

    for expected_key in ["doc:doc-note", "blob:doc-note"] {
        let admitted = engine.scheduler_mut().admit_next(NOW_MS + 100).unwrap();
        assert_eq!(admitted.key, expected_key);
        engine.settle_failed_lane(&admitted.key, admitted.token, NOW_MS + 100, &e403);
    }

    // Subsequent document-lane crawl without another restoration keeps escalated 4s backoff.
    engine.enqueue_document_lane_followups(&mut db, "documents", "ctr-inside", &[], true);
    assert_eq!(engine.scheduler_mut().admit_next(NOW_MS + 3_000), None);
    let retry = engine.scheduler_mut().admit_next(NOW_MS + 4_100).unwrap();
    assert_eq!(retry.key, "doc:doc-note");
}

/// The answer is from before the folder came back. Only the next one counts.
#[test]
fn a_lane_that_was_on_its_way_when_its_folder_came_back_asks_again_at_once() {
    let mut db = open_db();
    seed_document_stub(&mut db, "documents", "local-note", "doc-note");
    replace_document_container_links(&mut db, "doc-note", &["ctr-inside"], NOW).unwrap();
    let e403 = http_err(403);
    for kind in [
        SyncLaneKind::ContainerParent {
            parent_id: Some("ctr-inside".to_owned()),
        },
        SyncLaneKind::ContainerDocuments {
            container_id: "ctr-inside".to_owned(),
        },
        SyncLaneKind::MetadataDocumentSync {
            container_id: "ctr-inside".to_owned(),
            document_id: "meta-inside".to_owned(),
        },
        doc_lane("local-note", "doc-note"),
        blob_lane("local-note", "doc-note"),
    ] {
        let key = kind.key();
        let mut engine = engine();
        engine.scheduler_mut().request_immediate(kind, None);
        let first = engine.scheduler_mut().admit_next(NOW_MS).unwrap();
        engine.wake_restored_container_lanes(&restored_outcome("ctr-inside", None));
        engine.enqueue_document_lane_followups(&mut db, "documents", "ctr-inside", &[], true);
        engine.settle_failed_lane(&first.key, first.token, NOW_MS + 100, &e403);
        assert_eq!(
            engine.lane_errors().count(),
            0,
            "{key}: it is no error of now"
        );

        let second = engine.scheduler_mut().admit_next(NOW_MS + 100).unwrap();
        assert_eq!(second.key, key);
        engine.settle_failed_lane(&second.key, second.token, NOW_MS + 200, &e403);
        assert_eq!(engine.scheduler_mut().admit_next(NOW_MS + 300), None);
        assert_eq!(engine.lane_errors().count(), 1);

        // The failure from before the folder came back does not make this pause longer.
        let third = engine.scheduler_mut().admit_next(NOW_MS + 2_200).unwrap();
        assert_eq!(third.key, key);
        engine.settle_lane(&third.key, third.token);
        assert_eq!(engine.lane_errors().count(), 0);
    }
}

#[test]
fn failed_document_lane_crawl_preserves_restoration_marker_until_completion() {
    let mut db = open_db();
    seed_document_stub(&mut db, "documents", "local-note", "doc-note");
    replace_document_container_links(&mut db, "doc-note", &["ctr-inside"], NOW).unwrap();

    let mut engine = engine();
    put_in_backoff(
        &mut engine,
        doc_lane("local-note", "doc-note"),
        &http_err(403),
    );
    engine.wake_restored_container_lanes(&restored_outcome("ctr-inside", None));

    engine.enqueue_document_lane_followups(&mut db, "documents", "ctr-inside", &[], false);
    assert_eq!(engine.scheduler_mut().admit_next(NOW_MS + 100), None);

    engine.enqueue_document_lane_followups(&mut db, "documents", "ctr-inside", &[], true);
    let admitted = engine.scheduler_mut().admit_next(NOW_MS + 100).unwrap();
    assert_eq!(admitted.key, "doc:doc-note");
}

#[test]
fn non_restored_discovery_clears_backoff_only_for_access_loss_not_transient_or_keying() {
    let mut db = open_db();
    let cases = [
        ("l-403", "doc-403", http_err(403)),
        ("l-404", "doc-404", http_err(404)),
        ("l-503", "doc-503", http_err(503)),
        (
            "l-key",
            "doc-key",
            SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::Rollback,
                "manifest rollback",
            )),
        ),
    ];

    let mut engine = engine();
    let mut discovered = Vec::new();
    for (local, doc, err) in cases {
        seed_document_stub(&mut db, "documents", local, doc);
        put_in_backoff(&mut engine, doc_lane(local, doc), &err);
        discovered.push(doc.to_owned());
    }

    engine.enqueue_document_lane_followups(&mut db, "documents", "ctr-ordinary", &discovered, true);
    assert_eq!(
        drain_admitted_keys(&mut engine, NOW_MS + 100),
        vec!["doc:doc-403".to_owned(), "doc:doc-404".to_owned()]
    );
    assert_eq!(engine.scheduler_mut().admit_next(NOW_MS + 1_500), None);
}

#[test]
fn non_restored_discovery_preserves_backoff_for_non_access_and_stale_refusals() {
    let mut db = open_db();
    let mut engine = engine();
    let preserved = [
        (
            "l-del-ref",
            "doc-del-ref",
            SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::Equivocation,
                "refused the server's proof of a deletion: invalid signer",
            )),
        ),
        ("l-no-proof", "doc-no-proof", SyncError::MissingPurgeProof),
        (
            "l-2fa",
            "doc-2fa",
            http_err_with_code(403, Some("organization_two_factor_required")),
        ),
        (
            "l-anc",
            "doc-anc",
            http_err_with_code(403, Some("document_ancestor_repair_inaccessible")),
        ),
        (
            "l-ctr-404",
            "doc-ctr-404",
            http_err_with_code(404, Some("container_not_found")),
        ),
    ];

    let mut discovered = Vec::new();
    // A prior 403 leaves a sticky user-facing refusal when followed by a transient
    // 503 or transport drop, but the latest error is transient and must stay backed off.
    for (local, doc, followup) in [
        ("l-403-503", "doc-403-503", http_err(503)),
        (
            "l-403-net",
            "doc-403-net",
            SyncError::Port(PortError::Network("socket reset".to_owned())),
        ),
    ] {
        seed_document_stub(&mut db, "documents", local, doc);
        put_in_backoff(&mut engine, doc_lane(local, doc), &http_err(403));
        let admitted = engine.scheduler_mut().admit_next(NOW_MS + 2_100).unwrap();
        assert_eq!(admitted.key, format!("doc:{doc}"));
        engine.settle_failed_lane(&admitted.key, admitted.token, NOW_MS + 2_100, &followup);
        discovered.push(doc.to_owned());
    }

    for (local, doc, err) in preserved {
        seed_document_stub(&mut db, "documents", local, doc);
        put_in_backoff_at(&mut engine, doc_lane(local, doc), NOW_MS + 2_100, &err);
        discovered.push(doc.to_owned());
    }

    engine.enqueue_document_lane_followups(&mut db, "documents", "ctr-ordinary", &discovered, true);
    assert_eq!(
        drain_admitted_keys(&mut engine, NOW_MS + 2_500),
        Vec::<String>::new()
    );
}

#[test]
fn drop_container_lanes_prunes_restored_document_lane_marker() {
    let mut db = open_db();
    seed_document_stub(&mut db, "documents", "local-note", "doc-note");
    replace_document_container_links(&mut db, "doc-note", &["ctr-inside"], NOW).unwrap();

    let mut engine = engine();
    put_in_backoff(
        &mut engine,
        doc_lane("local-note", "doc-note"),
        &http_err(403),
    );
    engine.wake_restored_container_lanes(&restored_outcome("ctr-inside", None));
    engine.drop_container_lanes(&StringSet::from_iter(["ctr-inside".to_owned()]));

    engine.enqueue_document_lane_followups(&mut db, "documents", "ctr-inside", &[], true);
    assert_eq!(engine.scheduler_mut().admit_next(NOW_MS + 100), None);
}

#[test]
fn native_document_lane_keeps_restored_marker_until_a_page_is_applied() {
    let mut db = open_db();
    seed_container(&mut db, "ctr-inside", "org-1", None, true);
    seed_document_stub(&mut db, "documents", "local-note", "doc-note");
    replace_document_container_links(&mut db, "doc-note", &["ctr-inside"], NOW).unwrap();
    let tomb =
        record_container_tombstone(&mut db, "ctr-inside", TombstoneReason::Deleted, NOW).unwrap();

    let mut engine = engine();
    engine
        .set_session(SessionContext {
            user_id: "carol".to_owned(),
            token: "tok-carol".to_owned(),
            issued_at_ms: NOW_MS,
            login_ws_ticket: Some(LoginWsTicket {
                ticket: "ws-tkt-carol".to_owned(),
                issued_at_ms: NOW_MS,
            }),
        })
        .unwrap();
    engine.load_organization_pauses(StringSet::new(), StringMap::new());
    put_in_backoff(
        &mut engine,
        doc_lane("local-note", "doc-note"),
        &http_err(403),
    );
    engine.wake_restored_container_lanes(&restored_outcome("ctr-inside", None));
    engine.request_document_lane_crawl("ctr-inside".to_owned());

    let clock = FixedClock(NOW_MS + 100);
    let mut http = ScriptedHttp::new(vec![json_resp(
        200,
        &json!({
            "results": [{
                "laneId": "docs:ctr-inside",
                "page": {
                    "items": [],
                    "tombstones": [],
                    "hasMore": false,
                    "nextWatermark": null
                }
            }]
        }),
    )]);
    let mut ws = MockWs::new();
    let mut blobs = MemoryBlobStore::new();
    let mut rng = TestRng(0x41);
    let mut exec = RecordingExecutor {
        synced_docs: Vec::new(),
        synced_attachments: Vec::new(),
        fail_doc_id: None,
    };

    // Tombstoned crawl skips HTTP (`pages_fetched == 0`, `applied_pages == 0`),
    // so the restored wake marker must NOT be consumed and doc-note stays backed off.
    let mut deps = SyncEngineDeps {
        storage: &mut db,
        http: &mut http,
        ws: &mut ws,
        blob_store: &mut blobs,
        crypto: &PureRustBulkCrypto,
        clock: &clock,
        rng: &mut rng,
    };
    let report = engine.step(&mut deps, &mut exec, NOW).unwrap();
    assert_eq!(
        report.executed_lane_key.as_deref(),
        Some("struct:docs:ctr-inside")
    );
    assert_eq!(report.lane_succeeded, Some(true));
    assert_eq!(exec.synced_docs, Vec::<String>::new());
    assert_eq!(engine.scheduler_mut().admit_next(NOW_MS + 100), None);

    // Once the tombstone clears and a real page is applied, the preserved marker wakes doc-note.
    assert!(
        clear_container_tombstone_if_generation(deps.storage, "ctr-inside", tomb.generation)
            .unwrap()
    );
    engine.request_document_lane_crawl("ctr-inside".to_owned());
    let report = engine.step(&mut deps, &mut exec, NOW).unwrap();
    assert_eq!(
        report.executed_lane_key.as_deref(),
        Some("struct:docs:ctr-inside")
    );
    assert_eq!(report.lane_succeeded, Some(true));
    let report = engine.step(&mut deps, &mut exec, NOW).unwrap();
    assert_eq!(report.executed_lane_key.as_deref(), Some("doc:doc-note"));
    assert_eq!(report.lane_succeeded, Some(true));
    assert_eq!(exec.synced_docs, vec!["doc-note".to_owned()]);
}
