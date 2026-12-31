//! Unit tests for parked `document.placement` intent reconciliation vs
//! tombstones and pure dismissal when a peer moved the document elsewhere.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::checkpoints::{
    DocumentPurgeCheckpoint, record_document_purge_checkpoint,
};
use tearleads_client::repos::container_access::recompute_documents_effective_access_for_server_ids;
use tearleads_client::repos::document_discovery::find_document_listing_revalidation;
use tearleads_client::repos::document_runtime::IntentLinkOperation;
use tearleads_client::repos::documents::{
    DocumentSyncFailure, get_document, get_document_projection, list_document_container_links,
    list_document_create_targets, set_document_sync_failure,
};
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, PLACEMENT_RECONCILED_HOLD_KIND,
};
use tearleads_client::repos::tombstone_holds::list_shown_document_container_links;
use tearleads_client::repos::watermarks::ContainerSyncLane;
use tearleads_sqlite::NativeSqliteConnection;

use crate::editing::cancelled_moves::is_cancelled;
use crate::editing::{EditingError, RelinkDocumentInput, RelinkDocumentResult, relink_document};
use crate::sync::containers_wire::ContainerDocumentTombstoneWire;
use crate::sync::crawl::containers_docs::{DocumentLanePageApplyInput, apply_document_lane_page};
use crate::sync::crawl::containers_types::DocumentLaneCrawlOutcome;
use crate::sync::crawl::listed_epoch_tests::read_listed_head;
use crate::sync::crawl::listing_reads::owe_first_document_read;
use crate::sync::ids::ContainerId;
use crate::sync::runner::executor_doc_adopt_cleanup::{
    free_note_from_document, is_foreign_document_create_failure,
};
use crate::sync::runner::executor_doc_adopt_tests::{
    NOW, apply_single_listed_doc, apply_single_listed_doc_with_wm, park_move_as_denied,
    setup_adopted_move, setup_adopted_move_with_links, setup_unsent_moved_doc,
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
    let lane = ContainerSyncLane::Documents("drafts".to_owned());
    assert!(
        apply_document_lane_page(
            &mut conn,
            &mut TestRng(7),
            &DocumentLanePageApplyInput {
                container_id: ContainerId::new("drafts"),
                lane_key: &lane,
                app_kind: "documents",
                items: &[],
                tombstones: &[tomb],
                next_watermark: None,
                settle_revision: None,
                now_iso: NOW,
            },
            &mut outcome,
        )
        .unwrap()
    );
    // The note stays where the user put it, and owes a read that settles the move. One
    // that is on its way already may do so without an answer to the tombstone.
    assert_eq!(outcome.discovered_document_ids, ["doc-tomb-park"]);
    assert_eq!(outcome.unplaced_document_ids, ["doc-tomb-park"]);
    assert_eq!(
        list_shown_document_container_links(&mut conn, "doc-tomb-park").unwrap(),
        ["archive"]
    );
    assert_eq!(
        sorted_intent_targets(&mut conn, "intent-tomb-park"),
        vec![
            (IntentLinkOperation::Link, "archive".to_owned()),
            (IntentLinkOperation::Unlink, "drafts".to_owned()),
        ]
    );
    // Re-selecting the optimistic folder (UI no-op relink) must NOT delete an unreconciled parked move.
    let mut rng = TestRng(10);
    let noop = relink_document(
        &mut conn,
        &mut rng,
        &RelinkDocumentInput {
            local_id: Some("local-tomb-park"),
            document_id: Some("doc-tomb-park"),
            target_container_id: Some("archive"),
            source_container_id: None,
            add_container_ids: &["archive".to_owned()],
            remove_container_ids: &[],
            replace_linked_containers: false,
            now_iso: "2026-06-01T00:01:00.000Z",
        },
    )
    .unwrap();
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
    // Explicit pure cancel inverts the intent's targets cleanly, restoring ["drafts"].
    let reverted = dismiss_parked_relink(&mut conn, "local-tomb-park", "doc-tomb-park");
    assert!(reverted.changed);
    assert!(reverted.intent_enqueued);
    assert_eq!(reverted.primary_container_id, "drafts");
    assert_eq!(
        list_document_container_links(&mut conn, "doc-tomb-park").unwrap(),
        vec!["drafts".to_owned()]
    );
    assert_waits_for_a_read(&mut conn, "doc-tomb-park");
}

