#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::attachments::{PendingAttachmentRecord, upsert_pending_attachment};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};
use tearleads_client::repos::container_roles::find_container_role_claim;
use tearleads_client::repos::documents::{DocumentRecord, DocumentSyncFailure, upsert_document};
use tearleads_client::repos::search::search_documents_hybrid;
use tearleads_core::canonical::StringMap;
use tearleads_sqlite::NativeSqliteConnection;

use crate::backup::decoder::decode_backup_archive;
use crate::backup::pipeline::{export_local_backup, restore_local_backup};
use crate::backup::{BackupSourceMetadata, ExportLocalBackupOptions, RestoreLocalBackupOptions};
use crate::blobs::{
    BlobStorePort, EncryptedBlobKey, EncryptedBlobStore, MemoryBlobStore, PureRustBulkCrypto,
};
use crate::crdt::create_document;
use crate::crdt::document_shape::{
    initialize_document_kind, set_document_text, write_structured_fields,
};
use crate::materializer::{DocumentMaterializationInput, materialize_document_projections};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

fn verify_all_6_fts5_after_vacuum(conn: &mut NativeSqliteConnection) {
    conn.exec(&SqlQuery {
        sql: "VACUUM".to_owned(),
        bindings: Vec::new(),
    })
    .unwrap();
    for fts in [
        "document_search_fts_word",
        "document_search_fts_trigram",
        "container_search_fts_word",
        "container_search_fts_trigram",
        "document_calendar_items_fts_word",
        "document_calendar_items_fts_trigram",
    ] {
        conn.exec(&SqlQuery {
            sql: format!(r#"INSERT INTO "{fts}" ("{fts}") VALUES ('integrity-check')"#),
            bindings: Vec::new(),
        })
        .unwrap();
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
                app_kind: "documents".to_owned(),
                local_id: local_id.to_owned(),
                document_id: Some(doc_id.to_owned()),
                access_epoch: 1,
                access_state_hash: None,
                effective_access_level: "admin".to_owned(),
                last_commit_lsn: None,
                pending_base_version: None,
                pull_continuation: None,
                peer_salt: None,
                committed_version: None,
                recovery_generation: 0,
                recovery_document_id: None,
                snapshot_end_version: "vv-1".to_owned(),
                restored_from_backup: false,
                sync_failure: DocumentSyncFailure::None,
                updated_at: "2026-01-01T00:00:00.000Z".to_owned(),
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

    let _ = advance_access_manifest_checkpoint(
        conn,
        &AccessManifestCheckpoint {
            object_kind: "container".to_owned(),
            organization_id: "org-1".to_owned(),
            object_id: "ctr-1".to_owned(),
            epoch: 2,
            manifest_hash: "b".repeat(64),
            updated_at: "2026-01-01T00:00:00.000Z".to_owned(),
        },
    )
    .unwrap();
    conn.exec(&SqlQuery {
        sql: r#"INSERT INTO "user_device_enrollments" (
                  identity_trust_domain, user_id, status, device_id,
                  signing_public_key, signing_private_key,
                  encapsulation_public_key, encapsulation_secret_key,
                  key_epoch_secrets, chain_version, chain_state_hash, updated_at
                ) VALUES ('https://api.test', 'u-src', 'enrolled', 'dev-src', 'a', 'SECRET-SRC', 'c', 'd', '[]', 1, '', '2026-01-01T00:00:00.000Z')"#.to_owned(),
        bindings: Vec::new(),
    })
    .unwrap();
}

fn seed_target_database(dst_conn: &mut NativeSqliteConnection) {
    dst_conn
        .exec(&SqlQuery {
            sql: r#"INSERT INTO "user_device_enrollments" (
                      identity_trust_domain, user_id, status, device_id,
                      signing_public_key, signing_private_key,
                      encapsulation_public_key, encapsulation_secret_key,
                      key_epoch_secrets, chain_version, chain_state_hash, updated_at
                    ) VALUES ('https://api.test', 'u-dst', 'enrolled', 'dev-dst', 'a', 'SECRET-DST', 'c', 'd', '[]', 2, '', '2026-06-01T00:00:00.000Z')"#.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    let _ = advance_access_manifest_checkpoint(
        dst_conn,
        &AccessManifestCheckpoint {
            object_kind: "container".to_owned(),
            organization_id: "org-1".to_owned(),
            object_id: "ctr-1".to_owned(),
            epoch: 5,
            manifest_hash: "f".repeat(64),
            updated_at: "2026-06-01T00:00:00.000Z".to_owned(),
        },
    )
    .unwrap();
    dst_conn
        .exec(&SqlQuery {
            sql: r#"INSERT INTO "document_purge_checkpoints" (
                      document_id, organization_id, document_manifest_hash,
                      purge_event_hash, updated_at
                    ) VALUES ('srv-purged', 'org-1', ?1, ?2, '2026-06-10T00:00:00.000Z')"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text("c".repeat(64)),
                SqlValue::Text("d".repeat(64)),
            ],
        })
        .unwrap();
}

