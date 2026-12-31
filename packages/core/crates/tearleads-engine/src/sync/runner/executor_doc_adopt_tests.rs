//! Unit tests for discovery-time adoption of locally-moved unsent documents,
//! document-lane preservation of optimistic local placement for replayable
//! `document.placement` intents, and canceling adoption-queued moves.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::document_runtime::{IntentLinkOperation, list_intent_link_targets};
use tearleads_client::repos::documents::{
    get_document, get_document_projection, list_document_container_links,
    list_document_create_targets, record_document_create_target,
};
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentSyncStatus};
use tearleads_client::repos::watermarks::{
    ContainerSyncLane, get_container_sync_watermark, list_owed_document_lane_containers,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_sqlite::NativeSqliteConnection;

use crate::auth::derive_stable_document_id;
use crate::editing::{RelinkDocumentInput, relink_document};
use crate::sync::containers_wire::{ContainerDocumentSummaryWire, SyncWatermarkWire};
use crate::sync::crawl::containers_docs::{DocumentLanePageApplyInput, apply_document_lane_page};
use crate::sync::crawl::containers_types::DocumentLaneCrawlOutcome;
use crate::sync::crawl::listed_epoch_tests::read_listed_head;
use crate::sync::ids::ContainerId;
use crate::sync::runner::executor_doc_adopt_move::{
    AdoptedLinksSpec, BirthManifestMatch, apply_adopted_links_and_optional_move,
    classify_birth_manifest_match, resolve_local_move_target,
};
use crate::test_support::{TestRng, seed_container, seed_document_stub};

pub(in crate::sync) const NOW: &str = "2026-06-01T00:00:00.000Z";

pub(in crate::sync) fn seed_projection(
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

pub(in crate::sync) fn setup_adopted_move_with_links(
    local_id: &str,
    doc_id: &str,
    intent_id: &str,
    server_linked: &[&str],
) -> NativeSqliteConnection {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut conn, 1_000).unwrap();
    for cid in ["drafts", "archive", "other", "shared"] {
        seed_container(&mut conn, cid, "org-1", Some("root"), false);
    }
    seed_document_stub(&mut conn, "documents", local_id, doc_id);
    seed_projection(&mut conn, local_id, None, "archive");
    let server_vec: Vec<String> = server_linked.iter().map(|s| (*s).to_owned()).collect();
    apply_adopted_links_and_optional_move(
        &mut conn,
        &AdoptedLinksSpec {
            local_id,
            document_id: doc_id,
            org_id: "org-1",
            birth_linked: &["drafts".to_owned()],
            server_linked: &server_vec,
            local_move_target: Some("archive"),
            move_intent_id: intent_id,
            now_iso: NOW,
        },
    )
    .unwrap();
    conn
}

pub(in crate::sync) fn setup_adopted_move(
    local_id: &str,
    doc_id: &str,
    intent_id: &str,
) -> NativeSqliteConnection {
    setup_adopted_move_with_links(local_id, doc_id, intent_id, &["drafts"])
}

pub(in crate::sync) fn sorted_intent_targets(
    conn: &mut NativeSqliteConnection,
    intent_id: &str,
) -> Vec<(IntentLinkOperation, String)> {
    let mut pairs: Vec<(IntentLinkOperation, String)> =
        list_intent_link_targets(conn, &[intent_id.to_owned()])
            .unwrap()
            .remove(intent_id)
            .unwrap_or_default()
            .into_iter()
            .map(|t| (t.operation, t.container_id))
            .collect();
    pairs.sort_by(|a, b| a.1.cmp(&b.1));
    pairs
}

pub(in crate::sync) fn apply_single_listed_doc_into_outcome(
    conn: &mut NativeSqliteConnection,
    lane_cid: &str,
    doc_id: &str,
    links: &[&str],
    next_wm: Option<&SyncWatermarkWire>,
    settle_rev: Option<&str>,
    outcome: &mut DocumentLaneCrawlOutcome,
) {
    let item = ContainerDocumentSummaryWire {
        id: doc_id.to_owned(),
        linked_container_ids: links.iter().map(|s| (*s).to_owned()).collect(),
        current_access_epoch: 1,
        current_access_state_hash: "mh-1".to_owned(),
        effective_access_level: "admin".to_owned(),
        update_count: 1,
        has_missing_blob_bytes: false,
        created_at: NOW.to_owned(),
        updated_at: NOW.to_owned(),
    };
    let lane = ContainerSyncLane::Documents(lane_cid.to_owned());
    let applied = apply_document_lane_page(
        conn,
        &mut TestRng(7),
        &DocumentLanePageApplyInput {
            container_id: ContainerId::new(lane_cid),
            lane_key: &lane,
            app_kind: "documents",
            items: &[item],
            tombstones: &[],
            next_watermark: next_wm,
            settle_revision: settle_rev,
            now_iso: NOW,
        },
        outcome,
    )
    .unwrap();
    assert!(applied);
}

pub(in crate::sync) fn apply_single_listed_doc_with_wm(
    conn: &mut NativeSqliteConnection,
    lane_cid: &str,
    doc_id: &str,
    links: &[&str],
    next_wm: Option<&SyncWatermarkWire>,
    settle_rev: Option<&str>,
) -> DocumentLaneCrawlOutcome {
    let mut outcome = DocumentLaneCrawlOutcome::default();
    apply_single_listed_doc_into_outcome(
        conn,
        lane_cid,
        doc_id,
        links,
        next_wm,
        settle_rev,
        &mut outcome,
    );
    outcome
}

pub(in crate::sync) fn apply_single_listed_doc(
    conn: &mut NativeSqliteConnection,
    lane_cid: &str,
    doc_id: &str,
    links: &[&str],
) {
    let _ = apply_single_listed_doc_with_wm(conn, lane_cid, doc_id, links, None, None);
}

pub(in crate::sync) fn setup_unsent_moved_doc(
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
fn verified_adoption_queues_move_and_protects_local_placement_from_stale_lane() {
    let (local_id, server_id) = ("local-moved-before-retry", "doc-moved-before-retry");
    // A peer linked the committed document into Archive while it still sat in Drafts.
    let links = ["drafts", "archive"];
    let mut conn = setup_adopted_move_with_links(local_id, server_id, "intent-kept", &links);
    assert_eq!(
        list_document_container_links(&mut conn, server_id).unwrap(),
        vec!["archive".to_owned()]
    );
    let intent = get_local_intent(&mut conn, LocalIntentLane::DocumentPlacement, server_id)
        .unwrap()
        .unwrap();
    assert_eq!(intent.target_container_id, "archive");
    assert_eq!(intent.source_container_id.as_deref(), Some("drafts"));
    assert_eq!(intent.sync_status, LocalIntentSyncStatus::Pending);
    assert_eq!(
        sorted_intent_targets(&mut conn, &intent.id),
        vec![
            (IntentLinkOperation::Keep, "archive".to_owned()),
            (IntentLinkOperation::Unlink, "drafts".to_owned()),
        ]
    );

    // A stale Drafts listing arriving before the placement move replays must not
    // overwrite either document_container_projection or document_projection.container_id.
    apply_single_listed_doc(&mut conn, "drafts", server_id, &["drafts"]);
    assert_eq!(
        list_document_container_links(&mut conn, server_id).unwrap(),
        vec!["archive".to_owned()]
    );
    let proj = get_document_projection(&mut conn, local_id)
        .unwrap()
        .unwrap();
    assert_eq!(proj.container_id.as_deref(), Some("archive"));
}

pub(in crate::sync) fn park_move_as_denied(conn: &mut NativeSqliteConnection, doc_id: &str) {
    conn.exec(&SqlQuery {
        sql: r#"UPDATE "local_intents"
                SET sync_status = 'denied', failure_code = 'write_access_denied', last_error = 'denied'
                WHERE subject_id = ?1"#
            .to_owned(),
        bindings: vec![SqlValue::Text(doc_id.to_owned())],
    })
    .unwrap();
}

pub(in crate::sync) fn relink_doc_move(
    conn: &mut NativeSqliteConnection,
    local_id: &str,
    doc_id: &str,
    from_cid: &str,
    to_cid: &str,
) -> crate::editing::RelinkDocumentResult {
    let mut rng = TestRng(7);
    relink_document(
        conn,
        &mut rng,
        &RelinkDocumentInput {
            local_id: Some(local_id),
            document_id: Some(doc_id),
            target_container_id: Some(to_cid),
            source_container_id: None,
            add_container_ids: &[to_cid.to_owned()],
            remove_container_ids: &[from_cid.to_owned()],
            replace_linked_containers: false,
            now_iso: "2026-06-01T00:01:00.000Z",
        },
    )
    .unwrap()
}

#[test]
fn denied_placement_intent_does_not_freeze_subsequent_peer_listings() {
    let mut conn = setup_adopted_move("local-denied", "doc-denied", "intent-denied");
    park_move_as_denied(&mut conn, "doc-denied");

    read_listed_head(&mut conn, "other", "doc-denied", &["other"]);
    assert_eq!(
        list_document_container_links(&mut conn, "doc-denied").unwrap(),
        vec!["other".to_owned()]
    );
    let proj = get_document_projection(&mut conn, "local-denied")
        .unwrap()
        .unwrap();
    assert_eq!(proj.container_id.as_deref(), Some("other"));

    // The head cleared the parked intent's stale targets so a subsequent move
    // (other -> drafts) must NOT re-link the previously refused "archive" folder.
    let moved = relink_doc_move(&mut conn, "local-denied", "doc-denied", "other", "drafts");
    assert!(moved.intent_enqueued);
    let next = get_local_intent(&mut conn, LocalIntentLane::DocumentPlacement, "doc-denied")
        .unwrap()
        .unwrap();
    assert_eq!(
        sorted_intent_targets(&mut conn, &next.id),
        vec![
            (IntentLinkOperation::Link, "drafts".to_owned()),
            (IntentLinkOperation::Unlink, "other".to_owned()),
        ]
    );
}

#[test]
fn moving_back_an_adoption_queued_move_undoes_what_the_server_may_have() {
    let mut conn = setup_adopted_move("local-cancel", "doc-cancel", "intent-cancel");
    let lane = LocalIntentLane::DocumentPlacement;
    let load = |db: &mut _| get_local_intent(db, lane, "doc-cancel").unwrap();
    assert!(load(&mut conn).is_some());
    let reverted = relink_doc_move(&mut conn, "local-cancel", "doc-cancel", "archive", "drafts");
    assert!(reverted.changed && reverted.intent_enqueued);
    assert_eq!(reverted.primary_container_id, "drafts");
    let back = load(&mut conn).unwrap();
    let expected = [
        (IntentLinkOperation::Undo, "archive".to_owned()),
        (IntentLinkOperation::Keep, "drafts".to_owned()),
    ];
    assert_eq!(sorted_intent_targets(&mut conn, &back.id), expected);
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
fn a_listing_leaves_a_pending_create_to_its_retry_and_stays_owed() {
    // The listing is unsigned: whichever folder it names, it binds no server id, and it
    // makes no second copy of the note (a row with local_id == server_id) either.
    for (targets, listed) in [
        (&[][..], "archive"),
        (&["archive"][..], "archive"),
        (&["drafts"][..], "drafts"),
    ] {
        let local_id = "local-awaiting-its-create";
        let (mut conn, server_id) = setup_unsent_moved_doc(local_id, targets);
        let outcome = apply_single_listed_doc_with_wm(
            &mut conn,
            listed,
            &server_id,
            &[listed],
            Some(&SyncWatermarkWire {
                id: server_id.clone(),
                updated_at: NOW.to_owned(),
            }),
            None,
        );
        let copy = get_document(&mut conn, "documents", &server_id).unwrap();
        assert_eq!(copy, None);
        let note = get_document(&mut conn, "documents", local_id).unwrap();
        assert_eq!(note.unwrap().document_id, None, "{targets:?}");
        let proj = get_document_projection(&mut conn, local_id).unwrap();
        assert_eq!(proj.unwrap().container_id.as_deref(), Some("archive"));
        assert_eq!(
            list_document_create_targets(&mut conn, "documents", local_id).unwrap(),
            targets
        );
        assert!(outcome.wake_local_intents, "the create is sent again");

        // The folder is read again later, with what others have changed by then.
        let lane = ContainerSyncLane::Documents(listed.to_owned());
        let watermark = get_container_sync_watermark(&mut conn, &lane).unwrap();
        assert_eq!(watermark, None);
        let owed = list_owed_document_lane_containers(&mut conn).unwrap();
        assert_eq!(owed, vec![listed.to_owned()]);
    }
}