/// The server may have made a cancelled move, so it stays until a read tells.
fn assert_waits_for_a_read(conn: &mut impl StoragePort, document_id: &str) {
    let intent = get_local_intent(conn, LocalIntentLane::DocumentPlacement, document_id).unwrap();
    assert!(intent.is_some_and(|intent| is_cancelled(&intent)));
}

#[test]
fn reconciled_parked_move_dismiss_preserves_peer_head_without_relinking_source() {
    let mut conn = setup_adopted_move("local-peer-head", "doc-peer-head", "intent-peer-head");
    park_move_as_denied(&mut conn, "doc-peer-head");
    read_listed_head(&mut conn, "other", "doc-peer-head", &["other"]);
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

fn set_container_access(conn: &mut NativeSqliteConnection, cid: &str, level: &str) {
    conn.exec(&SqlQuery {
        sql: r#"UPDATE "containers" SET effective_access_level = ?1 WHERE id = ?2"#.to_owned(),
        bindings: vec![
            SqlValue::Text(level.to_owned()),
            SqlValue::Text(cid.to_owned()),
        ],
    })
    .unwrap();
}

#[test]
fn reconciled_parked_move_recomputes_access_from_head_not_source_or_target() {
    // Case 1: source drafts=write, target archive=admin, reconciled head other=read.
    // Recomputing effective access must yield "read" (not inherit "write" from drafts).
    let mut conn = setup_adopted_move("local-acc-1", "doc-acc-1", "intent-acc-1");
    set_container_access(&mut conn, "drafts", "write");
    set_container_access(&mut conn, "archive", "admin");
    set_container_access(&mut conn, "other", "read");
    park_move_as_denied(&mut conn, "doc-acc-1");
    read_listed_head(&mut conn, "other", "doc-acc-1", &["other"]);
    let intent = get_local_intent(&mut conn, LocalIntentLane::DocumentPlacement, "doc-acc-1")
        .unwrap()
        .unwrap();
    assert!(matches!(
        intent.hold,
        LocalIntentHold::Held { ref kind, .. } if kind == PLACEMENT_RECONCILED_HOLD_KIND
    ));
    let _ = recompute_documents_effective_access_for_server_ids(&mut conn, &["doc-acc-1"]).unwrap();
    assert_eq!(
        get_document(&mut conn, "documents", "local-acc-1")
            .unwrap()
            .unwrap()
            .effective_access_level,
        "read"
    );

    // Case 2: partial link succeeded (archive=admin) while unlink of drafts=read was refused.
    // Reconciled head [drafts, archive] must yield "admin" (not ignore target archive).
    let mut conn2 = setup_adopted_move("local-acc-2", "doc-acc-2", "intent-acc-2");
    set_container_access(&mut conn2, "drafts", "read");
    set_container_access(&mut conn2, "archive", "admin");
    park_move_as_denied(&mut conn2, "doc-acc-2");
    read_listed_head(&mut conn2, "archive", "doc-acc-2", &["drafts", "archive"]);
    let _ =
        recompute_documents_effective_access_for_server_ids(&mut conn2, &["doc-acc-2"]).unwrap();
    assert_eq!(
        get_document(&mut conn2, "documents", "local-acc-2")
            .unwrap()
            .unwrap()
            .effective_access_level,
        "admin"
    );
}

#[test]
fn pure_cancel_inverts_link_only_keep_unlink_and_post_reconciled_link_without_stale_source() {
    // 1. Peer moved birth drafts->shared before author moved to archive -> document.link (no source).
    //    Pure cancel removes ONLY the Link target (archive), restoring [shared].
    let mut conn =
        setup_adopted_move_with_links("local-link", "doc-link", "intent-link", &["shared"]);
    let cancelled = dismiss_parked_relink(&mut conn, "local-link", "doc-link");
    assert!(cancelled.changed);
    assert!(cancelled.intent_enqueued);
    assert_eq!(cancelled.linked_container_ids, vec!["shared".to_owned()]);
    assert_waits_for_a_read(&mut conn, "doc-link");

    // 2. Peer already linked archive alongside drafts -> Keep(archive) + Unlink(drafts).
    //    Pure cancel preserves Keep(archive) and restores Unlink(drafts) -> [archive, drafts],
    //    with nothing to send (never unlinks peer's archive link).
    let mut conn2 = setup_adopted_move_with_links(
        "local-keep",
        "doc-keep",
        "intent-keep",
        &["drafts", "archive"],
    );
    let restored = dismiss_parked_relink(&mut conn2, "local-keep", "doc-keep");
    assert!(restored.changed);
    assert!(restored.intent_enqueued);
    assert_eq!(restored.primary_container_id, "drafts");
    assert_eq!(
        restored.linked_container_ids,
        vec!["archive".to_owned(), "drafts".to_owned()]
    );
    assert_waits_for_a_read(&mut conn2, "doc-keep");

    // 3. A new link created after a reconciled refusal must NOT inherit the old source_container_id.
    let mut conn3 = setup_adopted_move("local-new-link", "doc-new-link", "intent-old");
    park_move_as_denied(&mut conn3, "doc-new-link");
    read_listed_head(&mut conn3, "other", "doc-new-link", &["other"]);
    let mut rng = TestRng(12);
    let linked = relink_document(
        &mut conn3,
        &mut rng,
        &RelinkDocumentInput {
            local_id: Some("local-new-link"),
            document_id: Some("doc-new-link"),
            target_container_id: None,
            source_container_id: None,
            add_container_ids: &["shared".to_owned()],
            remove_container_ids: &[],
            replace_linked_containers: false,
            now_iso: "2026-06-01T00:02:00.000Z",
        },
    )
    .unwrap();
    assert!(linked.intent_enqueued);
    let next_intent = get_local_intent(
        &mut conn3,
        LocalIntentLane::DocumentPlacement,
        "doc-new-link",
    )
    .unwrap()
    .unwrap();
    assert_eq!(next_intent.source_container_id, None);
    let cancelled_link = dismiss_parked_relink(&mut conn3, "local-new-link", "doc-new-link");
    assert!(cancelled_link.changed);
    assert_eq!(
        cancelled_link.linked_container_ids,
        vec!["other".to_owned()]
    );
    assert_waits_for_a_read(&mut conn3, "doc-new-link");
}

fn pure_cancel_relink_result(
    conn: &mut NativeSqliteConnection,
    local_id: &str,
    doc_id: &str,
) -> Result<RelinkDocumentResult, EditingError> {
    let mut rng = TestRng(13);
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
            now_iso: "2026-06-01T00:03:00.000Z",
        },
    )
}

