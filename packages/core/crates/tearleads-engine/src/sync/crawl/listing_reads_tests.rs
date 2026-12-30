//! When a completed sync pays the read that a listing owes, and when it must not.

use serde_json::json;
use tearleads_client::repos::container_reconcile::{
    ContainerMetadataRevalidation, find_container_metadata_revalidation,
    forget_unheld_container_metadata_revalidations, request_container_metadata_revalidation,
};
use tearleads_client::repos::containers::{get_container, upsert_container};
use tearleads_client::repos::document_discovery::{
    DocumentListingRevalidation, find_document_listing_revalidation,
    request_document_listing_revalidations,
};
use tearleads_client::repos::documents::{get_document, upsert_document};
use tearleads_client::repos::verdicts::record_committed_seed_progress;
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_sqlite::NativeSqliteConnection;

use super::settle_listed_document_read;
use crate::editing::CONTAINER_METADATA_APP_KIND;
use crate::test_support::{seed_container, seed_document_stub};

const NOW: &str = "2026-12-19T00:00:00.000Z";

fn open_db() -> NativeSqliteConnection {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_775_520_000_000).unwrap();
    db
}

/// Completes a sync of a record that holds one update, using the head of `epoch`.
fn complete_sync(db: &mut NativeSqliteConnection, app_kind: &str, epoch: i64) {
    seed_document_stub(db, app_kind, "loc-1", "doc-1");
    let mut record = get_document(db, app_kind, "loc-1").unwrap().unwrap();
    "v1".clone_into(&mut record.snapshot_end_version);
    let _ = upsert_document(db, &record).unwrap();
    record_committed_seed_progress(db, app_kind, "loc-1", "doc-1", "upd-1", "v1", "judge").unwrap();
    let head = json!({ "documentManifest": { "state": { "epoch": epoch } } });
    settle_listed_document_read(db, app_kind, "loc-1", "doc-1", &head).unwrap();
}

fn owe_name(db: &mut NativeSqliteConnection, document_id: &str, count: i64) {
    let owed = ContainerMetadataRevalidation {
        document_id: document_id.to_owned(),
        advertised_update_count: count,
        revision: "rev-1".to_owned(),
        requested_at: NOW.to_owned(),
    };
    request_container_metadata_revalidation(db, &owed).unwrap();
}

/// Whether a sync at the head of `epoch` pays for `count` updates listed at
/// the head of epoch 2.
fn note_is_paid(count: i64, epoch: i64) -> bool {
    let mut db = open_db();
    let owed = DocumentListingRevalidation {
        local_id: "loc-1".to_owned(),
        document_id: "doc-1".to_owned(),
        advertised_update_count: count,
        advertised_access_epoch: 2,
        revision: "rev-1".to_owned(),
        requested_at: NOW.to_owned(),
    };
    request_document_listing_revalidations(&mut db, &[owed]).unwrap();
    complete_sync(&mut db, "documents", epoch);
    let left = find_document_listing_revalidation(&mut db, "loc-1", "doc-1").unwrap();
    left.is_none()
}

fn name_is_paid(count: i64) -> bool {
    let mut db = open_db();
    owe_name(&mut db, "doc-1", count);
    complete_sync(&mut db, CONTAINER_METADATA_APP_KIND, 1);
    let left = find_container_metadata_revalidation(&mut db, "doc-1").unwrap();
    left.is_none()
}

#[test]
fn a_sync_that_lacks_what_was_listed_leaves_the_read_owed() {
    assert!(note_is_paid(1, 2));
    assert!(note_is_paid(1, 3), "a later head covers the listed one");
    assert!(!note_is_paid(2, 2), "an update is missing");
    assert!(!note_is_paid(1, 1), "the head is older than the listed one");
    assert!(name_is_paid(1));
    assert!(!name_is_paid(2), "an update is missing");
}

#[test]
fn a_folder_that_is_gone_owes_no_read() {
    let mut db = open_db();
    seed_container(&mut db, "ctr-1", "org-1", None, true);
    let mut folder = get_container(&mut db, "ctr-1").unwrap().unwrap();
    folder.metadata_document_id = Some("meta-held".to_owned());
    upsert_container(&mut db, &folder).unwrap();
    owe_name(&mut db, "meta-held", 1);
    owe_name(&mut db, "meta-gone", 1);
    assert_eq!(
        forget_unheld_container_metadata_revalidations(&mut db).unwrap(),
        1
    );
    let mut is_owed = |id| find_container_metadata_revalidation(&mut db, id).unwrap();
    assert!(is_owed("meta-held").is_some());
    assert!(is_owed("meta-gone").is_none());
}

#[test]
fn a_listing_with_fewer_updates_than_synced_owes_a_reconcile_read() {
    let mut db = open_db();
    complete_sync(&mut db, "documents", 1);
    let _ = tearleads_client::ports::StoragePort::exec(
        &mut db,
        &tearleads_client::ports::SqlQuery {
            sql: r#"UPDATE "document_sync_progress" SET through_update_count = 2 WHERE local_id = 'loc-1'"#
                .to_owned(),
            bindings: Vec::new(),
        },
    )
    .unwrap();
    let record = get_document(&mut db, "documents", "loc-1")
        .unwrap()
        .unwrap();

    for (advertised, expected_owed) in [(1, true), (0, true), (2, false)] {
        let mut owed = false;
        let sync_needed = super::owe_read_if_behind(
            &mut db,
            "documents",
            &record,
            "doc-1",
            advertised,
            false,
            |_| {
                owed = true;
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(sync_needed, expected_owed, "advertised={advertised}");
        assert_eq!(owed, expected_owed, "advertised={advertised}");
    }
}
