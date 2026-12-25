//! What a restore does with the work that waits in the file and stays.
#![allow(clippy::unwrap_used)]

use tearleads_client::repos::attachments::list_pending_attachments;
use tearleads_client::repos::intents::{RESTORED_CREATE_TYPE, list_all_local_intents};
use tearleads_client::repos::typed_places::{save_signed_place, would_wait_for_place};
use tearleads_sqlite::NativeSqliteConnection;

use super::super::database::{exec_plain, sql_text};
use super::super::prepared_file::PreparedFile;
use super::super::waiting_moves::tests::{move_folder, open_device};
use crate::editing::DOCUMENTS_APP_KIND;
use crate::test_support::{TempTestDir, seed_container};

fn rows(db: &mut NativeSqliteConnection, sql: &str, column: &str) -> Vec<String> {
    let found = exec_plain(db, sql).unwrap().rows;
    found.iter().map(|row| sql_text(row, column)).collect()
}

/// Restores a file in which an edit of the note was written at `written` in `folder`, and
/// returns the place that the edit has then.
fn restored_place(db: &mut NativeSqliteConnection, folder: &str, written: &str) -> Vec<String> {
    let place = format!(
        "INSERT OR REPLACE INTO document_typed_places VALUES ('documents','note','{folder}','{written}','shared/root//')"
    );
    let _ = exec_plain(db, &place).unwrap();
    PreparedFile::of(db).restore_onto(db).unwrap();
    rows(db, "SELECT path FROM document_typed_places", "path")
}