#[test]
fn pure_cancel_validates_missing_container_and_purge_checkpoint_except_when_reconciled() {
    // 1. Deleted/quarantined source folder rejects unreconciled cancel with ContainerNotFound.
    let mut conn = setup_adopted_move("local-missing-src", "doc-missing-src", "intent-ms");
    let _ = conn
        .exec(&SqlQuery {
            sql: r#"DELETE FROM "containers" WHERE id = 'drafts'"#.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    let err =
        pure_cancel_relink_result(&mut conn, "local-missing-src", "doc-missing-src").unwrap_err();
    assert!(matches!(err, EditingError::ContainerNotFound(ref c) if c == "drafts"));
    assert!(
        get_local_intent(
            &mut conn,
            LocalIntentLane::DocumentPlacement,
            "doc-missing-src"
        )
        .unwrap()
        .is_some()
    );

    // 2. Remotely purged document rejects unreconciled cancel with RemotelyPurged.
    let mut conn2 = setup_adopted_move("local-purged-src", "doc-purged-src", "intent-ps");
    let _ = record_document_purge_checkpoint(
        &mut conn2,
        &DocumentPurgeCheckpoint {
            document_id: "doc-purged-src".to_owned(),
            organization_id: "org-1".to_owned(),
            document_manifest_hash: "dmh-1".to_owned(),
            purge_event_hash: "peh-1".to_owned(),
            updated_at: NOW.to_owned(),
        },
    )
    .unwrap();
    let err2 =
        pure_cancel_relink_result(&mut conn2, "local-purged-src", "doc-purged-src").unwrap_err();
    assert!(matches!(err2, EditingError::RemotelyPurged(ref d) if d == "doc-purged-src"));

    // 3. Reconciled parked move dismissal STILL succeeds even after old source folder is deleted.
    let mut conn3 = setup_adopted_move("local-rec-del", "doc-rec-del", "intent-rd");
    park_move_as_denied(&mut conn3, "doc-rec-del");
    read_listed_head(&mut conn3, "other", "doc-rec-del", &["other"]);
    let _ = conn3
        .exec(&SqlQuery {
            sql: r#"DELETE FROM "containers" WHERE id = 'drafts'"#.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    let dismissed = pure_cancel_relink_result(&mut conn3, "local-rec-del", "doc-rec-del").unwrap();
    assert!(dismissed.changed);
    assert_eq!(dismissed.linked_container_ids, vec!["other".to_owned()]);
    assert_eq!(
        get_local_intent(
            &mut conn3,
            LocalIntentLane::DocumentPlacement,
            "doc-rec-del"
        )
        .unwrap(),
        None
    );
    // 4. Unchanged peer-added folder without a local container row must NOT block cancel.
    let mut conn4 = setup_adopted_move_with_links(
        "local-peer-unheld",
        "doc-peer-unheld",
        "intent-pu",
        &["drafts", "peer-unheld"],
    );
    let cancelled_pu =
        pure_cancel_relink_result(&mut conn4, "local-peer-unheld", "doc-peer-unheld").unwrap();
    assert!(cancelled_pu.changed);
    assert_eq!(
        cancelled_pu.linked_container_ids,
        vec!["drafts".to_owned(), "peer-unheld".to_owned()]
    );
    assert_waits_for_a_read(&mut conn4, "doc-peer-unheld");
}

#[test]
fn discovery_defers_when_moved_from_prior_target_and_listed_container_row_missing() {
    let local_id = "local-missing-listed-ctr";
    let (mut conn, srv_id) = setup_unsent_moved_doc(local_id, &["drafts"]);
    let _ = conn
        .exec(&SqlQuery {
            sql: r#"DELETE FROM "containers" WHERE id = 'drafts'"#.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    let out =
        apply_single_listed_doc_with_wm(&mut conn, "drafts", &srv_id, &["drafts"], None, None);
    assert!(out.wake_local_intents);
    assert_eq!(
        get_document(&mut conn, "documents", local_id)
            .unwrap()
            .unwrap()
            .document_id,
        None
    );
    assert_eq!(
        list_document_create_targets(&mut conn, "documents", local_id).unwrap(),
        vec!["drafts".to_owned()]
    );
}

#[test]
fn discovery_does_not_adopt_local_doc_parked_as_foreign_document_create() {
    let local_id = "local-foreign-parked";
    let (mut conn, srv_id) = setup_unsent_moved_doc(local_id, &[]);
    let parked = DocumentSyncFailure::Failed {
        code: Some("foreign_document_create".to_owned()),
        message: "Document create conflict belongs to another container or organization".to_owned(),
        attempted_at: NOW.to_owned(),
    };
    assert!(set_document_sync_failure(&mut conn, "documents", local_id, &parked, NOW).unwrap());
    apply_single_listed_doc(&mut conn, "archive", &srv_id, &["archive"]);
    let local_doc = get_document(&mut conn, "documents", local_id)
        .unwrap()
        .unwrap();
    assert_eq!(local_doc.document_id, None);
    assert_eq!(local_doc.sync_failure, parked);
    let discovered = get_document(&mut conn, "documents", &srv_id)
        .unwrap()
        .unwrap();
    assert_eq!(discovered.document_id.as_deref(), Some(srv_id.as_str()));
}

#[test]
fn a_freed_note_keeps_nothing_of_the_document_it_was_held_for() {
    let mut conn = setup_adopted_move("local-freed", "doc-theirs", "intent-freed");
    let sql = r#"UPDATE "documents" SET effective_access_level = 'read'"#.to_owned();
    let bindings = vec![];
    conn.exec(&SqlQuery { sql, bindings }).unwrap();
    owe_first_document_read(&mut conn, "local-freed", "doc-theirs", 1, NOW).unwrap();
    free_note_from_document(&mut conn, "documents", "local-freed", "doc-theirs", NOW).unwrap();
    let move_left =
        get_local_intent(&mut conn, LocalIntentLane::DocumentPlacement, "doc-theirs").unwrap();
    assert_eq!(move_left, None, "no move of somebody else's document");
    assert_eq!(sorted_intent_targets(&mut conn, "intent-freed"), vec![]);
    let read_left =
        find_document_listing_revalidation(&mut conn, "local-freed", "doc-theirs").unwrap();
    assert_eq!(read_left, None);
    assert_eq!(
        list_document_container_links(&mut conn, "doc-theirs").unwrap(),
        Vec::<String>::new()
    );
    let shown = get_document_projection(&mut conn, "local-freed").unwrap();
    let shown = shown.unwrap();
    assert_eq!(shown.document_id, None);
    assert_eq!(shown.container_id.as_deref(), Some("archive"));
    let note = get_document(&mut conn, "documents", "local-freed").unwrap();
    let note = note.unwrap();
    assert_eq!(note.effective_access_level, "admin", "it can be edited");
    assert_eq!(note.document_id, None);
    assert_eq!(note.access_state_hash, None);
    assert!(is_foreign_document_create_failure(&note.sync_failure));
}
