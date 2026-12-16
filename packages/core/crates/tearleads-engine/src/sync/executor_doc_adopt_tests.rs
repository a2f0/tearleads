//! Unit tests for discovery-time adoption of locally-moved unsent documents and
//! document-lane preservation of optimistic local placement while a
//! `document.placement` intent is pending.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::documents::{
    get_document_projection, list_document_container_links, record_document_create_target,
};
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentSyncStatus};
use tearleads_client::repos::watermarks::ContainerSyncLane;
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_sqlite::NativeSqliteConnection;

use crate::auth::derive_stable_document_id;
use crate::sync::containers_docs::apply_document_lane_page;
use crate::sync::containers_types::DocumentLaneCrawlOutcome;
use crate::sync::containers_wire::ContainerDocumentSummaryWire;
use crate::test_support::seed_container;

fn apply_single_listed_doc(
    conn: &mut NativeSqliteConnection,
    lane_cid: &str,
    doc_id: &str,
    links: &[&str],
    now: &str,
) {
    let mut outcome = DocumentLaneCrawlOutcome::default();
    let item = ContainerDocumentSummaryWire {
        id: doc_id.to_owned(),
        linked_container_ids: links.iter().map(|s| (*s).to_owned()).collect(),
        current_access_epoch: 1,
        current_access_state_hash: "mh-1".to_owned(),
        effective_access_level: "admin".to_owned(),
        update_count: 1,
        created_at: now.to_owned(),
        updated_at: now.to_owned(),
    };
    let applied = apply_document_lane_page(
        conn,
        lane_cid,
        &ContainerSyncLane::Documents(lane_cid.to_owned()),
        "documents",
        &[item],
        &[],
        None,
        None,
        now,
        &mut outcome,
    )
    .unwrap();
    assert!(applied);
}

#[test]
fn discovery_adoption_queues_move_and_protects_local_placement_from_stale_lane() {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut conn, 1_000).unwrap();
    let now = "2026-06-01T00:00:00.000Z";
    seed_container(&mut conn, "drafts", "org-1", Some("root"), false);
    seed_container(&mut conn, "archive", "org-1", Some("root"), false);

    let local_id = "local-moved-before-discovery";
    let server_id = derive_stable_document_id(local_id);
    conn.exec(&SqlQuery {
        sql: r#"INSERT INTO "documents" (app_kind, local_id, effective_access_level, updated_at)
                VALUES ('documents', ?1, 'admin', ?2)"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text(local_id.to_owned()),
            SqlValue::Text(now.to_owned()),
        ],
    })
    .unwrap();
    conn.exec(&SqlQuery {
        sql: r#"INSERT INTO "document_projection" (local_id, container_id, organization_id, document_kind, title, updated_at)
                VALUES (?1, 'archive', 'org-1', 'note', 'Moved', ?2)"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text(local_id.to_owned()),
            SqlValue::Text(now.to_owned()),
        ],
    })
    .unwrap();
    record_document_create_target(&mut conn, "documents", local_id, "drafts").unwrap();

    // A peer linked the committed document into Archive while it still sat in Drafts.
    apply_single_listed_doc(
        &mut conn,
        "archive",
        &server_id,
        &["drafts", "archive"],
        now,
    );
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
    apply_single_listed_doc(&mut conn, "drafts", &server_id, &["drafts"], now);
    assert_eq!(
        list_document_container_links(&mut conn, &server_id).unwrap(),
        vec!["archive".to_owned()]
    );
    let proj = get_document_projection(&mut conn, local_id)
        .unwrap()
        .unwrap();
    assert_eq!(proj.container_id.as_deref(), Some("archive"));
}
