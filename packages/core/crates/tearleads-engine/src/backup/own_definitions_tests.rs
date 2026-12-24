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

/// Restores a file that has these `rows`, and defines `column` of `table` with `rule` as well.
/// Returns what `read` finds as "it" afterwards.
fn restored(
    rows: &[&str],
    (table, column, rule): (&str, &str, &str),
    files: &[&str],
    read: &str,
) -> Vec<String> {
    let dir = TempTestDir::new(&format!("backup-own-{table}"));
    let mut elsewhere = open_device(&dir, "elsewhere.db");
    run(&mut elsewhere, rows);
    let mut file = PreparedFile::of(&mut elsewhere);
    file.redefine(table, column, &format!("{column} {rule}"));
    let mut device = open_device(&dir, "device.db");
    let _ = file.restore_with_files(&mut device, files).unwrap();
    texts(&mut device, read)
}

/// With this rule a row can keep what a restore changes, and nothing fails.
const KEEP_THE_ROW: &str = "UNIQUE ON CONFLICT IGNORE";

#[test]
fn a_file_cannot_keep_a_waiting_folder_from_being_marked() {
    let waiting = [
        waiting_create("decoy", RESTORED_CREATE_TYPE, "other"),
        waiting_create("claimed", "container.create", "private"),
    ];
    let kinds = restored(
        &waiting.each_ref().map(String::as_str),
        (
            "local_intents",
            r#""intent_type" TEXT NOT NULL"#,
            KEEP_THE_ROW,
        ),
        &[],
        "SELECT intent_type AS it FROM local_intents ORDER BY id",
    );
    assert_eq!(kinds, [RESTORED_CREATE_TYPE, RESTORED_CREATE_TYPE]);
}

#[test]
fn a_file_cannot_keep_a_new_note_from_being_marked() {
    let marked = r#""restored_from_backup" INTEGER NOT NULL DEFAULT 0"#;
    let marks = restored(
        &[
            "UPDATE documents SET document_id=NULL,restored_from_backup=0",
            "INSERT INTO documents(app_kind,local_id,restored_from_backup,updated_at) VALUES ('container-metadata','decoy',1,'now')",
        ],
        ("documents", marked, KEEP_THE_ROW),
        &[],
        "SELECT ''||restored_from_backup AS it FROM documents WHERE local_id='note'",
    );
    assert_eq!(marks, ["1"]);
}

/// A key that differs only in its case would vouch for a file that is not in the backup.
#[test]
fn a_file_cannot_have_two_keys_count_as_one() {
    let slot = "INSERT INTO document_pending_attachments(local_id,slot_id,name,storage_key,byte_length,content_sha256,created_at) VALUES ('note','slot','a.txt','own',1,'sha','now')";
    let key = r#""storage_key" TEXT NOT NULL"#;
    let waiting = restored(
        &[slot],
        ("document_pending_attachments", key, "COLLATE NOCASE"),
        &["OWN"],
        "SELECT slot_id AS it FROM document_pending_attachments",
    );
    assert!(waiting.is_empty(), "{waiting:?}");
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

/// Its rows would get the default of a column that says something about them.
#[test]
fn a_file_without_a_column_that_is_needed_is_refused() {
    let dir = TempTestDir::new("backup-own-outdated");
    let mut elsewhere = open_device(&dir, "elsewhere.db");
    let without = r#"ALTER TABLE "container_document_tombstone_holds" DROP COLUMN "hidden""#;
    run(&mut elsewhere, &[without]);
    let file = PreparedFile::of(&mut elsewhere);
    let mut device = open_device(&dir, "device.db");
    let error = file.restore_onto(&mut device).unwrap_err().to_string();
    assert!(error.contains("tombstone_holds is obsolete"), "{error}");
}
