//! A note's local copy that starts again must not go on under a writer number that
//! the server already knows.
//!
//! The number comes from the runtime's seed, the user, the note's local name, and
//! its salt. The count comes from the stored history. If the history is gone or
//! older and the number is the same, the next edit takes numbers that other changes
//! have. Every device then keeps the one of the two that it had first, for good.

#![allow(clippy::unwrap_used)]

use loro::LoroDoc;
use tearleads_client::repos::documents::{delete_document_local_records, get_document};
use tearleads_client::repos::history::{DocumentHistoryUpdate, list_queued_history_updates};
use tearleads_client::repos::watermarks::ContainerSyncLane;
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_sqlite::NativeSqliteConnection;

use super::resolve_document_peer_id_with_seed;
use crate::backup::pipeline::{export_local_backup, restore_local_backup};
use crate::backup::{
    BackupSourceMetadata, EngineBackupError, ExportLocalBackupOptions, RestoreLocalBackupOptions,
};
use crate::blobs::{MemoryBlobStore, PureRustBulkCrypto};
use crate::crdt::document_shape::read_document_text;
use crate::crdt::{
    create_document_with_peer_id, decode_base64, decode_version_vector, import_update_slice,
};
use crate::editing::{
    CONTAINER_METADATA_APP_KIND, DocumentSessionCommitMode, DocumentSessionEdit,
    DocumentSessionManager, OpenDocumentSessionOptions, rename_container,
};
use crate::sync::containers_docs::apply_document_lane_page;
use crate::sync::containers_types::DocumentLaneCrawlOutcome;
use crate::sync::containers_wire::ContainerDocumentSummaryWire;
use crate::sync::executor_trust::NoopRng;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, seed_container};

const NOTE: &str = "d-note";
const SEED: &str = "the seed that the browser kept";
const NOW: &str = "2026-06-01T00:00:00.000Z";

fn empty_database() -> NativeSqliteConnection {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut conn, 1_000).unwrap();
    conn
}

/// The server lists the note in a folder that this device has.
fn list_note(conn: &mut NativeSqliteConnection, random: u8) {
    seed_container(conn, "folder", "org-1", Some("root"), false);
    let item = ContainerDocumentSummaryWire {
        id: NOTE.to_owned(),
        linked_container_ids: vec!["folder".to_owned()],
        current_access_epoch: 1,
        current_access_state_hash: "mh-1".to_owned(),
        effective_access_level: "admin".to_owned(),
        update_count: 1,
        created_at: NOW.to_owned(),
        updated_at: NOW.to_owned(),
    };
    let applied = apply_document_lane_page(
        conn,
        &mut TestRng(random),
        "folder",
        &ContainerSyncLane::Documents("folder".to_owned()),
        "documents",
        &[item],
        &[],
        None,
        None,
        NOW,
        &mut DocumentLaneCrawlOutcome::default(),
    )
    .unwrap();
    assert!(applied);
}

/// The number under which the next edit of the note is written.
fn writer_number(conn: &mut NativeSqliteConnection) -> u64 {
    assert!(get_document(conn, "documents", NOTE).unwrap().is_some());
    resolve_document_peer_id_with_seed(conn, "documents", NOTE, Some(SEED), 1, "user-1").unwrap()
}

/// Types `text` into the note as the app does.
fn write(conn: &mut NativeSqliteConnection, random: u8, text: &str) {
    let mut sessions = DocumentSessionManager::new();
    let number = writer_number(conn);
    let mut rng = TestRng(random);
    let _ = sessions
        .open_session(
            conn,
            &mut rng,
            &OpenDocumentSessionOptions::new(NOTE, number, NOW),
        )
        .unwrap();
    let _ = sessions
        .apply_edit(
            conn,
            &mut rng,
            NOTE,
            &DocumentSessionEdit::SetText {
                text: text.to_owned(),
            },
            DocumentSessionCommitMode::Immediate,
            NOW,
        )
        .unwrap();
}

fn waiting(conn: &mut NativeSqliteConnection) -> Vec<DocumentHistoryUpdate> {
    list_queued_history_updates(conn, "documents", NOTE).unwrap()
}

/// Another device takes over what this one has sent.
fn receive(doc: &LoroDoc, updates: &[DocumentHistoryUpdate]) -> Result<(), String> {
    for update in updates {
        let bytes = decode_base64(&update.update_data).unwrap();
        import_update_slice(doc, &bytes).map_err(|err| err.to_string())?;
    }
    Ok(())
}

fn back_up(conn: &mut NativeSqliteConnection) -> Vec<u8> {
    export_local_backup(
        conn,
        &mut MemoryBlobStore::new(),
        &PureRustBulkCrypto,
        &mut TestRng(14),
        &ExportLocalBackupOptions {
            password: None,
            kdf_iterations: None,
            include_blobs: false,
            created_at: NOW,
            source: BackupSourceMetadata {
                database_id: None,
                signing_fingerprint: None,
                user_agent: None,
            },
        },
    )
    .unwrap()
    .bytes
}

const RESTORE: RestoreLocalBackupOptions<'static> = RestoreLocalBackupOptions {
    password: None,
    trust_domain: None,
    now_iso: NOW,
};

fn restore(conn: &mut NativeSqliteConnection, random: u8, backup: &[u8]) {
    let _ = restore_local_backup(
        conn,
        &mut MemoryBlobStore::new(),
        &PureRustBulkCrypto,
        &mut TestRng(random),
        &FixedClock(1_781_518_830_000),
        backup,
        &RESTORE,
    )
    .unwrap();
}