fn assert_target_post_restore_invariants(dst_conn: &mut NativeSqliteConnection) {
    let dev_rows = dst_conn
        .exec(&SqlQuery {
            sql: r#"SELECT device_id FROM "user_device_enrollments""#.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert_eq!(dev_rows.rows.len(), 1);
    assert_eq!(
        dev_rows.rows[0].columns.get("device_id"),
        Some(&SqlValue::Text("dev-dst".to_owned()))
    );

    let cp_rows = dst_conn
        .exec(&SqlQuery {
            sql: r#"SELECT epoch FROM "access_manifest_checkpoints" WHERE object_id = 'ctr-1'"#
                .to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert_eq!(
        cp_rows.rows[0].columns.get("epoch"),
        Some(&SqlValue::Integer(5))
    );

    let doc_rows = dst_conn
        .exec(&SqlQuery {
            sql: r#"SELECT local_id, restored_from_backup, sync_failure_code FROM "documents" ORDER BY local_id ASC"#.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert_eq!(
        doc_rows.rows[0].columns.get("restored_from_backup"),
        Some(&SqlValue::Integer(1))
    );
    assert_eq!(
        doc_rows.rows[1].columns.get("sync_failure_code"),
        Some(&SqlValue::Text("remotely_purged".to_owned()))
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
    let mut src_blobs = EncryptedBlobStore::new(
        MemoryBlobStore::new(),
        PureRustBulkCrypto,
        TestRng(1),
        "ns-src",
        EncryptedBlobKey::RawKey(zeroize::Zeroizing::new([0x41_u8; 32])),
    )
    .unwrap();
    seed_source_database(&mut src_conn, &mut src_blobs);

    let exported = export_local_backup(
        &mut src_conn,
        &mut src_blobs,
        &PureRustBulkCrypto,
        &mut TestRng(2),
        &ExportLocalBackupOptions {
            password: Some("e2e-backup-pass"),
            kdf_iterations: Some(1000),
            include_blobs: true,
            created_at: "2026-06-15T10:20:30.000Z",
            source: BackupSourceMetadata {
                database_id: Some("db-src".to_owned()),
                signing_fingerprint: Some("1122334455667788".to_owned()),
                user_agent: Some("tearleads-rust-engine".to_owned()),
            },
        },
    )
    .unwrap();
    assert_eq!(
        exported.file_name,
        "tearleads-local-backup-112233445566-2026-06-15-102030000.tbu"
    );

    let decoded = decode_backup_archive(
        &PureRustBulkCrypto,
        &exported.bytes,
        Some("e2e-backup-pass"),
    )
    .unwrap();
    assert!(
        !decoded
            .tables
            .iter()
            .any(|t| t.name == "user_device_enrollments")
    );

    let mut dst_conn = open_chacha_db(&dir, "dst.db", 0x22);
    seed_target_database(&mut dst_conn);

    let mut dst_blobs = MemoryBlobStore::new();
    let restored = restore_local_backup(
        &mut dst_conn,
        &mut dst_blobs,
        &PureRustBulkCrypto,
        &mut TestRng(31),
        &FixedClock(1_781_518_830_000),
        &exported.bytes,
        &RestoreLocalBackupOptions {
            password: Some("e2e-backup-pass"),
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
    let no_blobs = export_local_backup(
        &mut src_conn,
        &mut src_blobs,
        &PureRustBulkCrypto,
        &mut TestRng(9),
        &ExportLocalBackupOptions {
            password: None,
            kdf_iterations: None,
            include_blobs: false,
            created_at: "2026-06-15T10:20:30.000Z",
            source: BackupSourceMetadata {
                database_id: None,
                signing_fingerprint: None,
                user_agent: None,
            },
        },
    )
    .unwrap();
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
    src.exec(&SqlQuery {
        sql: sql.to_owned(),
        bindings: Vec::new(),
    })
    .unwrap();
    let mut src_blobs = MemoryBlobStore::new();
    let exported = export_local_backup(
        &mut src,
        &mut src_blobs,
        &PureRustBulkCrypto,
        &mut TestRng(11),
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

    let mut dst = open_chacha_db(&dir, "dst.db", 0x62);
    let _ = restore_local_backup(
        &mut dst,
        &mut src_blobs,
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
    let max_ver = dst
        .exec(&SqlQuery {
            sql: r#"SELECT max(version) AS v FROM "local_schema_migrations""#.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert_eq!(
        max_ver.rows[0].columns.get("v"),
        Some(&SqlValue::Integer(i64::from(
            tearleads_client::schema::LOCAL_SCHEMA_LATEST_VERSION
        )))
    );
}

#[test]
fn restore_applies_not_null_column_default_for_omitted_fields() {
    let dir = TempTestDir::new("backup-not-null-default");
    let mut dst = open_chacha_db(&dir, "dst.db", 0x63);
    let mut blobs = MemoryBlobStore::new();
    let tbl = tearleads_client::backup::table::BackupTable {
        name: "container_search_content".to_owned(),
        sql: r#"CREATE TABLE "container_search_content" ("container_id" TEXT PRIMARY KEY NOT NULL, "name" TEXT NOT NULL DEFAULT 'fallback')"#.to_owned(),
        columns: vec!["container_id".to_owned(), "name".to_owned()],
        rows: vec![tearleads_client::backup::table::BackupRow {
            fields: vec![(
                "container_id".to_owned(),
                tearleads_client::backup::table::BackupSqlValue::String("r1".to_owned()),
            )],
        }],
    };
    let ledger_tbl = super::baseline_ledger_table();
    let (_, archive_with_default) = crate::backup::codec::encode_backup_archive(
        &PureRustBulkCrypto,
        &mut TestRng(12),
        crate::backup::codec::BackupEncodeInput {
            tables: &[tbl, ledger_tbl],
            indexes: &[],
            missing_blob_storage_keys: &[],
            source: &BackupSourceMetadata {
                database_id: None,
                signing_fingerprint: None,
                user_agent: None,
            },
            created_at: "2026-06-15T10:00:00.000Z",
            password: None,
            kdf_iterations: None,
        },
        &[],
    )
    .unwrap();
    let _ = restore_local_backup(
        &mut dst,
        &mut blobs,
        &PureRustBulkCrypto,
        &mut TestRng(31),
        &FixedClock(1_781_518_830_000),
        &archive_with_default,
        &RestoreLocalBackupOptions {
            password: None,
            trust_domain: None,
            now_iso: "2026-06-15T10:00:00.000Z",
        },
    )
    .unwrap();
    let rows = dst
        .exec(&SqlQuery {
            sql: r#"SELECT name FROM "container_search_content" WHERE container_id = 'r1'"#
                .to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert_eq!(
        rows.rows[0].columns.get("name"),
        Some(&SqlValue::Text("fallback".to_owned()))
    );
}

#[test]
fn restore_refuses_ledgerless_user_table_archive_before_writing_blobs() {
    let dir = TempTestDir::new("backup-ledgerless-refusal");
    let mut dst = open_chacha_db(&dir, "dst.db", 0x64);
    let mut blobs = MemoryBlobStore::new();
    seed_source_database(&mut dst, &mut blobs);

    let tbl = tearleads_client::backup::table::BackupTable {
        name: "container_search_content".to_owned(),
        sql: r#"CREATE TABLE "container_search_content" ("container_id" TEXT PRIMARY KEY NOT NULL, "name" TEXT NOT NULL)"#.to_owned(),
        columns: vec!["container_id".to_owned(), "name".to_owned()],
        rows: Vec::new(),
    };
    let (_, archive_without_ledger) = crate::backup::codec::encode_backup_archive(
        &PureRustBulkCrypto,
        &mut TestRng(13),
        crate::backup::codec::BackupEncodeInput {
            tables: &[tbl],
            indexes: &[],
            missing_blob_storage_keys: &[],
            source: &BackupSourceMetadata {
                database_id: None,
                signing_fingerprint: None,
                user_agent: None,
            },
            created_at: "2026-06-15T10:00:00.000Z",
            password: None,
            kdf_iterations: None,
        },
        &[
            crate::backup::BackupArchiveBlob {
                storage_key: "att/photo-grace".to_owned(),
                bytes: b"overwritten-by-invalid-archive".to_vec(),
            },
            crate::backup::BackupArchiveBlob {
                storage_key: "att/should-not-exist".to_owned(),
                bytes: b"never-written".to_vec(),
            },
        ],
    )
    .unwrap();

    let err = restore_local_backup(
        &mut dst,
        &mut blobs,
        &PureRustBulkCrypto,
        &mut TestRng(31),
        &FixedClock(1_781_518_830_000),
        &archive_without_ledger,
        &RestoreLocalBackupOptions {
            password: None,
            trust_domain: None,
            now_iso: "2026-06-15T10:00:00.000Z",
        },
    )
    .unwrap_err();
    assert!(
        matches!(err, crate::backup::EngineBackupError::Validation(_)),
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
    let docs = dst
        .exec(&SqlQuery {
            sql: r#"SELECT COUNT(*) AS c FROM "documents""#.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert_eq!(docs.rows[0].columns.get("c"), Some(&SqlValue::Integer(2)));
}