/// Whether the edit waits before it goes to "shared", which `reader` can read.
fn waits_for_shared(db: &mut NativeSqliteConnection, reader: &str) -> bool {
    let signed = format!(r#"[["shared","shared/root//",["user:me","{reader}"]]]"#);
    would_wait_for_place(db, DOCUMENTS_APP_KIND, "note", &signed, "me").unwrap()
}

#[test]
fn an_edit_that_a_file_shows_elsewhere_waits_for_the_user() {
    // The file shows the note in "private".
    for (folder, written, kept) in [
        ("private", "private/root//", "private/root//"),
        ("private", "private/other/root//", "/"),
        ("shared", "shared/root//", "/"),
        ("private", "", ""),
    ] {
        let dir = TempTestDir::new("backup-written-place");
        let mut device = open_device(&dir, "device.db");
        let place = restored_place(&mut device, folder, written);
        assert_eq!(place, [kept], "{written}");
        assert!(waits_for_shared(&mut device, "user:bob"), "{written}");
        assert!(!waits_for_shared(&mut device, "user:me"), "{written}");
    }
}

/// The folders above one that somebody else shares have no row on this device.
#[test]
fn an_edit_in_a_folder_of_somebody_else_keeps_its_place() {
    let dir = TempTestDir::new("backup-written-below");
    let mut device = open_device(&dir, "device.db");
    seed_container(&mut device, "private", "org-1", Some("unseen"), true);
    for (written, kept) in [
        ("private/unseen/top//", "private/unseen/top//"),
        ("private/another/top//", "/"),
    ] {
        let place = restored_place(&mut device, "private", written);
        assert_eq!(place, [kept], "{written}");
    }
}

const PENDING: &str = "document_pending_attachments";
const HELD: &str = "document_attachment_blob_projection";

fn put_pending(db: &mut NativeSqliteConnection, slot: &str, key: &str) {
    let row = format!(
        "INSERT INTO {PENDING}(local_id,slot_id,name,storage_key,byte_length,content_sha256,created_at) VALUES ('note','{slot}','a.txt','{key}',1,'sha','now')"
    );
    let _ = exec_plain(db, &row).unwrap();
}

fn put_held(db: &mut NativeSqliteConnection, slot: &str, key: &str, detached: &str) {
    let row = format!(
        "INSERT INTO {HELD}(local_id,slot_id,storage_key,byte_length,content_sha256,updated_at,detached_at) VALUES ('note','{slot}','{key}',1,'sha','now',{detached})"
    );
    let _ = exec_plain(db, &row).unwrap();
}

fn slots(db: &mut NativeSqliteConnection, table: &str) -> Vec<String> {
    let sql = format!("SELECT slot_id FROM {table} ORDER BY slot_id");
    rows(db, &sql, "slot_id")
}

/// A row in the file can name a file that only this device has.
#[test]
fn an_attachment_waits_only_with_its_file() {
    let dir = TempTestDir::new("backup-waiting-file");
    let mut device = open_device(&dir, "device.db");
    let mut elsewhere = open_device(&dir, "elsewhere.db");
    for (slot, key) in [("waits-here", "own-1"), ("in-another-place", "own-2")] {
        put_pending(&mut device, slot, key);
        put_held(&mut device, slot, key, "NULL");
    }
    // This one has been uploaded, and the user has removed the other.
    put_held(&mut device, "sent", "own-3", "NULL");
    put_held(&mut device, "removed-here", "own-4", "'now'");
    for (slot, key, detached) in [
        ("in-the-file", "brought", "NULL"),
        ("waits-here", "own-1", "NULL"),
        ("in-a-new-place", "own-2", "NULL"),
        ("sent", "own-3", "NULL"),
        ("removed", "own-2", "'now'"),
        ("removed-here", "own-4", "'now'"),
    ] {
        put_pending(&mut elsewhere, slot, key);
        put_held(&mut elsewhere, slot, key, detached);
    }
    // The server has this one, so the next sync fetches it again.
    put_held(&mut elsewhere, "sent-from-there", "own-2", "NULL");
    let file = PreparedFile::of(&mut elsewhere);
    let restored = file.restore_with_files(&mut device, &["brought"]).unwrap();
    // Of the four, the user has removed two, and one has been uploaded.
    assert_eq!(restored.dropped_file_count, 1);

    let waiting = slots(&mut device, PENDING);
    assert_eq!(waiting, ["in-the-file", "waits-here"]);
    // A removal is still sent. It cannot bring the file back under a slot of its note.
    let held = format!("SELECT slot_id||'='||storage_key AS held FROM {HELD} ORDER BY slot_id");
    let held = rows(&mut device, &held, "held");
    let kept = [
        "in-the-file=brought",
        "removed=",
        "removed-here=own-4",
        "sent=own-3",
        "waits-here=own-1",
    ];
    assert_eq!(held, kept);
}

/// The file says which note a local ID stands for, and where a new note is.
#[test]
fn a_file_of_this_device_goes_only_to_the_note_that_it_was_in() {
    let other_note = "UPDATE documents SET document_id='doc-shared' WHERE local_id='note'";
    let new_note = "UPDATE documents SET document_id=NULL WHERE local_id='note'";
    // The server gives a new note its ID, so its links have the one of this device.
    let own_links = "UPDATE document_container_projection SET document_id='note'";
    let before = "UPDATE documents SET recovery_document_id='doc-shared' WHERE local_id='note'";
    let links = "UPDATE document_container_projection SET container_id='shared'";
    let note = "UPDATE document_projection SET container_id='shared'";
    let folder = "UPDATE containers SET parent_id='shared' WHERE id='private'";
    for (name, both, only_in_file, stays) in [
        ("the same note", "", "", true),
        ("another note", "", other_note, false),
        ("no note of the server any more", "", new_note, false),
        ("the same new note", new_note, "", true),
        ("a new note, once another one", new_note, before, false),
        ("a new note, linked elsewhere", new_note, links, false),
        ("a new note, shown elsewhere", new_note, note, false),
        ("a new note, its folder elsewhere", new_note, folder, false),
        // The server knows where it is.
        ("the same note, shown elsewhere", "", note, true),
    ] {
        let dir = TempTestDir::new("backup-file-of-note");
        let open = |file_name: &str, changes: &[&str]| {
            let mut db = open_device(&dir, file_name);
            put_pending(&mut db, "slot", "own");
            put_held(&mut db, "slot", "own", "NULL");
            let _ = exec_plain(&mut db, own_links).unwrap();
            for sql in changes.iter().filter(|sql| !sql.is_empty()) {
                let _ = exec_plain(&mut db, sql).unwrap();
            }
            db
        };
        let mut device = open("device.db", &[both]);
        let mut elsewhere = open("elsewhere.db", &[both, only_in_file]);
        let file = PreparedFile::of(&mut elsewhere);
        let restored = file.restore(&mut device).unwrap();
        assert_eq!(restored.dropped_file_count, usize::from(!stays), "{name}");
        let kept: &[&str] = if stays { &["slot"] } else { &[] };
        assert_eq!(slots(&mut device, PENDING), kept, "{name}");
        assert_eq!(slots(&mut device, HELD), kept, "{name}");
    }
}

/// This device knows where a folder of somebody else belongs, and a file never says it.
#[test]
fn a_file_stays_in_a_new_note_in_a_folder_of_somebody_else() {
    let dir = TempTestDir::new("backup-file-below");
    let mut device = open_device(&dir, "device.db");
    seed_container(&mut device, "private", "org-1", Some("unseen"), true);
    save_signed_place(&mut device, "unseen", Some("top"), "[]").unwrap();
    for sql in [
        "UPDATE documents SET document_id=NULL WHERE local_id='note'",
        "UPDATE document_container_projection SET document_id='note'",
    ] {
        let _ = exec_plain(&mut device, sql).unwrap();
    }
    put_pending(&mut device, "slot", "own");
    let file = PreparedFile::of(&mut device);
    file.restore_onto(&mut device).unwrap();
    assert_eq!(slots(&mut device, PENDING), ["slot"]);
}

/// Whoever made the file would know the key.
#[test]
fn a_file_does_not_choose_the_key_of_an_upload() {
    let dir = TempTestDir::new("backup-upload-key");
    let mut device = open_device(&dir, "device.db");
    put_pending(&mut device, "slot", "brought");
    let started = "UPDATE document_pending_attachments SET upload_blob_id='blob',upload_content_key='key',upload_iv='iv',upload_content_key_epoch=1,upload_plaintext_sha256='sha',upload_part_size=1,upload_stage_id='stage'";
    let _ = exec_plain(&mut device, started).unwrap();
    let upload = |db: &mut NativeSqliteConnection| {
        let waiting = list_pending_attachments(db, "note").unwrap();
        waiting[0].upload.clone()
    };
    assert!(upload(&mut device).is_some());

    let file = PreparedFile::of(&mut device);
    let _ = file.restore_with_files(&mut device, &["brought"]).unwrap();
    assert_eq!(upload(&mut device), None);
}

/// Restores a file in which "private" waits to be created in `target`, and is shown in "root".
fn restore_new_folder(dir: &TempTestDir, target: &str) -> NativeSqliteConnection {
    let mut device = open_device(dir, "device.db");
    let create = format!(
        "INSERT INTO local_intents(id,lane,intent_type,subject_id,target_container_id,sync_status,created_at,updated_at) VALUES ('create','container.create','container.create','private','{target}','pending','now','now')"
    );
    let is_new = "UPDATE containers SET server_created_at=NULL WHERE id='private'";
    for sql in [is_new, create.as_str()] {
        let _ = exec_plain(&mut device, sql).unwrap();
    }
    PreparedFile::of(&mut device)
        .restore_onto(&mut device)
        .unwrap();
    device
}

#[test]
fn a_new_folder_is_created_where_the_user_sees_it() {
    let dir = TempTestDir::new("backup-folder-target");
    let mut device = restore_new_folder(&dir, "shared");
    let waiting = list_all_local_intents(&mut device, usize::MAX).unwrap();
    let targets: Vec<&str> = waiting
        .iter()
        .map(|it| it.target_container_id.as_str())
        .collect();
    assert_eq!(targets, ["root"]);
}

/// The mark is still there when the user has moved the folder before the first sync.
#[test]
fn a_new_folder_is_marked_as_one_out_of_a_backup() {
    let dir = TempTestDir::new("backup-marked-folder");
    let mut device = restore_new_folder(&dir, "root");
    move_folder(&mut device, "private", "shared");

    let waiting = list_all_local_intents(&mut device, usize::MAX).unwrap();
    let types: Vec<&str> = waiting.iter().map(|it| it.intent_type.as_str()).collect();
    assert_eq!(types, [RESTORED_CREATE_TYPE]);
}
