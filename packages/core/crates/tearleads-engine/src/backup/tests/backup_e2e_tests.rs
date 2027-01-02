#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::backup::table::{BackupRow, BackupSqlValue, BackupTable};
use tearleads_client::ports::{SqlQuery, SqlRow, SqlValue, StoragePort};
use tearleads_client::repos::attachments::{PendingAttachmentRecord, upsert_pending_attachment};
use tearleads_client::repos::container_roles::find_container_role_claim;
use tearleads_client::repos::documents::{DocumentRecord, upsert_document};
use tearleads_client::repos::search::search_documents_hybrid;
use tearleads_core::canonical::StringMap;
use tearleads_sqlite::NativeSqliteConnection;

use super::backup_file_fixture::{
    EXPORT, RESTORE, back_up, backup_file, empty_table, encrypted_files, export, note_folder_epoch,
    note_purge, restore,
};
use crate::backup::decoder::decode_backup_archive;
use crate::backup::{
    BackupSourceMetadata, EngineBackupError, ExportLocalBackupOptions, RestoreLocalBackupOptions,
};
use crate::blobs::{BlobStorePort, MemoryBlobStore, PureRustBulkCrypto};
use crate::crdt::create_document;
use crate::crdt::document_shape::{
    initialize_document_kind, set_document_text, write_structured_fields,
};
use crate::materializer::{DocumentMaterializationInput, materialize_document_projections};
use crate::test_support::{TempTestDir, open_chacha_db, synced_document};

fn run(conn: &mut NativeSqliteConnection, sql: &str) -> Vec<SqlRow> {
    let query = SqlQuery {
        sql: sql.to_owned(),
        bindings: Vec::new(),
    };
    conn.exec(&query).unwrap().rows
}

fn text(value: &str) -> SqlValue {
    SqlValue::Text(value.to_owned())
}

/// Makes this the device of `user`, whose chain of devices has `version`.
fn enroll(conn: &mut NativeSqliteConnection, user: &str, version: i64, at: &str) {
    let row = format!(
        r#"INSERT INTO "user_device_enrollments" (
             identity_trust_domain, user_id, status, device_id,
             signing_public_key, signing_private_key,
             encapsulation_public_key, encapsulation_secret_key,
             key_epoch_secrets, chain_version, chain_state_hash, updated_at
           ) VALUES ('https://api.test', 'u-{user}', 'enrolled', 'dev-{user}', 'a', 'SECRET-{user}', 'c', 'd', '[]', {version}, '', '{at}')"#
    );
    let _ = run(conn, &row);
}

