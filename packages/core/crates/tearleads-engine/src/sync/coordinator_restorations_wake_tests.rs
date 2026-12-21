//! Unit tests for waking backed-off container, metadata, document, and
//! attachment lanes after verified container restoration and access-loss
//! document discovery, while preserving anti-loop backoff invariants.

#![allow(clippy::unwrap_used)]

use tearleads_client::repos::documents::replace_document_container_links;
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
use tearleads_sqlite::NativeSqliteConnection;

use crate::sync::SyncError;
use crate::sync::containers_types::ParentLaneCrawlOutcome;
use crate::sync::coordinator::{SyncEngine, SyncEngineConfig};
use crate::sync::coordinator_lanes::SyncLaneKind;
use crate::test_support::seed_document_stub;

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
    SyncError::HttpStatus {
        status,
        code: None,
        message: format!("HTTP {status}"),
        body: None,
        retry_after_ms: None,
    }
}

fn put_in_backoff(engine: &mut SyncEngine, kind: SyncLaneKind, err: &SyncError) {
    let key = kind.key();
    engine.scheduler_mut().request_immediate(kind, None);
    let admitted = engine.scheduler_mut().admit_next(NOW_MS).unwrap();
    assert_eq!(admitted.key, key);
    engine.settle_failed_lane(&admitted.key, admitted.token, NOW_MS, err);
    assert_eq!(engine.scheduler_mut().admit_next(NOW_MS + 500), None);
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
