//! Unit tests for parked `document.placement` intent reconciliation vs
//! tombstones and pure dismissal when a peer moved the document elsewhere.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use tearleads_client::ports::{SqlQuery, StoragePort as _};
use tearleads_client::repos::document_runtime::IntentLinkOperation;
use tearleads_client::repos::documents::list_document_container_links;
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::LocalIntentLane;
use tearleads_client::repos::watermarks::ContainerSyncLane;
use tearleads_sqlite::NativeSqliteConnection;

use crate::editing::{RelinkDocumentInput, RelinkDocumentResult, relink_document};
use crate::sync::containers_docs::apply_document_lane_page;
use crate::sync::containers_types::DocumentLaneCrawlOutcome;
use crate::sync::containers_wire::ContainerDocumentTombstoneWire;
use crate::sync::executor_doc_adopt_tests::{
    NOW, apply_single_listed_doc, park_move_as_denied, relink_doc_move, setup_adopted_move,
    sorted_intent_targets,
};
use crate::test_support::TestRng;

fn dismiss_parked_relink(
    conn: &mut NativeSqliteConnection,
    local_id: &str,
    doc_id: &str,
) -> RelinkDocumentResult {
    let mut rng = TestRng(8);
    relink_document(
        conn,
        &mut rng,
        &RelinkDocumentInput {
            local_id: Some(local_id),
            document_id: Some(doc_id),
            target_container_id: None,
            source_container_id: None,
            add_container_ids: &[],
            remove_container_ids: &[],
            replace_linked_containers: false,
            now_iso: "2026-06-01T00:01:00.000Z",
        },
    )
    .unwrap()
}

#[test]
fn unreconciled_parked_move_keeps_targets_across_source_tombstone_and_cancels_cleanly() {
    let mut conn = setup_adopted_move("local-tomb-park", "doc-tomb-park", "intent-tomb-park");
    park_move_as_denied(&mut conn, "doc-tomb-park");
    let tomb = ContainerDocumentTombstoneWire {
        document_id: "doc-tomb-park".to_owned(),
        container_id: "drafts".to_owned(),
        updated_at: "2026-06-01T00:00:05.000Z".to_owned(),
    };
    let mut outcome = DocumentLaneCrawlOutcome::default();
    assert!(
        apply_document_lane_page(
            &mut conn,
            "drafts",
            &ContainerSyncLane::Documents("drafts".to_owned()),
            "documents",
            &[],
            &[tomb],
            None,
            None,
            NOW,
            &mut outcome,
        )
        .unwrap()
    );
    assert_eq!(
        sorted_intent_targets(&mut conn, "intent-tomb-park"),
        vec![
            (IntentLinkOperation::Link, "archive".to_owned()),
            (IntentLinkOperation::Unlink, "drafts".to_owned()),
        ]
    );
    let noop = dismiss_parked_relink(&mut conn, "local-tomb-park", "doc-tomb-park");
    assert!(!noop.changed);
    assert!(!noop.intent_enqueued);
    assert!(
        get_local_intent(
            &mut conn,
            LocalIntentLane::DocumentPlacement,
            "doc-tomb-park"
        )
        .unwrap()
        .is_some()
    );
    let reverted = relink_doc_move(
        &mut conn,
        "local-tomb-park",
        "doc-tomb-park",
        "archive",
        "drafts",
    );
    assert!(reverted.changed);
    assert!(!reverted.intent_enqueued);
    assert_eq!(
        list_document_container_links(&mut conn, "doc-tomb-park").unwrap(),
        vec!["drafts".to_owned()]
    );
    assert_eq!(
        get_local_intent(
            &mut conn,
            LocalIntentLane::DocumentPlacement,
            "doc-tomb-park"
        )
        .unwrap(),
        None
    );
}

#[test]
fn reconciled_parked_move_dismiss_preserves_peer_head_without_relinking_source() {
    let mut conn = setup_adopted_move("local-peer-head", "doc-peer-head", "intent-peer-head");
    park_move_as_denied(&mut conn, "doc-peer-head");
    apply_single_listed_doc(&mut conn, "other", "doc-peer-head", &["other"]);
    conn.exec(&SqlQuery {
        sql: r#"UPDATE "documents" SET effective_access_level = 'read' WHERE local_id = 'local-peer-head'"#
            .to_owned(),
        bindings: Vec::new(),
    })
    .unwrap();
    let dismissed = dismiss_parked_relink(&mut conn, "local-peer-head", "doc-peer-head");
    assert!(dismissed.changed);
    assert!(!dismissed.intent_enqueued);
    assert_eq!(dismissed.primary_container_id, "other");
    assert_eq!(dismissed.linked_container_ids, vec!["other".to_owned()]);
    assert_eq!(
        list_document_container_links(&mut conn, "doc-peer-head").unwrap(),
        vec!["other".to_owned()]
    );
    assert_eq!(
        get_local_intent(
            &mut conn,
            LocalIntentLane::DocumentPlacement,
            "doc-peer-head"
        )
        .unwrap(),
        None
    );
}
