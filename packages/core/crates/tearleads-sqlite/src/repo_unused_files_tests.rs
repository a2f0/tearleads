//! Which files on this device are queued for deletion, and what takes them out again.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::{SqlQuery, StoragePort};
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, PendingAttachmentRecord, list_attachment_blob_projections,
    upsert_attachment_blob_projection, upsert_pending_attachment,
};
use tearleads_client::repos::documents::{get_document, upsert_document};
use tearleads_client::repos::unused_files::{
    acknowledge_orphan_blob_reclaim, delete_synced_document_records, list_orphan_blob_reclaims,
    queue_orphan_blob_reclaims,
};

use crate::NativeSqliteConnection;
use crate::repo_containers_tests::open_migrated_db;
use crate::repo_docs_tests::sample_document;

const NOW: &str = "2026-04-07T00:00:00.000Z";
const NOTE: &str = "loc-1";
const OTHER: &str = "loc-2";

/// How a row can name a file.
#[derive(Debug, Clone, Copy)]
enum Row {
    Settled,
    /// The attachment was removed from the note, which can still restore it.
    Removed,
    /// Only the upload names the file, as after Rebuild Sync State.
    Waiting,
}

const ROWS: [Row; 3] = [Row::Settled, Row::Removed, Row::Waiting];

fn name_file(
    db: &mut NativeSqliteConnection,
    row: Row,
    (local_id, slot_id): (&str, &str),
    storage_key: &str,
    blob_id: Option<&str>,
) {
    if matches!(row, Row::Waiting) {
        let waiting = PendingAttachmentRecord {
            local_id: local_id.to_owned(),
            slot_id: slot_id.to_owned(),
            name: "photo.png".to_owned(),
            mime_type: None,
            storage_key: storage_key.to_owned(),
            byte_length: 3,
            content_sha256: "a".repeat(64),
            created_at: NOW.to_owned(),
            requeued: false,
            upload: None,
        };
        return upsert_pending_attachment(db, &waiting).unwrap();
    }
    let settled = AttachmentBlobProjectionRecord {
        local_id: local_id.to_owned(),
        slot_id: slot_id.to_owned(),
        blob_id: blob_id.map(str::to_owned),
        storage_key: storage_key.to_owned(),
        mime_type: None,
        byte_length: 3,
        content_sha256: "a".repeat(64),
        updated_at: NOW.to_owned(),
        detached_at: matches!(row, Row::Removed).then(|| NOW.to_owned()),
    };
    upsert_attachment_blob_projection(db, &settled).unwrap();
}

fn queue(db: &mut NativeSqliteConnection, storage_key: &str) {
    queue_orphan_blob_reclaims(db, &[storage_key.to_owned()]).unwrap();
}

fn queued(db: &mut NativeSqliteConnection) -> Vec<String> {
    list_orphan_blob_reclaims(db, None, 100).unwrap()
}

