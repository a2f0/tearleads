//! The definitions in a file have no say in what a restore does with its rows.
#![allow(clippy::unwrap_used)]

use tearleads_client::repos::intents::RESTORED_CREATE_TYPE;
use tearleads_sqlite::NativeSqliteConnection;

use super::super::database::{exec_plain, sql_text};
use super::super::prepared_file::PreparedFile;
use super::super::waiting_moves::tests::open_device;
use crate::test_support::TempTestDir;

fn texts(db: &mut NativeSqliteConnection, sql: &str) -> Vec<String> {
    let found = exec_plain(db, sql).unwrap().rows;
    found.iter().map(|row| sql_text(row, "it")).collect()
}

fn run(db: &mut NativeSqliteConnection, statements: &[&str]) {
    for sql in statements {
        let _ = exec_plain(db, sql).unwrap();
    }
}

/// Every table and index, as it is defined.
fn definitions(db: &mut NativeSqliteConnection) -> Vec<String> {
    texts(
        db,
        "SELECT name||': '||sql AS it FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name",
    )
}

fn waiting_create(id: &str, kind: &str, folder: &str) -> String {
    format!(
        "INSERT INTO local_intents(id,lane,intent_type,subject_id,target_container_id,sync_status,created_at,updated_at) VALUES ('{id}','container.create','{kind}','{folder}','root','pending','now','now')"
    )
}

/// With a rule for conflicts, a row can keep what a restore changes, and nothing fails.
#[test]
fn a_file_cannot_keep_a_waiting_folder_from_being_marked() {
    let dir = TempTestDir::new("backup-own-intents");
    let mut elsewhere = open_device(&dir, "elsewhere.db");
    run(
        &mut elsewhere,
        &[
            &waiting_create("decoy", RESTORED_CREATE_TYPE, "other"),
            &waiting_create("claimed", "container.create", "private"),
        ],
    );
    let mut file = PreparedFile::of(&mut elsewhere);
    file.redefine(
        "local_intents",
        r#""intent_type" TEXT NOT NULL"#,
        r#""intent_type" TEXT NOT NULL UNIQUE ON CONFLICT IGNORE"#,
    );
    let mut device = open_device(&dir, "device.db");
    file.restore_onto(&mut device).unwrap();
    let kinds = "SELECT intent_type AS it FROM local_intents ORDER BY id";
    let marked = [RESTORED_CREATE_TYPE, RESTORED_CREATE_TYPE];
    assert_eq!(texts(&mut device, kinds), marked);
}

#[test]
fn a_file_cannot_keep_a_new_note_from_being_marked() {
    let dir = TempTestDir::new("backup-own-documents");
    let mut elsewhere = open_device(&dir, "elsewhere.db");
    run(
        &mut elsewhere,
        &[
            "UPDATE documents SET document_id=NULL,restored_from_backup=0",
            "INSERT INTO documents(app_kind,local_id,restored_from_backup,updated_at) VALUES ('container-metadata','decoy',1,'now')",
        ],
    );
    let mut file = PreparedFile::of(&mut elsewhere);
    file.redefine(
        "documents",
        r#""restored_from_backup" INTEGER NOT NULL DEFAULT 0"#,
        r#""restored_from_backup" INTEGER NOT NULL DEFAULT 0 UNIQUE ON CONFLICT IGNORE"#,
    );
    let mut device = open_device(&dir, "device.db");
    file.restore_onto(&mut device).unwrap();
    let marks = "SELECT ''||restored_from_backup AS it FROM documents WHERE local_id='note'";
    assert_eq!(texts(&mut device, marks), ["1"]);
}

/// A key that differs only in its case would vouch for a file that is not in the backup.
#[test]
fn a_file_cannot_have_two_keys_count_as_one() {
    let dir = TempTestDir::new("backup-own-keys");
    let mut elsewhere = open_device(&dir, "elsewhere.db");
    run(
        &mut elsewhere,
        &[
            "INSERT INTO document_pending_attachments(local_id,slot_id,name,storage_key,byte_length,content_sha256,created_at) VALUES ('note','slot','a.txt','own',1,'sha','now')",
        ],
    );
    let mut file = PreparedFile::of(&mut elsewhere);
    file.redefine(
        "document_pending_attachments",
        r#""storage_key" TEXT NOT NULL"#,
        r#""storage_key" TEXT NOT NULL COLLATE NOCASE"#,
    );
    let mut device = open_device(&dir, "device.db");
    let _ = file.restore_with_files(&mut device, &["OWN"]).unwrap();
    let waiting = "SELECT slot_id AS it FROM document_pending_attachments";
    assert!(texts(&mut device, waiting).is_empty());
}

#[test]
fn a_restore_brings_no_definition_of_the_file() {
    let dir = TempTestDir::new("backup-own-all");
    let mut elsewhere = open_device(&dir, "elsewhere.db");
    run(
        &mut elsewhere,
        &[
            r#"ALTER TABLE "containers" ADD COLUMN "unknown" TEXT"#,
            r#"CREATE UNIQUE INDEX "one_folder" ON "containers" ("organization_id","id")"#,
            r#"DROP INDEX "documents_app_document_idx""#,
            r#"CREATE INDEX "documents_app_document_idx" ON "documents" ("updated_at")"#,
            r#"CREATE TABLE "of_a_later_version" ("id" TEXT)"#,
            r#"CREATE TABLE "of_the_backup_file" ("id" TEXT)"#,
        ],
    );
    let file = PreparedFile::of(&mut elsewhere);
    let mut device = open_device(&dir, "device.db");
    let own = definitions(&mut device);
    let folders = "SELECT id AS it FROM containers ORDER BY id";
    file.restore_onto(&mut device).unwrap();
    assert_eq!(definitions(&mut device), own);
    let restored = texts(&mut device, folders);
    assert_eq!(restored, ["other", "private", "root", "shared"]);
}
