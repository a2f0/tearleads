//! Files on this device that nothing uses are deleted, and no others. A file that is
//! wrongly deleted can have been the only copy, so every doubt keeps it.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::{SqlQuery, StoragePort};
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, PendingAttachmentRecord, give_up_pending_attachment,
    upsert_attachment_blob_projection, upsert_pending_attachment,
};
use tearleads_client::repos::documents::{get_document, replace_document_container_links};
use tearleads_client::repos::unused_files::{
    list_orphan_blob_reclaims, queue_orphan_blob_reclaims,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_sqlite::NativeSqliteConnection;

use crate::blobs::{BlobError, BlobStorePort, MemoryBlobStore};
use crate::editing::DOCUMENTS_APP_KIND;
use crate::test_support::seed_document_stub;

use crate::sync::attachments::{delete_unused_files, queue_file_before_storing};
use crate::sync::deletions::purge_world::{ALICE_, CAROL_, DEEP, NOTE, SUB, TRASH, World};
use crate::sync::mutations::purge_local_document_rows;
use crate::sync::runner::executor_doc_adopt_cleanup::{
    discard_unedited_auto_self_contact_duplicate, discard_unedited_discovery_shell,
};
use crate::sync::steps::step_machine_attach_security_tests::seed_settled_doc;

const NOW: &str = "2026-04-07T00:00:00.000Z";
const FILE: &[u8] = b"the bytes of a file";

fn local_key(digit: char) -> String {
    format!("blob-local-{}", digit.to_string().repeat(64))
}

pub(in crate::sync) fn open_db() -> NativeSqliteConnection {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_775_044_800_000).unwrap();
    db
}

pub(in crate::sync) fn settled(
    local_id: &str,
    slot_id: &str,
    storage_key: &str,
    blob_id: Option<&str>,
) -> AttachmentBlobProjectionRecord {
    AttachmentBlobProjectionRecord {
        local_id: local_id.to_owned(),
        slot_id: slot_id.to_owned(),
        blob_id: blob_id.map(str::to_owned),
        storage_key: storage_key.to_owned(),
        mime_type: None,
        byte_length: 3,
        content_sha256: "a".repeat(64),
        updated_at: NOW.to_owned(),
        detached_at: None,
    }
}

fn waiting(local_id: &str, slot_id: &str, storage_key: &str) -> PendingAttachmentRecord {
    PendingAttachmentRecord {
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
    }
}

