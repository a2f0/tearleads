//! Unit tests for discovery-time adoption of locally-moved unsent documents,
//! document-lane preservation of optimistic local placement for replayable
//! `document.placement` intents, and canceling adoption-queued moves.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::document_runtime::{IntentLinkOperation, list_intent_link_targets};
use tearleads_client::repos::documents::{
    get_document, get_document_projection, list_document_container_links,
    record_document_create_target,
};
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentSyncStatus};
use tearleads_client::repos::watermarks::ContainerSyncLane;
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::StringMap;
use tearleads_sqlite::NativeSqliteConnection;

use crate::auth::derive_stable_document_id;
use crate::blobs::PureRustBulkCrypto;
use crate::editing::{RelinkDocumentInput, relink_document};
use crate::materializer::DocumentMaterializationInput;
use crate::sync::containers_docs::apply_document_lane_page;
use crate::sync::containers_types::DocumentLaneCrawlOutcome;
use crate::sync::containers_wire::{ContainerDocumentSummaryWire, SyncWatermarkWire};
use crate::sync::document_pull::{
    ApplyPulledPageInput, WriterKeyMap, judge_and_apply_pulled_document_page,
};
use crate::sync::document_sync_types::{DocumentSyncPullPageWire, DocumentSyncResponseWire};
use crate::sync::executor_doc_adopt_move::{
    AdoptedLinksSpec, BirthManifestMatch, apply_adopted_links_and_optional_move,
    classify_birth_manifest_match, resolve_local_move_target,
};
use crate::sync::projections_logs::RecoveredDocumentDeks;
use crate::sync::step_doc_pull_dek::ensure_verified_document_placeholder_projection;
use crate::test_support::{TestRng, seed_container, seed_document_stub};

pub(super) const NOW: &str = "2026-06-01T00:00:00.000Z";

pub(super) fn seed_projection(
    conn: &mut NativeSqliteConnection,
    local_id: &str,
    doc_id: Option<&str>,
    cid: &str,
) {
    conn.exec(&SqlQuery {
        sql: r#"INSERT OR REPLACE INTO "document_projection" (local_id, document_id, container_id, organization_id, document_kind, title, updated_at)
                VALUES (?1, ?2, ?3, 'org-1', 'note', 'Moved', ?4)"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text(local_id.to_owned()),
            doc_id.map_or(SqlValue::Null, |d| SqlValue::Text(d.to_owned())),
            SqlValue::Text(cid.to_owned()),
            SqlValue::Text(NOW.to_owned()),
        ],
    })
    .unwrap();
}

pub(super) fn setup_adopted_move(
    local_id: &str,
    doc_id: &str,
    intent_id: &str,
) -> NativeSqliteConnection {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut conn, 1_000).unwrap();
    for cid in ["drafts", "archive", "other"] {
        seed_container(&mut conn, cid, "org-1", Some("root"), false);
    }
    seed_document_stub(&mut conn, "documents", local_id, doc_id);
    seed_projection(&mut conn, local_id, None, "archive");
    apply_adopted_links_and_optional_move(
        &mut conn,
        &AdoptedLinksSpec {
            local_id,
            document_id: doc_id,
            org_id: "org-1",
            server_linked: &["drafts".to_owned()],
            local_move_target: Some("archive"),
            move_intent_id: intent_id,
            now_iso: NOW,
        },
    )
    .unwrap();
    conn
}

pub(super) fn apply_single_listed_doc_with_wm(
    conn: &mut NativeSqliteConnection,
    lane_cid: &str,
    doc_id: &str,
    links: &[&str],
    next_wm: Option<&SyncWatermarkWire>,
    settle_rev: Option<&str>,
) -> DocumentLaneCrawlOutcome {
    let mut outcome = DocumentLaneCrawlOutcome::default();
    let item = ContainerDocumentSummaryWire {
        id: doc_id.to_owned(),
        linked_container_ids: links.iter().map(|s| (*s).to_owned()).collect(),
        current_access_epoch: 1,
        current_access_state_hash: "mh-1".to_owned(),
        effective_access_level: "admin".to_owned(),
        update_count: 1,
        created_at: NOW.to_owned(),
        updated_at: NOW.to_owned(),
    };
    let applied = apply_document_lane_page(
        conn,
        lane_cid,
        &ContainerSyncLane::Documents(lane_cid.to_owned()),
        "documents",
        &[item],
        &[],
        next_wm,
        settle_rev,
        NOW,
        &mut outcome,
    )
    .unwrap();
    assert!(applied);
    outcome
}