fn verify_all_6_fts5_after_vacuum(conn: &mut NativeSqliteConnection) {
    let _ = run(conn, "VACUUM");
    for fts in [
        "document_search_fts_word",
        "document_search_fts_trigram",
        "container_search_fts_word",
        "container_search_fts_trigram",
        "document_calendar_items_fts_word",
        "document_calendar_items_fts_trigram",
    ] {
        let check = format!(r#"INSERT INTO "{fts}" ("{fts}") VALUES ('integrity-check')"#);
        let _ = run(conn, &check);
    }
}

fn seed_source_database(conn: &mut NativeSqliteConnection, blob_store: &mut impl BlobStorePort) {
    let contact = create_document(b"bk-src-contact").unwrap();
    initialize_document_kind(&contact, "contact").unwrap();
    let mut patch = StringMap::new();
    patch.insert("firstName".to_owned(), Some("Grace".to_owned()));
    patch.insert("lastName".to_owned(), Some("Hopper".to_owned()));
    write_structured_fields(&contact, &patch).unwrap();
    set_document_text(&contact, "Compiler designer").unwrap();

    for (local_id, doc_id) in [("doc-keep", "srv-keep"), ("doc-purged", "srv-purged")] {
        upsert_document(
            conn,
            &DocumentRecord {
                effective_access_level: "admin".to_owned(),
                snapshot_end_version: "vv-1".to_owned(),
                updated_at: "2026-01-01T00:00:00.000Z".to_owned(),
                ..synced_document("documents", local_id, doc_id)
            },
        )
        .unwrap();
        materialize_document_projections(
            conn,
            &contact,
            &DocumentMaterializationInput {
                local_id,
                document_id: Some(doc_id),
                container_id: Some("ctr-1"),
                organization_id: Some("org-1"),
                icon: None,
                updated_at: "2026-01-01T00:00:00.000Z",
            },
        )
        .unwrap();
    }

    blob_store
        .write_blob("att/photo-grace", b"grace-portrait-bytes")
        .unwrap();
    upsert_pending_attachment(
        conn,
        &PendingAttachmentRecord {
            local_id: "doc-keep".to_owned(),
            slot_id: "slot-1".to_owned(),
            content_sha256: "a".repeat(64),
            storage_key: "att/photo-grace".to_owned(),
            name: "grace.jpg".to_owned(),
            byte_length: 20,
            mime_type: Some("image/jpeg".to_owned()),
            created_at: "2026-01-01T00:00:00.000Z".to_owned(),
            requeued: false,
            upload: None,
        },
    )
    .unwrap();

    note_folder_epoch(conn, "ctr-1", (2, "b"), "2026-01-01T00:00:00.000Z");
    enroll(conn, "src", 1, "2026-01-01T00:00:00.000Z");
}

fn seed_target_database(dst_conn: &mut NativeSqliteConnection) {
    enroll(dst_conn, "dst", 2, "2026-06-01T00:00:00.000Z");
    note_folder_epoch(dst_conn, "ctr-1", (5, "f"), "2026-06-01T00:00:00.000Z");
    note_purge(
        dst_conn,
        "srv-purged",
        ["c", "d"],
        "2026-06-10T00:00:00.000Z",
    );
}

fn assert_target_post_restore_invariants(dst_conn: &mut NativeSqliteConnection) {
    let devices = run(
        dst_conn,
        r#"SELECT device_id FROM "user_device_enrollments""#,
    );
    assert_eq!(devices.len(), 1);
    assert_eq!(devices[0].columns.get("device_id"), Some(&text("dev-dst")));

    let folders = run(
        dst_conn,
        r#"SELECT epoch FROM "access_manifest_checkpoints" WHERE object_id = 'ctr-1'"#,
    );
    assert_eq!(folders[0].columns.get("epoch"), Some(&SqlValue::Integer(5)));

    let documents = run(
        dst_conn,
        r#"SELECT local_id, restored_from_backup, sync_failure_code FROM "documents" ORDER BY local_id ASC"#,
    );
    assert_eq!(
        documents[0].columns.get("restored_from_backup"),
        Some(&SqlValue::Integer(1))
    );
    assert_eq!(
        documents[1].columns.get("sync_failure_code"),
        Some(&text("remotely_purged"))
    );

    assert_eq!(
        search_documents_hybrid(dst_conn, "Hopper", 10).unwrap(),
        vec!["doc-keep"]
    );
    verify_all_6_fts5_after_vacuum(dst_conn);
}

#[test]
fn end_to_end_chacha20_sqlite_export_restore_preserves_anchors_device_tables_and_fts5() {
    let dir = TempTestDir::new("backup-e2e");
    let mut src_conn = open_chacha_db(&dir, "src.db", 0x11);
    let mut src_blobs = encrypted_files("ns-src", 0x41);
    seed_source_database(&mut src_conn, &mut src_blobs);

    let password = Some("e2e-backup-pass");
    let exported = export(
        &mut src_conn,
        &mut src_blobs,
        &ExportLocalBackupOptions {
            password,
            kdf_iterations: Some(1000),
            created_at: "2026-06-15T10:20:30.000Z",
            source: BackupSourceMetadata {
                database_id: Some("db-src".to_owned()),
                signing_fingerprint: Some("1122334455667788".to_owned()),
                user_agent: Some("tearleads-rust-engine".to_owned()),
            },
            ..EXPORT
        },
    );
    assert_eq!(
        exported.file_name,
        "tearleads-local-backup-112233445566-2026-06-15-102030000.tbu"
    );

    let decoded = decode_backup_archive(&PureRustBulkCrypto, &exported.bytes, password).unwrap();
    assert!(
        !decoded
            .tables
            .iter()
            .any(|t| t.name == "user_device_enrollments")
    );

    let mut dst_conn = open_chacha_db(&dir, "dst.db", 0x22);
    seed_target_database(&mut dst_conn);

    let mut dst_blobs = MemoryBlobStore::new();
    let restored = restore(
        &mut dst_conn,
        &mut dst_blobs,
        &exported.bytes,
        &RestoreLocalBackupOptions {
            password,
            trust_domain: Some("https://api.test"),
            now_iso: "2026-06-15T10:20:30.000Z",
        },
    )
    .unwrap();
    assert_eq!(restored.restored_blob_count, 1);
    assert_eq!(restored.rebuilt_fts_tables, 6);
    assert_eq!(
        dst_blobs.read_blob("att/photo-grace").unwrap().as_deref(),
        Some(b"grace-portrait-bytes".as_slice())
    );
    assert_target_post_restore_invariants(&mut dst_conn);

    // `include_blobs: false` omits binary blobs and records them in `missing_blob_storage_keys`.
    let options = ExportLocalBackupOptions {
        include_blobs: false,
        ..EXPORT
    };
    let no_blobs = export(&mut src_conn, &mut src_blobs, &options);
    assert_eq!(no_blobs.manifest.summary.blob_count, 0);
    assert_eq!(no_blobs.manifest.summary.missing_blob_count, 1);
    assert_eq!(
        no_blobs.manifest.missing_blob_storage_keys,
        vec!["att/photo-grace"]
    );
}

/// Makes a database older with `sql`, and restores its backup on another device.
fn restore_older_backup(name: &str, sql: &str) -> (TempTestDir, NativeSqliteConnection) {
    let dir = TempTestDir::new(name);
    let mut src = open_chacha_db(&dir, "src.db", 0x61);
    let _ = run(&mut src, sql);
    let mut src_blobs = MemoryBlobStore::new();
    let file = back_up(&mut src, &mut src_blobs);

    let mut dst = open_chacha_db(&dir, "dst.db", 0x62);
    let _ = restore(&mut dst, &mut src_blobs, &file, &RESTORE).unwrap();
    (dir, dst)
}

/// Nothing opens the database again before the restored folders are listed.
#[test]
fn restore_adds_the_tables_that_the_backup_is_older_than() {
    let older = r#"DROP TABLE "container_role_claims""#;
    let (_dir, mut dst) = restore_older_backup("backup-without-claims", older);
    assert_eq!(find_container_role_claim(&mut dst, "folder").unwrap(), None);
}

#[test]
fn restore_upgrades_behind_v24_ledger() {
    let older = r#"DELETE FROM "local_schema_migrations" WHERE version >= 25"#;
    let (_dir, mut dst) = restore_older_backup("backup-behind-v24", older);
    let ledger = run(
        &mut dst,
        r#"SELECT max(version) AS v FROM "local_schema_migrations""#,
    );
    let latest = i64::from(tearleads_client::schema::LOCAL_SCHEMA_LATEST_VERSION);
    assert_eq!(ledger[0].columns.get("v"), Some(&SqlValue::Integer(latest)));
}

#[test]
fn restore_applies_not_null_column_default_for_omitted_fields() {
    let dir = TempTestDir::new("backup-not-null-default");
    let mut dst = open_chacha_db(&dir, "dst.db", 0x63);
    let mut blobs = MemoryBlobStore::new();
    let row = BackupRow {
        fields: vec![(
            "container_id".to_owned(),
            BackupSqlValue::String("r1".to_owned()),
        )],
    };
    let table = BackupTable {
        rows: vec![row],
        ..empty_table(
            "container_search_content",
            &["container_id", "name"],
            r#"CREATE TABLE "container_search_content" ("container_id" TEXT PRIMARY KEY NOT NULL, "name" TEXT NOT NULL DEFAULT 'fallback')"#,
        )
    };
    let file = backup_file(&[table, super::baseline_ledger_table()], &[]);
    let _ = restore(&mut dst, &mut blobs, &file, &RESTORE).unwrap();
    let rows = run(
        &mut dst,
        r#"SELECT name FROM "container_search_content" WHERE container_id = 'r1'"#,
    );
    assert_eq!(rows[0].columns.get("name"), Some(&text("fallback")));
}

#[test]
fn restore_refuses_ledgerless_user_table_archive_before_writing_blobs() {
    let dir = TempTestDir::new("backup-ledgerless-refusal");
    let mut dst = open_chacha_db(&dir, "dst.db", 0x64);
    let mut blobs = MemoryBlobStore::new();
    seed_source_database(&mut dst, &mut blobs);

    let table = empty_table(
        "container_search_content",
        &["container_id", "name"],
        r#"CREATE TABLE "container_search_content" ("container_id" TEXT PRIMARY KEY NOT NULL, "name" TEXT NOT NULL)"#,
    );
    let file = backup_file(
        &[table],
        &[
            (
                "att/photo-grace",
                b"overwritten-by-invalid-archive".as_slice(),
            ),
            ("att/should-not-exist", b"never-written".as_slice()),
        ],
    );

    let err = restore(&mut dst, &mut blobs, &file, &RESTORE).unwrap_err();
    assert!(
        matches!(err, EngineBackupError::Validation(_)),
        "expected Validation error, got {err:?}"
    );
    assert!(
        err.to_string().contains("local_schema_migrations"),
        "expected ledger error, got {err}"
    );
    assert_eq!(
        blobs.read_blob("att/photo-grace").unwrap().as_deref(),
        Some(b"grace-portrait-bytes".as_slice())
    );
    assert_eq!(blobs.read_blob("att/should-not-exist").unwrap(), None);
    let documents = run(&mut dst, r#"SELECT COUNT(*) AS c FROM "documents""#);
    assert_eq!(documents[0].columns.get("c"), Some(&SqlValue::Integer(2)));
}