/// Makes the statements that `when` describes fail, as a full disk does.
fn fail_on(db: &mut NativeSqliteConnection, when: &str) {
    let sql =
        format!("CREATE TEMP TRIGGER disk_full {when} BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    let bindings = Vec::new();
    let _ = db.exec(&SqlQuery { sql, bindings }).unwrap();
}

fn device_with_note() -> NativeSqliteConnection {
    let mut db = open_migrated_db();
    assert!(upsert_document(&mut db, &sample_document()).unwrap());
    db
}

fn delete_note(db: &mut NativeSqliteConnection) {
    assert!(delete_synced_document_records(db, "documents", NOTE).unwrap());
    assert_eq!(get_document(db, "documents", NOTE).unwrap(), None);
}

#[test]
fn the_queue_is_listed_page_by_page_in_the_order_of_the_names() {
    let mut db = open_migrated_db();
    let keys = ["key-b", "key-a", "", "key-c", "key-a"].map(str::to_owned);
    queue_orphan_blob_reclaims(&mut db, &keys).unwrap();
    for (after, limit, expected) in [
        (None, 2, vec!["key-a", "key-b"]),
        (Some("key-b"), 2, vec!["key-c"]),
        (Some("key-c"), 2, vec![]),
        (None, 0, vec![]),
    ] {
        let page = list_orphan_blob_reclaims(&mut db, after, limit).unwrap();
        assert_eq!(page, expected, "after {after:?}");
    }
    assert!(acknowledge_orphan_blob_reclaim(&mut db, "key-a").unwrap());
    assert!(!acknowledge_orphan_blob_reclaim(&mut db, "key-a").unwrap());
    assert_eq!(queued(&mut db), ["key-b", "key-c"]);
}

#[test]
fn a_row_that_names_a_file_takes_it_out_of_the_queue() {
    for row in ROWS {
        let mut db = open_migrated_db();
        queue(&mut db, "blob-local-mine");
        queue(&mut db, "blob-local-other");
        name_file(&mut db, row, (NOTE, "slot-1"), "blob-local-mine", None);
        assert_eq!(queued(&mut db), ["blob-local-other"], "{row:?}");
    }
}

/// Otherwise a file could stay out of the queue without any row that names it.
#[test]
fn a_file_stays_in_the_queue_if_its_row_cannot_be_written() {
    let mut db = open_migrated_db();
    queue(&mut db, "blob-local-mine");
    fail_on(
        &mut db,
        r#"BEFORE INSERT ON "document_attachment_blob_projection""#,
    );
    let row = AttachmentBlobProjectionRecord {
        local_id: NOTE.to_owned(),
        slot_id: "slot-1".to_owned(),
        blob_id: None,
        storage_key: "blob-local-mine".to_owned(),
        mime_type: None,
        byte_length: 3,
        content_sha256: "a".repeat(64),
        updated_at: NOW.to_owned(),
        detached_at: None,
    };
    let failed = upsert_attachment_blob_projection(&mut db, &row);
    assert!(failed.is_err(), "{failed:?}");
    assert_eq!(queued(&mut db), ["blob-local-mine"]);
}

/// A downloaded file is found through its row alone. The history of another note can
/// find a file that is named after its content.
#[test]
fn a_deleted_note_leaves_only_the_files_that_were_downloaded_for_it() {
    let mut db = device_with_note();
    let local_file = format!("blob-local-{}", "a".repeat(64));
    let named_like_one = format!("local-{}", "b".repeat(64));
    let served_name = format!("blob-{named_like_one}");
    for (slot, row, key, blob_id) in [
        ("downloaded", Row::Settled, "blob-b1", Some("b1")),
        ("removed", Row::Removed, "blob-b2", Some("b2")),
        ("attached here", Row::Settled, &local_file, Some("b3")),
        // The server chooses the names of its blobs.
        ("made up", Row::Settled, &served_name, Some(&named_like_one)),
        ("another blob", Row::Settled, "blob-b4", Some("b5")),
        ("never uploaded", Row::Settled, "blob-b6", None),
        ("waiting", Row::Waiting, "blob-b7", None),
    ] {
        name_file(&mut db, row, (NOTE, slot), key, blob_id);
    }
    delete_note(&mut db);
    assert_eq!(queued(&mut db), ["blob-b1", "blob-b2"]);
}

#[test]
fn a_deleted_note_does_not_queue_a_file_that_another_note_names() {
    for row in ROWS {
        let mut db = device_with_note();
        for key in ["blob-b1", "blob-b2"] {
            let slot = (NOTE, key);
            name_file(&mut db, Row::Settled, slot, key, key.strip_prefix("blob-"));
        }
        name_file(&mut db, row, (OTHER, "slot-1"), "blob-b1", Some("b1"));
        delete_note(&mut db);
        assert_eq!(queued(&mut db), ["blob-b2"], "{row:?}");
    }
}

#[test]
fn a_note_stays_if_its_files_cannot_be_queued() {
    let mut db = device_with_note();
    name_file(
        &mut db,
        Row::Settled,
        (NOTE, "slot-1"),
        "blob-b1",
        Some("b1"),
    );
    fail_on(
        &mut db,
        r#"BEFORE INSERT ON "document_orphan_blob_reclaims""#,
    );
    let failed = delete_synced_document_records(&mut db, "documents", NOTE);
    assert!(failed.is_err(), "{failed:?}");
    assert!(get_document(&mut db, "documents", NOTE).unwrap().is_some());
    let rows = list_attachment_blob_projections(&mut db, NOTE).unwrap();
    assert_eq!(rows[0].storage_key, "blob-b1");
}