pub(super) fn apply_single_listed_doc(
    conn: &mut NativeSqliteConnection,
    lane_cid: &str,
    doc_id: &str,
    links: &[&str],
) {
    let _ = apply_single_listed_doc_with_wm(conn, lane_cid, doc_id, links, None, None);
}

pub(super) fn setup_unsent_moved_doc(
    local_id: &str,
    prior_targets: &[&str],
) -> (NativeSqliteConnection, String) {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut conn, 1_000).unwrap();
    seed_container(&mut conn, "drafts", "org-1", Some("root"), false);
    seed_container(&mut conn, "archive", "org-1", Some("root"), false);
    let server_id = derive_stable_document_id(local_id);
    conn.exec(&SqlQuery {
        sql: r#"INSERT INTO "documents" (app_kind, local_id, effective_access_level, updated_at)
                VALUES ('documents', ?1, 'admin', ?2)"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text(local_id.to_owned()),
            SqlValue::Text(NOW.to_owned()),
        ],
    })
    .unwrap();
    seed_projection(&mut conn, local_id, None, "archive");
    for target in prior_targets {
        record_document_create_target(&mut conn, "documents", local_id, target).unwrap();
    }
    (conn, server_id)
}

#[test]
fn discovery_adoption_queues_move_and_protects_local_placement_from_stale_lane() {
    let local_id = "local-moved-before-discovery";
    // Simulate a retry having already recorded Archive alongside the prior Drafts target.
    let (mut conn, server_id) = setup_unsent_moved_doc(local_id, &["drafts", "archive"]);

    // A peer linked the committed document into Archive while it still sat in Drafts.
    apply_single_listed_doc(&mut conn, "archive", &server_id, &["drafts", "archive"]);
    assert_eq!(
        list_document_container_links(&mut conn, &server_id).unwrap(),
        vec!["archive".to_owned()]
    );
    let intent = get_local_intent(&mut conn, LocalIntentLane::DocumentPlacement, &server_id)
        .unwrap()
        .unwrap();
    assert_eq!(intent.target_container_id, "archive");
    assert_eq!(intent.source_container_id.as_deref(), Some("drafts"));
    assert_eq!(intent.sync_status, LocalIntentSyncStatus::Pending);

    // A stale Drafts listing arriving before the placement move replays must not
    // overwrite either document_container_projection or document_projection.container_id.
    apply_single_listed_doc(&mut conn, "drafts", &server_id, &["drafts"]);
    assert_eq!(
        list_document_container_links(&mut conn, &server_id).unwrap(),
        vec!["archive".to_owned()]
    );
    let proj = get_document_projection(&mut conn, local_id)
        .unwrap()
        .unwrap();
    assert_eq!(proj.container_id.as_deref(), Some("archive"));
}

#[test]
fn denied_placement_intent_does_not_freeze_subsequent_peer_listings() {
    let mut conn = setup_adopted_move("local-denied", "doc-denied", "intent-denied");
    conn.exec(&SqlQuery {
        sql: r#"UPDATE "local_intents"
                SET sync_status = 'denied', failure_code = 'write_access_denied', last_error = 'denied'
                WHERE subject_id = 'doc-denied'"#
            .to_owned(),
        bindings: Vec::new(),
    })
    .unwrap();

    apply_single_listed_doc(&mut conn, "other", "doc-denied", &["other"]);
    assert_eq!(
        list_document_container_links(&mut conn, "doc-denied").unwrap(),
        vec!["other".to_owned()]
    );
    let proj = get_document_projection(&mut conn, "local-denied")
        .unwrap()
        .unwrap();
    assert_eq!(proj.container_id.as_deref(), Some("other"));
}

