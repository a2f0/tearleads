#![allow(clippy::unwrap_used)]

//! A backup from before a repair is repaired when it is restored.

use tearleads_client::ports::{SqlQuery, StoragePort};
use tearleads_client::repos::documents::get_document;
use tearleads_client::repos::watermarks::list_owed_document_lane_containers;
use tearleads_client::schema::run_local_repairs;
use tearleads_sqlite::NativeSqliteConnection;

use crate::backup::decoder::decode_backup_archive;
use crate::backup::pipeline::{export_local_backup, restore_local_backup};
use crate::backup::{BackupSourceMetadata, ExportLocalBackupOptions, RestoreLocalBackupOptions};
use crate::blobs::{MemoryBlobStore, PureRustBulkCrypto};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

#[test]
fn a_restored_backup_is_repaired_whatever_was_repaired_before() {
    let dir = TempTestDir::new("backup-before-repair");
    let query = |sql: &str| SqlQuery {
        sql: sql.to_owned(),
        bindings: Vec::new(),
    };
    let hash = "a".repeat(64);
    let mut src = open_chacha_db(&dir, "src.db", 0x64);
    run_local_repairs(&mut src, 1_000);
    // As an earlier build leaves a repaired database that it wrote to again: the
    // epoch is the key's, 3, and not the manifest's.
    for sql in [
        r#"INSERT INTO "containers" (id, organization_id, metadata_document_id,
             local_created_at, local_updated_at, server_created_at)
           VALUES ('folder', 'org', 'm-folder', '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z')"#,
        &format!(
            r#"INSERT INTO "documents"
             (app_kind, local_id, document_id, access_epoch, access_state_hash, updated_at)
           VALUES ('documents', 'note', 'd-note', 3, '{hash}', '2026-06-01T00:00:00.000Z')"#
        ),
        &format!(
            r#"INSERT INTO "access_manifest_checkpoints"
             (object_kind, organization_id, object_id, epoch, manifest_hash, updated_at)
           VALUES ('document', 'org', 'd-note', 1, '{hash}', '2026-06-01T00:00:00.000Z')"#
        ),
        r#"INSERT INTO "document_container_projection" (document_id, container_id, updated_at)
           VALUES ('d-note', 'folder', '2026-06-01T00:00:00.000Z')"#,
        // That build was also older than three tables which this one uses.
        r#"DROP TABLE "container_restorations""#,
        r#"DROP TABLE "document_lane_revalidations""#,
        r#"DROP TABLE "container_hydration_tombstones""#,
    ] {
        let _ = src.exec(&query(sql)).unwrap();
    }
    let mut blobs = MemoryBlobStore::new();
    let exported = export_local_backup(
        &mut src,
        &mut blobs,
        &PureRustBulkCrypto,
        &mut TestRng(13),
        &ExportLocalBackupOptions {
            password: None,
            kdf_iterations: None,
            include_blobs: false,
            created_at: "2026-06-15T10:00:00.000Z",
            source: BackupSourceMetadata {
                database_id: None,
                signing_fingerprint: None,
                user_agent: None,
            },
        },
    )
    .unwrap();

    let archive = decode_backup_archive(&PureRustBulkCrypto, &exported.bytes, None).unwrap();
    assert!(
        archive
            .tables
            .iter()
            .all(|table| table.name != "local_repairs")
    );

    let mut dst = open_chacha_db(&dir, "dst.db", 0x65);
    run_local_repairs(&mut dst, 1_000);
    let _ = restore_local_backup(
        &mut dst,
        &mut blobs,
        &PureRustBulkCrypto,
        &mut TestRng(31),
        &FixedClock(1_781_518_830_000),
        &exported.bytes,
        &RestoreLocalBackupOptions {
            password: None,
            trust_domain: None,
            now_iso: "2026-06-15T10:00:00.000Z",
        },
    )
    .unwrap();
    let note = get_document(&mut dst, "documents", "note")
        .unwrap()
        .unwrap();
    assert_eq!(note.access_epoch, 1);
    assert_eq!(
        list_owed_document_lane_containers(&mut dst).unwrap(),
        ["folder"]
    );
}

