//! Unit tests for document-lane watermark preservation and tombstone protection
//! while a `document.placement` intent is pending, and birth-folder return
//! semantics during discovery adoption.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use tearleads_client::ports::{SqlQuery, StoragePort as _};
use tearleads_client::repos::documents::{
    get_document_projection, list_document_container_links, list_document_create_targets,
    record_document_create_target,
};
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::LocalIntentLane;
use tearleads_client::repos::watermarks::{
    ContainerSyncLane, get_container_sync_watermark, get_document_lane_revalidation,
    list_owed_document_lane_containers,
};

use crate::sync::containers_docs::apply_document_lane_page;
use crate::sync::containers_types::DocumentLaneCrawlOutcome;
use crate::sync::containers_wire::{ContainerDocumentTombstoneWire, SyncWatermarkWire};
use crate::sync::executor_doc_adopt_tests::{
    NOW, apply_single_listed_doc, apply_single_listed_doc_with_wm, seed_projection,
    setup_adopted_move, setup_unsent_moved_doc,
};

#[test]
fn pending_placement_preserves_lane_watermark_and_converges_after_denial() {
    let mut conn = setup_adopted_move("local-deny-wm", "doc-deny-wm", "intent-deny-wm");
    let wm = SyncWatermarkWire {
        updated_at: "2026-06-01T00:00:05.000Z".to_owned(),
        id: "doc-deny-wm".to_owned(),
    };

    // Listing Other while the move to Archive is pending must preserve optimistic
    // Archive placement AND hold Other's watermark back so the listing is not lost.
    apply_single_listed_doc_with_wm(
        &mut conn,
        "other",
        "doc-deny-wm",
        &["other"],
        Some(&wm),
        None,
    );
    assert_eq!(
        list_document_container_links(&mut conn, "doc-deny-wm").unwrap(),
        vec!["archive".to_owned()]
    );
    assert_eq!(
        get_container_sync_watermark(&mut conn, &ContainerSyncLane::Documents("other".to_owned()))
            .unwrap(),
        None
    );
    assert_eq!(
        list_owed_document_lane_containers(&mut conn).unwrap(),
        vec!["other".to_owned()]
    );
    let rev = get_document_lane_revalidation(&mut conn, "other")
        .unwrap()
        .unwrap()
        .revision;

    // Once the placement intent is denied, re-crawling Other from its preserved
    // watermark converges local placement to Other, advances the watermark, and
    // settles the queued lane revalidation.
    conn.exec(&SqlQuery {
        sql: r#"UPDATE "local_intents"
                SET sync_status = 'denied', failure_code = 'write_access_denied', last_error = 'denied'
                WHERE subject_id = 'doc-deny-wm'"#
            .to_owned(),
        bindings: Vec::new(),
    })
    .unwrap();
    let outcome = apply_single_listed_doc_with_wm(
        &mut conn,
        "other",
        "doc-deny-wm",
        &["other"],
        Some(&wm),
        Some(&rev),
    );
    assert!(outcome.revalidation_settled);
    assert_eq!(
        list_owed_document_lane_containers(&mut conn).unwrap(),
        Vec::<String>::new()
    );
    assert_eq!(
        list_document_container_links(&mut conn, "doc-deny-wm").unwrap(),
        vec!["other".to_owned()]
    );
    assert_eq!(
        get_document_projection(&mut conn, "local-deny-wm")
            .unwrap()
            .and_then(|p| p.container_id)
            .as_deref(),
        Some("other")
    );
    assert!(
        get_container_sync_watermark(&mut conn, &ContainerSyncLane::Documents("other".to_owned()))
            .unwrap()
            .is_some()
    );
}

#[test]
fn pending_placement_ignores_destination_unlink_tombstone() {
    let mut conn = setup_adopted_move("local-tomb", "doc-tomb", "intent-tomb");
    let tomb = ContainerDocumentTombstoneWire {
        document_id: "doc-tomb".to_owned(),
        container_id: "archive".to_owned(),
        updated_at: "2026-06-01T00:00:05.000Z".to_owned(),
    };
    let wm = SyncWatermarkWire {
        updated_at: "2026-06-01T00:00:05.000Z".to_owned(),
        id: "doc-tomb".to_owned(),
    };
    let mut outcome = DocumentLaneCrawlOutcome::default();
    let applied = apply_document_lane_page(
        &mut conn,
        "archive",
        &ContainerSyncLane::Documents("archive".to_owned()),
        "documents",
        &[],
        &[tomb],
        Some(&wm),
        None,
        NOW,
        &mut outcome,
    )
    .unwrap();
    assert!(applied);
    assert_eq!(
        list_document_container_links(&mut conn, "doc-tomb").unwrap(),
        vec!["archive".to_owned()]
    );
    assert_eq!(
        get_document_projection(&mut conn, "local-tomb")
            .unwrap()
            .and_then(|p| p.container_id)
            .as_deref(),
        Some("archive")
    );
    assert_eq!(
        get_container_sync_watermark(
            &mut conn,
            &ContainerSyncLane::Documents("archive".to_owned())
        )
        .unwrap(),
        None
    );
}

#[test]
fn discovery_adoption_returning_to_birth_does_not_override_peer_move() {
    let local_id = "local-return-to-birth";
    let (mut conn, server_id) = setup_unsent_moved_doc(local_id, &["drafts", "archive"]);
    // User moved the still-unsent document back to Drafts (its original birth target).
    seed_projection(&mut conn, local_id, None, "drafts");

    // A peer moved or linked the document into Archive. Adopting on Drafts discovery
    // must NOT queue a move out of Archive because Drafts is index 0 (birth).
    apply_single_listed_doc(&mut conn, "drafts", &server_id, &["drafts", "archive"]);
    assert_eq!(
        get_local_intent(&mut conn, LocalIntentLane::DocumentPlacement, &server_id).unwrap(),
        None
    );
    let mut links = list_document_container_links(&mut conn, &server_id).unwrap();
    links.sort();
    assert_eq!(links, vec!["archive".to_owned(), "drafts".to_owned()]);
}

#[test]
fn document_create_target_cap_preserves_first_birth_target() {
    let local_id = "local-cap";
    let (mut conn, _) = setup_unsent_moved_doc(local_id, &[]);
    for i in 0..35 {
        record_document_create_target(&mut conn, "documents", local_id, &format!("c{i}")).unwrap();
    }
    let got = list_document_create_targets(&mut conn, "documents", local_id).unwrap();
    assert_eq!(got.len(), 32);
    assert_eq!(got.first().map(String::as_str), Some("c0"));
    assert_eq!(got.get(1).map(String::as_str), Some("c4"));
    assert_eq!(got.last().map(String::as_str), Some("c34"));
}