#[test]
fn canceling_adoption_queued_move_deletes_non_replace_intent() {
    let mut conn = setup_adopted_move("local-cancel", "doc-cancel", "intent-cancel");
    assert!(
        get_local_intent(&mut conn, LocalIntentLane::DocumentPlacement, "doc-cancel")
            .unwrap()
            .is_some()
    );

    let mut rng = TestRng(7);
    let reverted = relink_document(
        &mut conn,
        &mut rng,
        &RelinkDocumentInput {
            local_id: Some("local-cancel"),
            document_id: Some("doc-cancel"),
            target_container_id: Some("drafts"),
            source_container_id: None,
            add_container_ids: &["drafts".to_owned()],
            remove_container_ids: &["archive".to_owned()],
            replace_linked_containers: false,
            now_iso: "2026-06-01T00:01:00.000Z",
        },
    )
    .unwrap();
    assert!(reverted.changed);
    assert!(!reverted.intent_enqueued);
    assert_eq!(reverted.primary_container_id, "drafts");
    assert_eq!(
        get_local_intent(&mut conn, LocalIntentLane::DocumentPlacement, "doc-cancel").unwrap(),
        None
    );
}

#[test]
fn classify_birth_manifest_distinguishes_current_prior_and_foreign_targets() {
    let proj = json!({
        "documentManifest": {
            "state": { "epoch": 2, "organizationId": "org-1", "linkedContainerIds": ["drafts"] }
        },
        "documentManifestHistory": [{
            "event": { "event": { "eventType": "document.create", "signerUserId": "alice" } },
            "state": { "epoch": 1, "organizationId": "org-1", "linkedContainerIds": ["drafts"] }
        }]
    });
    let drafts = vec!["drafts".to_owned()];
    let cases = [
        (
            "org-1",
            "drafts",
            vec![],
            "alice",
            BirthManifestMatch::CurrentTarget {
                birth_linked_ids: drafts.clone(),
            },
        ),
        (
            "org-1",
            "archive",
            vec!["drafts".to_owned(), "archive".to_owned()],
            "alice",
            BirthManifestMatch::PriorAttemptedTarget {
                birth_linked_ids: drafts,
            },
        ),
        (
            "org-1",
            "archive",
            vec![],
            "alice",
            BirthManifestMatch::Foreign,
        ),
        (
            "org-1",
            "archive",
            vec!["other".to_owned()],
            "alice",
            BirthManifestMatch::Foreign,
        ),
        (
            "org-1",
            "archive",
            vec!["drafts".to_owned()],
            "bob",
            BirthManifestMatch::Foreign,
        ),
        (
            "org-2",
            "archive",
            vec!["drafts".to_owned()],
            "alice",
            BirthManifestMatch::Foreign,
        ),
    ];
    for (org, cid, prior, signer, expected) in cases {
        assert_eq!(
            classify_birth_manifest_match(&proj, org, cid, &prior, signer),
            expected
        );
    }
}

#[test]
fn apply_adopted_links_queues_document_move_when_local_target_differs() {
    let mut conn = setup_adopted_move("local-1", "doc-1", "intent-1");
    assert_eq!(
        list_document_container_links(&mut conn, "doc-1").unwrap(),
        vec!["archive".to_owned()]
    );
    let proj = get_document_projection(&mut conn, "local-1")
        .unwrap()
        .unwrap();
    assert_eq!(proj.document_id.as_deref(), Some("doc-1"));
    assert_eq!(proj.container_id.as_deref(), Some("archive"));

    let intent = get_local_intent(&mut conn, LocalIntentLane::DocumentPlacement, "doc-1")
        .unwrap()
        .unwrap();
    assert_eq!(intent.intent_type, "document.move");
    assert_eq!(intent.target_container_id, "archive");
    assert_eq!(intent.source_container_id.as_deref(), Some("drafts"));
    assert!(!intent.replace_linked_containers);
    assert_eq!(intent.sync_status, LocalIntentSyncStatus::Pending);

    let targets = list_intent_link_targets(&mut conn, std::slice::from_ref(&intent.id)).unwrap();
    let pairs: Vec<(IntentLinkOperation, String)> = targets
        .get(&intent.id)
        .unwrap()
        .iter()
        .map(|t| (t.operation, t.container_id.clone()))
        .collect();
    assert_eq!(
        pairs,
        vec![
            (IntentLinkOperation::Link, "archive".to_owned()),
            (IntentLinkOperation::Unlink, "drafts".to_owned()),
        ]
    );
}