/// Has a settled, a removed and a waiting row name `storage_key`, one per device.
fn devices_that_name(storage_key: &str) -> [(&'static str, NativeSqliteConnection); 3] {
    let row = settled("loc-1", "slot-1", storage_key, Some("b1"));
    let mut in_use = open_db();
    upsert_attachment_blob_projection(&mut in_use, &row).unwrap();
    let mut removed = open_db();
    let row = AttachmentBlobProjectionRecord {
        detached_at: Some(NOW.to_owned()),
        ..row
    };
    upsert_attachment_blob_projection(&mut removed, &row).unwrap();
    let mut uploading = open_db();
    upsert_pending_attachment(&mut uploading, &waiting("loc-1", "slot-1", storage_key)).unwrap();
    [
        ("in use", in_use),
        ("removed", removed),
        ("waiting for its upload", uploading),
    ]
}

pub(in crate::sync) fn queued(db: &mut NativeSqliteConnection) -> Vec<String> {
    list_orphan_blob_reclaims(db, None, 100).unwrap()
}

fn queue(db: &mut NativeSqliteConnection, storage_key: &str) {
    queue_orphan_blob_reclaims(db, &[storage_key.to_owned()]).unwrap();
}

/// Goes through the whole queue once. No file was stored in this session.
pub(in crate::sync) fn clean_up(db: &mut NativeSqliteConnection, blobs: &mut dyn BlobStorePort) {
    assert_eq!(delete_unused_files(db, blobs, &|_| false, None, 100), None);
}

fn exec(db: &mut NativeSqliteConnection, sql: &str) {
    let (sql, bindings) = (sql.to_owned(), Vec::new());
    let _ = db.exec(&SqlQuery { sql, bindings }).unwrap();
}

/// A store that refuses some of what it is asked.
#[derive(Default)]
struct FaultyStore {
    files: MemoryBlobStore,
    is_unreadable: bool,
    undeletable: Option<&'static str>,
}

fn busy() -> BlobError {
    BlobError::Io("the disk is busy".to_owned())
}

impl BlobStorePort for FaultyStore {
    fn read_blob(&mut self, storage_key: &str) -> Result<Option<Vec<u8>>, BlobError> {
        if self.is_unreadable {
            return Err(busy());
        }
        self.files.read_blob(storage_key)
    }

    fn write_blob(&mut self, storage_key: &str, bytes: &[u8]) -> Result<(), BlobError> {
        self.files.write_blob(storage_key, bytes)
    }

    fn delete_blob(&mut self, storage_key: &str) -> Result<(), BlobError> {
        if self.undeletable == Some(storage_key) {
            return Err(busy());
        }
        self.files.delete_blob(storage_key)
    }
}

#[test]
fn only_a_new_file_is_queued_before_it_is_stored() {
    let (mut db, mut blobs) = (open_db(), MemoryBlobStore::new());
    let here = local_key('b');
    blobs.write_blob(&here, FILE).unwrap();
    queue_file_before_storing(&mut db, &mut blobs, &here);
    assert_eq!(queued(&mut db), Vec::<String>::new());
    queue_file_before_storing(&mut db, &mut blobs, &local_key('a'));
    assert_eq!(queued(&mut db), [local_key('a')]);
}

/// The app stores a lost file again, which a note already has.
#[test]
fn a_file_that_a_row_names_is_not_queued_when_the_app_stores_it() {
    let key = local_key('a');
    for (case, mut db) in devices_that_name(&key) {
        queue_file_before_storing(&mut db, &mut MemoryBlobStore::new(), &key);
        assert_eq!(queued(&mut db), Vec::<String>::new(), "{case}");
    }
}

#[test]
fn a_file_that_cannot_be_judged_is_not_queued() {
    let key = local_key('a');
    let mut unreadable = FaultyStore {
        is_unreadable: true,
        ..FaultyStore::default()
    };
    let mut db = open_db();
    queue_file_before_storing(&mut db, &mut unreadable, &key);
    assert_eq!(queued(&mut db), Vec::<String>::new());
    exec(&mut db, r#"DROP TABLE "document_pending_attachments""#);
    queue_file_before_storing(&mut db, &mut MemoryBlobStore::new(), &key);
    assert_eq!(queued(&mut db), Vec::<String>::new());
}

#[test]
fn a_queued_file_that_a_row_names_stays_and_leaves_the_queue() {
    for (case, mut db) in devices_that_name("blob-b1") {
        let mut blobs = MemoryBlobStore::new();
        blobs.write_blob("blob-b1", FILE).unwrap();
        queue(&mut db, "blob-b1");
        clean_up(&mut db, &mut blobs);
        assert_eq!(blobs.raw_bytes("blob-b1"), Some(FILE), "{case}");
        assert_eq!(queued(&mut db), Vec::<String>::new(), "{case}");
    }
}

/// The store is never searched: some files have no row although they are needed.
#[test]
fn only_queued_files_are_deleted() {
    let (mut db, mut blobs) = (open_db(), MemoryBlobStore::new());
    for key in ["blob-b1", "blob-b2", "shell/desktop-state.json"] {
        blobs.write_blob(key, FILE).unwrap();
    }
    queue(&mut db, "blob-b1");
    queue(&mut db, "blob-gone-already");
    clean_up(&mut db, &mut blobs);
    assert_eq!(blobs.raw_bytes("blob-b1"), None);
    assert_eq!(blobs.len(), 2);
    assert_eq!(queued(&mut db), Vec::<String>::new());
}

#[test]
fn files_that_are_held_back_stay_and_do_not_block_those_after_them() {
    let (mut db, mut blobs) = (open_db(), MemoryBlobStore::new());
    let keys = ["k1", "k2", "k3", "k4", "k5"];
    for key in keys {
        blobs.write_blob(key, FILE).unwrap();
        queue(&mut db, key);
    }
    let is_held = |key: &str| key < "k3";
    let mut after = None;
    for (expected_after, left) in [
        (Some("k2"), vec!["k1", "k2", "k3", "k4", "k5"]),
        (Some("k4"), vec!["k1", "k2", "k5"]),
        (None, vec!["k1", "k2"]),
    ] {
        after = delete_unused_files(&mut db, &mut blobs, &is_held, after.as_deref(), 2);
        assert_eq!(after.as_deref(), expected_after);
        assert_eq!(queued(&mut db), left);
        let here = keys.map(|key| blobs.raw_bytes(key).is_some());
        assert_eq!(here, keys.map(|key| left.contains(&key)));
    }
}

#[test]
fn a_file_that_cannot_be_deleted_is_tried_again() {
    let (mut db, mut blobs) = (open_db(), FaultyStore::default());
    for key in ["blob-b1", "blob-b2"] {
        blobs.write_blob(key, FILE).unwrap();
        queue(&mut db, key);
    }
    blobs.undeletable = Some("blob-b1");
    clean_up(&mut db, &mut blobs);
    assert_eq!(blobs.files.raw_bytes("blob-b1"), Some(FILE));
    assert_eq!(queued(&mut db), ["blob-b1"]);
    blobs.undeletable = None;
    clean_up(&mut db, &mut blobs);
    assert!(blobs.files.is_empty());
    assert_eq!(queued(&mut db), Vec::<String>::new());
}

#[test]
fn a_queued_file_stays_if_the_rows_cannot_be_read() {
    let (mut db, mut blobs) = (open_db(), MemoryBlobStore::new());
    blobs.write_blob("blob-b1", FILE).unwrap();
    queue(&mut db, "blob-b1");
    exec(&mut db, r#"DROP TABLE "document_pending_attachments""#);
    clean_up(&mut db, &mut blobs);
    assert_eq!(blobs.raw_bytes("blob-b1"), Some(FILE));
    assert_eq!(queued(&mut db), ["blob-b1"]);
}

/// The history of the note can restore both, and they can be the only copies.
#[test]
fn a_file_that_was_attached_once_stays_when_it_is_replaced_or_given_up() {
    let (first, second) = (local_key('a'), local_key('b'));
    let store = |db: &mut NativeSqliteConnection, blobs: &mut MemoryBlobStore, key: &str| {
        queue_file_before_storing(db, blobs, key);
        blobs.write_blob(key, FILE).unwrap();
        assert_eq!(queued(db), [key]);
        upsert_attachment_blob_projection(db, &settled("loc-1", "slot-1", key, None)).unwrap();
        upsert_pending_attachment(db, &waiting("loc-1", "slot-1", key)).unwrap();
    };
    let (mut db, mut blobs) = (open_db(), MemoryBlobStore::new());
    store(&mut db, &mut blobs, &first);
    store(&mut db, &mut blobs, &second);
    let given_up = waiting("loc-1", "slot-1", &second);
    assert!(give_up_pending_attachment(&mut db, &given_up).unwrap());
    clean_up(&mut db, &mut blobs);
    assert_eq!(blobs.raw_bytes(&first), Some(FILE), "replaced");
    assert_eq!(blobs.raw_bytes(&second), Some(FILE), "given up");
}

/// A device that holds `local_id` with one downloaded file.
fn holds_download(db: &mut NativeSqliteConnection, local_id: &str) -> MemoryBlobStore {
    let row = settled(local_id, "slot-1", "blob-b1", Some("b1"));
    upsert_attachment_blob_projection(db, &row).unwrap();
    let mut blobs = MemoryBlobStore::new();
    blobs.write_blob("blob-b1", FILE).unwrap();
    blobs
}

fn assert_file_goes(db: &mut NativeSqliteConnection, blobs: &mut MemoryBlobStore, case: &str) {
    assert_eq!(queued(db), ["blob-b1"], "{case}");
    clean_up(db, blobs);
    assert!(blobs.is_empty(), "{case}");
    assert_eq!(queued(db), Vec::<String>::new(), "{case}");
}

/// Somebody else deletes the note for good, by itself or with the folder that it is in.
#[test]
fn the_file_of_a_note_that_somebody_else_deleted_goes() {
    for folder in [TRASH, SUB, DEEP] {
        let mut world = World::new();
        world.trust(&CAROL_);
        world.move_note(&ALICE_, folder);
        world.sync_note();
        let mut blobs = holds_download(&mut world.db, NOTE);
        world.delete_note(&CAROL_);
        if folder != TRASH {
            let _ = world.says.insert(folder, None);
        }
        world.restart();
        world.ask_for_proof().unwrap();
        assert!(!world.has_note(), "{folder}");
        assert_file_goes(&mut world.db, &mut blobs, folder);
    }
}

#[test]
fn the_file_of_a_note_that_the_user_deleted_goes() {
    let mut db = open_db();
    seed_document_stub(&mut db, DOCUMENTS_APP_KIND, "loc-1", "doc-1");
    let mut blobs = holds_download(&mut db, "loc-1");
    purge_local_document_rows(&mut db, "loc-1").unwrap();
    assert_file_goes(&mut db, &mut blobs, "purged here");
}

#[test]
fn the_file_of_an_adopted_duplicate_goes() {
    let mut db = open_db();
    seed_document_stub(&mut db, "note", "doc-1", "doc-1");
    let mut blobs = holds_download(&mut db, "doc-1");
    assert!(discard_unedited_discovery_shell(&mut db, "note", "loc-1", "doc-1").unwrap());
    assert_file_goes(&mut db, &mut blobs, "a listed copy");

    let (mine, mut db) = ("self_contact_v1_made-here", open_db());
    seed_settled_doc(&mut db, DOCUMENTS_APP_KIND, mine, "doc-mine", &[]);
    seed_document_stub(&mut db, DOCUMENTS_APP_KIND, "doc-1", "doc-1");
    replace_document_container_links(&mut db, "doc-1", &["ctr-1"], NOW).unwrap();
    let served = get_document(&mut db, DOCUMENTS_APP_KIND, "doc-1").unwrap();
    let mut blobs = holds_download(&mut db, mine);
    let is_gone = discard_unedited_auto_self_contact_duplicate(
        &mut db,
        DOCUMENTS_APP_KIND,
        mine,
        &served.unwrap(),
        "ctr-1",
    );
    assert!(is_gone.unwrap());
    assert_file_goes(&mut db, &mut blobs, "the user's own contact");
}

fn seed_file_with_thumbnails(
    db: &mut NativeSqliteConnection,
    blobs: &mut dyn BlobStorePort,
    key: &str,
) -> [String; 2] {
    use tearleads_client::repos::blob_thumbnails::{
        BlobThumbnailRecord, BlobThumbnailStatus, blob_thumbnail_storage_keys,
        record_blob_thumbnail,
    };

    let thumbs = blob_thumbnail_storage_keys(key);
    blobs.write_blob(key, FILE).unwrap();
    blobs.write_blob(&thumbs[0], b"sm").unwrap();
    blobs.write_blob(&thumbs[1], b"lg").unwrap();
    record_blob_thumbnail(
        db,
        &BlobThumbnailRecord {
            storage_key: key.to_owned(),
            status: BlobThumbnailStatus::Ready,
            mime_type: Some("image/webp".to_owned()),
            renderer_version: 1,
            attempt_count: 0,
            next_retry_at_ms: None,
        },
    )
    .unwrap();
    thumbs
}

#[test]
fn reclaiming_an_unnamed_file_also_removes_its_thumbnails_and_row() {
    use tearleads_client::repos::blob_thumbnails::get_blob_thumbnail;

    let mut db = open_db();
    let mut blobs = MemoryBlobStore::new();
    let key = "blob-b1";
    let [small, large] = seed_file_with_thumbnails(&mut db, &mut blobs, key);

    // Still referenced by another document: neither the file nor its thumbnails go.
    seed_document_stub(&mut db, DOCUMENTS_APP_KIND, "loc-keep", "doc-keep");
    upsert_attachment_blob_projection(&mut db, &settled("loc-keep", "s1", key, Some("b1")))
        .unwrap();
    queue(&mut db, key);
    clean_up(&mut db, &mut blobs);
    assert!(blobs.read_blob(&small).unwrap().is_some());
    assert!(blobs.read_blob(&large).unwrap().is_some());
    assert!(get_blob_thumbnail(&mut db, key).unwrap().is_some());

    // Once unreferenced, reclaiming the source deletes both thumbnail blobs and the row.
    purge_local_document_rows(&mut db, "loc-keep").unwrap();
    clean_up(&mut db, &mut blobs);
    assert!(blobs.read_blob(key).unwrap().is_none());
    assert!(blobs.read_blob(&small).unwrap().is_none());
    assert!(blobs.read_blob(&large).unwrap().is_none());
    assert_eq!(get_blob_thumbnail(&mut db, key).unwrap(), None);
}

#[test]
fn a_thumbnail_that_cannot_be_deleted_stays_tracked_and_retries() {
    use tearleads_client::repos::blob_thumbnails::{BlobThumbnailStatus, get_blob_thumbnail};

    let (mut db, mut blobs) = (open_db(), FaultyStore::default());
    let key = "blob-b1";
    let [small, large] = seed_file_with_thumbnails(&mut db, &mut blobs, key);
    queue(&mut db, key);

    blobs.undeletable = Some("blob-b1@large");
    clean_up(&mut db, &mut blobs);
    assert_eq!(blobs.files.raw_bytes(key), None);
    assert_eq!(blobs.files.raw_bytes(&small), None);
    assert_eq!(blobs.files.raw_bytes(&large), Some(b"lg".as_slice()));
    // Row stays tracked as non-ready and the reclaim stays queued to retry.
    assert_eq!(
        get_blob_thumbnail(&mut db, key).unwrap().unwrap().status,
        BlobThumbnailStatus::Retryable
    );
    assert_eq!(queued(&mut db), [key]);

    // Once the store recovers, the next pass removes the remaining file and row.
    blobs.undeletable = None;
    clean_up(&mut db, &mut blobs);
    assert_eq!(blobs.files.raw_bytes(&large), None);
    assert_eq!(get_blob_thumbnail(&mut db, key).unwrap(), None);
    assert_eq!(queued(&mut db), Vec::<String>::new());
}