#[test]
fn a_note_in_a_new_database_gets_another_number() {
    // Another open tab, or a phone restored from the system's backup, keeps its seed
    // when the database is replaced.
    let mut before = empty_database();
    list_note(&mut before, 1);
    let mut after = empty_database();
    list_note(&mut after, 2);

    assert_ne!(writer_number(&mut after), writer_number(&mut before));
}

#[test]
fn a_discarded_note_that_is_listed_again_gets_another_number() {
    let mut conn = empty_database();
    list_note(&mut conn, 1);
    let before = writer_number(&mut conn);

    assert!(delete_document_local_records(&mut conn, "documents", NOTE).unwrap());
    list_note(&mut conn, 2);

    assert_ne!(writer_number(&mut conn), before);
}

#[test]
fn a_note_that_is_only_listed_again_keeps_its_number() {
    // A new number for every listing would grow each note's version without end.
    let mut conn = empty_database();
    list_note(&mut conn, 1);
    let before = writer_number(&mut conn);

    list_note(&mut conn, 2);

    assert_eq!(writer_number(&mut conn), before);
}

#[test]
fn text_typed_after_a_restore_reaches_a_device_that_has_the_later_text() {
    let dir = TempTestDir::new("restored-note-text");
    let mut conn = open_chacha_db(&dir, "device.db", 0x66);
    list_note(&mut conn, 1);
    write(&mut conn, 2, "start");
    let backup = back_up(&mut conn);
    write(&mut conn, 3, "start, sent later");
    let other = create_document_with_peer_id(9).unwrap();
    receive(&other, &waiting(&mut conn)).unwrap();

    restore(&mut conn, 4, &backup);
    write(&mut conn, 5, "start, typed after the restore");

    // The other device refuses a change whose numbers it knows with another content.
    assert_eq!(receive(&other, &waiting(&mut conn)), Ok(()));
    let text = read_document_text(&other);
    for part in ["start", ", sent later", ", typed after the restore"] {
        assert!(text.contains(part), "{part:?} is missing in {text:?}");
    }
}

#[test]
fn an_edit_that_waits_in_the_backup_stays_as_it_was_written() {
    let dir = TempTestDir::new("restored-note-waiting");
    let mut conn = open_chacha_db(&dir, "device.db", 0x67);
    list_note(&mut conn, 1);
    write(&mut conn, 2, "waits in the backup");
    let before = waiting(&mut conn);
    let backup = back_up(&mut conn);

    restore(&mut conn, 4, &backup);

    assert_eq!(before.len(), 1);
    assert_eq!(waiting(&mut conn), before);
}

#[test]
fn every_restore_of_a_backup_gives_every_record_a_new_number() {
    let dir = TempTestDir::new("restored-twice");
    let mut conn = open_chacha_db(&dir, "device.db", 0x68);
    list_note(&mut conn, 1);
    rename_folder(&mut conn, 2);
    let backup = back_up(&mut conn);
    let mut numbers = vec![writer_number(&mut conn)];
    let mut salts = vec![folder_salt(&mut conn)];

    for random in [3, 4] {
        restore(&mut conn, random, &backup);
        let number = writer_number(&mut conn);
        assert!(!numbers.contains(&number));
        numbers.push(number);
        let salt = folder_salt(&mut conn);
        assert!(!salts.contains(&salt));
        salts.push(salt);
    }
}

#[test]
fn a_restore_without_random_bytes_changes_nothing() {
    let dir = TempTestDir::new("restored-without-random");
    let mut conn = open_chacha_db(&dir, "device.db", 0x69);
    list_note(&mut conn, 1);
    let backup = back_up(&mut conn);
    write(&mut conn, 2, "written after the backup");
    let before = waiting(&mut conn);

    let refused = restore_local_backup(
        &mut conn,
        &mut MemoryBlobStore::new(),
        &PureRustBulkCrypto,
        &mut NoopRng,
        &FixedClock(1_781_518_830_000),
        &backup,
        &RESTORE,
    );

    assert!(matches!(refused, Err(EngineBackupError::Port(_))));
    assert_eq!(waiting(&mut conn), before);
}

fn rename_folder(conn: &mut NativeSqliteConnection, random: u8) {
    let _ = rename_container(conn, &mut TestRng(random), "folder", "Renamed", 77, NOW).unwrap();
}

fn folder_salt(conn: &mut NativeSqliteConnection) -> Option<String> {
    get_document(conn, CONTAINER_METADATA_APP_KIND, "folder")
        .unwrap()
        .unwrap()
        .peer_salt
}

#[test]
fn a_folder_renamed_before_its_name_was_read_is_written_under_a_new_number() {
    let mut numbers = Vec::new();
    for random in [1, 2] {
        let mut conn = empty_database();
        seed_container(&mut conn, "folder", "org-1", Some("root"), false);
        rename_folder(&mut conn, random);
        let row = get_document(&mut conn, CONTAINER_METADATA_APP_KIND, "folder")
            .unwrap()
            .unwrap();
        let version = decode_version_vector(Some(&row.snapshot_end_version)).unwrap();
        let writers: Vec<u64> = version.keys().copied().collect();
        assert_eq!(writers.len(), 1);
        numbers.extend(writers);
        // Later changes of the name go under a number from the same new salt.
        assert!(row.peer_salt.is_some());
    }
    assert!(!numbers.contains(&77));
    assert_ne!(numbers.first(), numbers.last());
}