#[test]
fn resolve_local_move_target_detects_inflight_prior_and_return_to_birth() {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut conn, 1_000).unwrap();
    let birth = vec!["drafts".to_owned()];
    seed_projection(&mut conn, "local-1", None, "archive");
    assert_eq!(
        resolve_local_move_target(&mut conn, "local-1", "drafts", &birth, false).unwrap(),
        Some("archive".to_owned())
    );
    assert_eq!(
        resolve_local_move_target(&mut conn, "local-1", "archive", &birth, true).unwrap(),
        Some("archive".to_owned())
    );
    assert_eq!(
        resolve_local_move_target(&mut conn, "local-1", "archive", &birth, false).unwrap(),
        None
    );
    // Moving back to the birth folder during a retry targeting Archive must not queue a move.
    seed_projection(&mut conn, "local-1", None, "drafts");
    assert_eq!(
        resolve_local_move_target(&mut conn, "local-1", "archive", &birth, true).unwrap(),
        None
    );
}

#[test]
fn prior_target_discovery_adopts_moved_unsent_doc_without_shell_row() {
    let local_id = "local-moved-before-drafts-listing";
    let (mut conn, server_id) = setup_unsent_moved_doc(local_id, &["drafts"]);

    // Listing Drafts while the unsent doc already lives in Archive must adopt local_id
    // in place rather than inserting a duplicate shell row with local_id == server_id.
    apply_single_listed_doc(&mut conn, "drafts", &server_id, &["drafts"]);
    assert_eq!(
        get_document(&mut conn, "documents", &server_id).unwrap(),
        None
    );
    assert_eq!(
        get_document(&mut conn, "documents", local_id)
            .unwrap()
            .and_then(|d| d.document_id)
            .as_deref(),
        Some(server_id.as_str())
    );
    assert_eq!(
        get_document_projection(&mut conn, local_id)
            .unwrap()
            .and_then(|p| p.container_id)
            .as_deref(),
        Some("archive")
    );
    let intent = get_local_intent(&mut conn, LocalIntentLane::DocumentPlacement, &server_id)
        .unwrap()
        .unwrap();
    assert_eq!(intent.target_container_id, "archive");
    assert_eq!(intent.source_container_id.as_deref(), Some("drafts"));
}

#[test]
fn superseded_discovery_shell_is_not_resurrected_by_pull_or_placeholder() {
    let mut conn = setup_adopted_move("local-real", "doc-real", "intent-real");
    let proj_json = json!({
        "documentManifest": {
            "state": { "organizationId": "org-1", "linkedContainerIds": ["archive"] }
        }
    });
    assert!(
        !ensure_verified_document_placeholder_projection(
            &mut conn,
            "documents",
            "doc-real",
            "doc-real",
            &proj_json,
            NOW,
        )
        .unwrap()
    );
    assert!(
        get_document_projection(&mut conn, "doc-real")
            .unwrap()
            .is_none()
    );

    let deks = RecoveredDocumentDeks::default();
    let writers = WriterKeyMap::new();
    let auths = StringMap::new();
    let mat = DocumentMaterializationInput {
        local_id: "doc-real",
        document_id: Some("doc-real"),
        container_id: Some("archive"),
        organization_id: Some("org-1"),
        icon: None,
        updated_at: NOW,
    };
    let response = DocumentSyncResponseWire {
        document_id: "doc-real".to_owned(),
        accepted_outgoing_update_ids: Vec::new(),
        commit_lsn: None,
        commit_lsn_tracked: false,
        content_key_bundles: Vec::new(),
        pull_page: DocumentSyncPullPageWire {
            has_more: false,
            next_cursor: None,
            through_update_count: 0,
            through_update_id: None,
        },
        updates: Vec::new(),
    };
    let out = judge_and_apply_pulled_document_page(
        &mut conn,
        &PureRustBulkCrypto,
        &response,
        &ApplyPulledPageInput {
            app_kind: "documents",
            local_id: "doc-real",
            organization_id: "org-1",
            own_peer_id: 1,
            deks: &deks,
            writer_public_keys: &writers,
            document_authorizations: &auths,
            is_first_page: true,
            sent_processed_cursor: None,
            rebuild_budget_bytes: None,
            projection_metadata: Some(&mat),
            now_iso: NOW,
        },
    )
    .unwrap();
    assert!(!out.has_more);
    assert_eq!(
        get_document(&mut conn, "documents", "doc-real").unwrap(),
        None
    );
    assert!(
        get_document_projection(&mut conn, "doc-real")
            .unwrap()
            .is_none()
    );
}