#[test]
fn restoring_backup_drops_container_signed_places() {
    use tearleads_client::backup::table::{BackupRow, BackupSqlValue, BackupTable};
    use tearleads_client::repos::listed_places::{compare_listed_place, find_listed_place};
    use tearleads_client::repos::typed_places::save_signed_place;

    use crate::backup::database::restore_backup_database;

    let dir = TempTestDir::new("backup-signed-places");
    let assert_no_places = |db: &mut NativeSqliteConnection, when: &str| {
        let signed = SqlQuery {
            sql: "SELECT id FROM container_signed_places".to_owned(),
            bindings: Vec::new(),
        };
        assert!(db.exec(&signed).unwrap().rows.is_empty(), "{when}");
        assert_eq!(find_listed_place(db, "folder").unwrap(), None, "{when}");
    };
    let mut src = open_chacha_db(&dir, "src.db", 0x66);
    save_signed_place(&mut src, "folder", None, r#"["user:alice","user:revoked"]"#).unwrap();
    let _ = compare_listed_place(&mut src, "folder", Some("elsewhere")).unwrap();
    let mut blobs = MemoryBlobStore::new();
    let exported = export_local_backup(
        &mut src,
        &mut blobs,
        &PureRustBulkCrypto,
        &mut TestRng(19),
        &ExportLocalBackupOptions {
            password: None,
            kdf_iterations: None,
            include_blobs: false,
            created_at: "2026-06-15T10:00:00.000Z",
            source: BackupSourceMetadata {
                database_id: None,
                signing_fingerprint: None,
                user_agent: None,
            },
        },
    )
    .unwrap();

    let archive = decode_backup_archive(&PureRustBulkCrypto, &exported.bytes, None).unwrap();
    assert!(
        archive.tables.iter().all(
            |table| !["container_signed_places", "container_listed_places"]
                .contains(&table.name.as_str())
        ),
        "container_signed_places must not be exported in backups"
    );

    let mut dst = open_chacha_db(&dir, "dst.db", 0x67);
    save_signed_place(&mut dst, "folder", None, r#"["user:alice","user:revoked"]"#).unwrap();
    let _ = compare_listed_place(&mut dst, "folder", Some("elsewhere")).unwrap();
    let _ = restore_local_backup(
        &mut dst,
        &mut blobs,
        &PureRustBulkCrypto,
        &mut TestRng(37),
        &FixedClock(1_781_518_830_000),
        &exported.bytes,
        &RestoreLocalBackupOptions {
            password: None,
            trust_domain: None,
            now_iso: "2026-06-15T10:00:00.000Z",
        },
    )
    .unwrap();
    assert_no_places(&mut dst, "after a restore");

    // Even an archive that contains them must not restore them.
    let text = |value: &str| BackupSqlValue::String(value.to_owned());
    let readers = text(r#"["user:alice","user:revoked"]"#);
    let mut legacy_tables = archive.tables;
    for (name, more) in [
        ("container_signed_places", Some(("readers", readers))),
        ("container_listed_places", None),
    ] {
        let mut row = vec![("id", text("folder")), ("parent_id", BackupSqlValue::Null)];
        row.extend(more);
        let fields = row
            .into_iter()
            .map(|(column, value)| (column.to_owned(), value));
        let fields: Vec<(String, BackupSqlValue)> = fields.collect();
        let columns: Vec<String> = fields.iter().map(|(column, _)| column.clone()).collect();
        legacy_tables.push(BackupTable {
            name: name.to_owned(),
            sql: format!(
                r#"CREATE TABLE "{name}" ("{}" text)"#,
                columns.join(r#"" text, ""#)
            ),
            columns,
            rows: vec![BackupRow { fields }],
        });
    }
    let _ = restore_backup_database(
        &mut dst,
        &legacy_tables,
        &archive.indexes,
        &[],
        "peer-salt",
        1_781_518_830_000,
        "2026-06-15T10:00:00.000Z",
    )
    .unwrap();
    assert_no_places(&mut dst, "after the restore of an archive that holds them");
}

/// The history of a restored note can need a file that was not needed when the backup
/// was made, or before the restore.
#[test]
fn a_restore_leaves_no_file_to_be_deleted() {
    use tearleads_client::backup::table::{BackupRow, BackupSqlValue, BackupTable};
    use tearleads_client::repos::unused_files::{
        list_orphan_blob_reclaims, queue_orphan_blob_reclaims,
    };

    use crate::backup::database::{read_backup_database, restore_backup_database};

    const QUEUE: &str = "document_orphan_blob_reclaims";
    let dir = TempTestDir::new("backup-unused-files");
    let mut src = open_chacha_db(&dir, "src.db", 0x68);
    let mut dst = open_chacha_db(&dir, "dst.db", 0x69);
    queue_orphan_blob_reclaims(&mut src, &["blob-of-the-backup".to_owned()]).unwrap();
    queue_orphan_blob_reclaims(&mut dst, &["blob-of-this-device".to_owned()]).unwrap();

    let mut saved = read_backup_database(&mut src).unwrap();
    assert!(saved.tables.iter().all(|table| table.name != QUEUE));
    // A backup of an earlier build holds the queue.
    let field = BackupSqlValue::String("blob-of-the-backup".to_owned());
    saved.tables.push(BackupTable {
        name: QUEUE.to_owned(),
        sql: format!(r#"CREATE TABLE "{QUEUE}" ("storage_key" TEXT NOT NULL PRIMARY KEY)"#),
        columns: vec!["storage_key".to_owned()],
        rows: vec![BackupRow {
            fields: vec![("storage_key".to_owned(), field)],
        }],
    });
    let _ = restore_backup_database(
        &mut dst,
        &saved.tables,
        &saved.indexes,
        &[],
        "peer-salt",
        1_781_518_830_000,
        "2026-06-15T10:00:00.000Z",
    )
    .unwrap();

    let queued = list_orphan_blob_reclaims(&mut dst, None, 10).unwrap();
    assert_eq!(queued, Vec::<String>::new());
}

#[test]
fn a_restore_clears_thumbnail_rows_and_files_only_on_commit() {
    use tearleads_client::repos::blob_thumbnails::{
        BlobThumbnailRecord, BlobThumbnailStatus, blob_thumbnail_storage_keys, get_blob_thumbnail,
        record_blob_thumbnail,
    };

    use crate::blobs::BlobStorePort;

    let dir = TempTestDir::new("backup-thumbnails");
    let mut src = open_chacha_db(&dir, "src.db", 0x6a);
    let mut dst = open_chacha_db(&dir, "dst.db", 0x6b);
    let mut src_blobs = MemoryBlobStore::new();
    let mut dst_blobs = MemoryBlobStore::new();
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(0x11);
    let clock = FixedClock(1_781_518_830_000);

    let key = "blob-thumb-restore";
    let [small, large] = blob_thumbnail_storage_keys(key);
    dst_blobs.write_blob(&small, b"old-small").unwrap();
    dst_blobs.write_blob(&large, b"old-large").unwrap();
    record_blob_thumbnail(
        &mut dst,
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

    let exported = export_local_backup(
        &mut src,
        &mut src_blobs,
        &crypto,
        &mut rng,
        &ExportLocalBackupOptions {
            password: Some("pw"),
            kdf_iterations: Some(1_000),
            include_blobs: true,
            created_at: "2026-06-15T10:00:00.000Z",
            source: BackupSourceMetadata {
                database_id: None,
                signing_fingerprint: None,
                user_agent: None,
            },
        },
    )
    .unwrap();

    // A failed restore (wrong password) leaves existing thumbnails untouched.
    assert!(
        restore_local_backup(
            &mut dst,
            &mut dst_blobs,
            &crypto,
            &mut rng,
            &clock,
            &exported.bytes,
            &RestoreLocalBackupOptions {
                password: Some("wrong"),
                trust_domain: None,
                now_iso: "2026-06-15T10:01:00.000Z",
            },
        )
        .is_err()
    );
    assert!(get_blob_thumbnail(&mut dst, key).unwrap().is_some());
    assert!(dst_blobs.read_blob(&small).unwrap().is_some());
    assert!(dst_blobs.read_blob(&large).unwrap().is_some());

    // A committed restore clears both the SQLite rows and the thumbnail blobs.
    let _ = restore_local_backup(
        &mut dst,
        &mut dst_blobs,
        &crypto,
        &mut rng,
        &clock,
        &exported.bytes,
        &RestoreLocalBackupOptions {
            password: Some("pw"),
            trust_domain: None,
            now_iso: "2026-06-15T10:02:00.000Z",
        },
    )
    .unwrap();
    assert_eq!(get_blob_thumbnail(&mut dst, key).unwrap(), None);
    assert_eq!(dst_blobs.read_blob(&small).unwrap(), None);
    assert_eq!(dst_blobs.read_blob(&large).unwrap(), None);
}
