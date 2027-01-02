#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::{PortError, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::attachments::{PendingAttachmentRecord, upsert_pending_attachment};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};
use tearleads_client::repos::incidents::{
    SecurityIncidentWrite, append_security_incident, list_security_incidents,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::StringMap;
use tearleads_sqlite::NativeSqliteConnection;

use crate::backup::codec::{BackupEncodeInput, encode_backup_archive};
use crate::backup::pipeline::{export_local_backup, restore_local_backup};
use crate::backup::{
    BackupSourceMetadata, EngineBackupError, ExportLocalBackupOptions, IncidentRecordingOutcome,
    RestoreLocalBackupOptions,
};
use crate::blobs::{BlobError, BlobStorePort, MemoryBlobStore, PureRustBulkCrypto};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

struct CountingBlobStore {
    inner: MemoryBlobStore,
    writes: usize,
}

impl CountingBlobStore {
    fn new() -> Self {
        Self {
            inner: MemoryBlobStore::new(),
            writes: 0,
        }
    }
}

impl BlobStorePort for CountingBlobStore {
    fn read_blob(&mut self, storage_key: &str) -> Result<Option<Vec<u8>>, BlobError> {
        self.inner.read_blob(storage_key)
    }

    fn write_blob(&mut self, storage_key: &str, bytes: &[u8]) -> Result<(), BlobError> {
        self.writes += 1;
        self.inner.write_blob(storage_key, bytes)
    }

    fn delete_blob(&mut self, storage_key: &str) -> Result<(), BlobError> {
        self.inner.delete_blob(storage_key)
    }
}

#[test]
fn same_epoch_access_manifest_equivocation_refuses_before_touching_blobs_or_sqlite() {
    let dir = TempTestDir::new("backup-equivocation");
    let mut src = open_chacha_db(&dir, "src.db", 0x51);
    let _ = advance_access_manifest_checkpoint(
        &mut src,
        &AccessManifestCheckpoint {
            object_kind: "container".to_owned(),
            organization_id: "org-1".to_owned(),
            object_id: "ctr-eq".to_owned(),
            epoch: 5,
            manifest_hash: "1".repeat(64),
            updated_at: "2026-06-01T00:00:00.000Z".to_owned(),
        },
    )
    .unwrap();
    let mut src_blobs = MemoryBlobStore::new();
    src_blobs
        .write_blob("att/eq-blob", b"must-never-land")
        .unwrap();
    upsert_pending_attachment(
        &mut src,
        &PendingAttachmentRecord {
            local_id: "doc-eq".to_owned(),
            slot_id: "slot-eq".to_owned(),
            content_sha256: "e".repeat(64),
            storage_key: "att/eq-blob".to_owned(),
            name: "eq.bin".to_owned(),
            byte_length: 15,
            mime_type: None,
            created_at: "2026-06-01T00:00:00.000Z".to_owned(),
            requeued: false,
            upload: None,
        },
    )
    .unwrap();
    let exported = export_local_backup(
        &mut src,
        &mut src_blobs,
        &PureRustBulkCrypto,
        &mut TestRng(5),
        &ExportLocalBackupOptions {
            password: None,
            kdf_iterations: None,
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

    // Target DB has SAME epoch 5 but a DIFFERENT manifest hash.
    let mut dst = open_chacha_db(&dir, "dst.db", 0x52);
    let _ = advance_access_manifest_checkpoint(
        &mut dst,
        &AccessManifestCheckpoint {
            object_kind: "container".to_owned(),
            organization_id: "org-1".to_owned(),
            object_id: "ctr-eq".to_owned(),
            epoch: 5,
            manifest_hash: "9".repeat(64),
            updated_at: "2026-06-02T00:00:00.000Z".to_owned(),
        },
    )
    .unwrap();
    let mut dst_blobs = CountingBlobStore::new();
    let err = restore_local_backup(
        &mut dst,
        &mut dst_blobs,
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
    .unwrap_err();
    assert!(matches!(err, EngineBackupError::Validation(_)));
    assert_eq!(dst_blobs.writes, 0);
    assert_eq!(dst_blobs.read_blob("att/eq-blob").unwrap(), None);
}

#[test]
fn purge_checkpoint_conflict_refuses_restore_and_records_security_incident() {
    let dir = TempTestDir::new("backup-purge-conflict");
    let mut src = open_chacha_db(&dir, "src.db", 0x31);
    src.exec(&SqlQuery {
        sql: r#"INSERT INTO "document_purge_checkpoints" (
                  document_id, organization_id, document_manifest_hash,
                  purge_event_hash, updated_at
                ) VALUES ('srv-conflict', 'org-1', ?1, ?2, '2026-06-01T00:00:00.000Z')"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text("1".repeat(64)),
            SqlValue::Text("2".repeat(64)),
        ],
    })
    .unwrap();
    let mut src_blobs = MemoryBlobStore::new();
    let exported = export_local_backup(
        &mut src,
        &mut src_blobs,
        &PureRustBulkCrypto,
        &mut TestRng(3),
        &ExportLocalBackupOptions {
            password: None,
            kdf_iterations: None,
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

    let mut dst = open_chacha_db(&dir, "dst.db", 0x32);
    dst.exec(&SqlQuery {
        sql: r#"INSERT INTO "document_purge_checkpoints" (
                  document_id, organization_id, document_manifest_hash,
                  purge_event_hash, updated_at
                ) VALUES ('srv-conflict', 'org-1', ?1, ?2, '2026-06-02T00:00:00.000Z')"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text("3".repeat(64)),
            SqlValue::Text("4".repeat(64)),
        ],
    })
    .unwrap();
    let mut dst_blobs = MemoryBlobStore::new();
    let err = restore_local_backup(
        &mut dst,
        &mut dst_blobs,
        &PureRustBulkCrypto,
        &mut TestRng(31),
        &FixedClock(1_781_518_830_000),
        &exported.bytes,
        &RestoreLocalBackupOptions {
            password: None,
            trust_domain: Some("https://api.test"),
            now_iso: "2026-06-15T10:00:00.000Z",
        },
    )
    .unwrap_err();
    match err {
        EngineBackupError::PurgeConflict(report) => {
            assert_eq!(report.conflict.document_id, "srv-conflict");
            assert!(matches!(
                report.incident_recording,
                IncidentRecordingOutcome::Recorded { .. }
            ));
        }
        other => panic!("expected PurgeConflict, got {other:?}"),
    }
    let incidents = dst
        .exec(&SqlQuery {
            sql: r#"SELECT code, operation, object_id FROM "security_incidents""#.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert_eq!(incidents.rows.len(), 1);
    assert_eq!(
        incidents.rows[0].columns.get("code"),
        Some(&SqlValue::Text("object_mismatch".to_owned()))
    );
}

struct FailOnCreateTable<'a> {
    inner: &'a mut NativeSqliteConnection,
}

impl StoragePort for FailOnCreateTable<'_> {
    fn exec(
        &mut self,
        query: &SqlQuery,
    ) -> Result<tearleads_client::ports::SqlQueryResult, PortError> {
        if query.sql.starts_with(r#"CREATE TABLE "demo_restore""#) {
            return Err(PortError::Io(
                "injected SQLite failure mid-restore".to_owned(),
            ));
        }
        self.inner.exec(query)
    }

    fn exec_many(&mut self, sql: &str, bindings_batch: &[Vec<SqlValue>]) -> Result<u64, PortError> {
        self.inner.exec_many(sql, bindings_batch)
    }
}

#[test]
fn restore_rolls_back_overwritten_and_new_blobs_when_sqlite_restore_fails() {
    let dir = TempTestDir::new("backup-blob-undo");
    let mut conn = open_chacha_db(&dir, "db.db", 0x44);

    let encode_case = |seed,
                       tables: &[tearleads_client::backup::table::BackupTable],
                       blobs: &[crate::backup::BackupArchiveBlob]| {
        encode_backup_archive(
            &PureRustBulkCrypto,
            &mut TestRng(seed),
            BackupEncodeInput {
                tables,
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
            blobs,
        )
        .unwrap()
        .1
    };
    let bad_table = tearleads_client::backup::table::BackupTable {
        name: "bad_tbl".to_owned(),
        sql: "CREATE TABLE bad_tbl (id TEXT); DROP TABLE documents;".to_owned(),
        columns: vec!["id".to_owned()],
        rows: Vec::new(),
    };
    let bad_archive = encode_case(
        7,
        &[bad_table],
        &[crate::backup::BackupArchiveBlob {
            storage_key: "att/never-written".to_owned(),
            bytes: b"should-not-write".to_vec(),
        }],
    );
    let mut blobs = MemoryBlobStore::new();
    blobs.write_blob("att/existing", b"original-bytes").unwrap();
    assert!(matches!(
        restore_local_backup(
            &mut conn,
            &mut blobs,
            &PureRustBulkCrypto,
            &mut TestRng(31),
            &FixedClock(1_781_518_830_000),
            &bad_archive,
            &RestoreLocalBackupOptions {
                password: None,
                trust_domain: None,
                now_iso: "2026-06-15T10:00:00.000Z",
            },
        ),
        Err(EngineBackupError::Validation(_))
    ));
    assert_eq!(blobs.read_blob("att/never-written").unwrap(), None);

    let ok_table = tearleads_client::backup::table::BackupTable {
        name: "demo_restore".to_owned(),
        sql: r#"CREATE TABLE "demo_restore" ("id" TEXT PRIMARY KEY NOT NULL)"#.to_owned(),
        columns: vec!["id".to_owned()],
        rows: Vec::new(),
    };
    let ok_archive = encode_case(
        8,
        &[ok_table, super::baseline_ledger_table()],
        &[
            crate::backup::BackupArchiveBlob {
                storage_key: "att/existing".to_owned(),
                bytes: b"overwritten-bytes".to_vec(),
            },
            crate::backup::BackupArchiveBlob {
                storage_key: "att/brand-new".to_owned(),
                bytes: b"new-bytes".to_vec(),
            },
        ],
    );

    let mut failing = FailOnCreateTable { inner: &mut conn };
    let err = restore_local_backup(
        &mut failing,
        &mut blobs,
        &PureRustBulkCrypto,
        &mut TestRng(31),
        &FixedClock(1_781_518_830_000),
        &ok_archive,
        &RestoreLocalBackupOptions {
            password: None,
            trust_domain: None,
            now_iso: "2026-06-15T10:00:00.000Z",
        },
    )
    .unwrap_err();
    assert!(matches!(err, EngineBackupError::Port(_)));
    assert_eq!(
        blobs.read_blob("att/existing").unwrap().as_deref(),
        Some(b"original-bytes".as_slice())
    );
    assert_eq!(blobs.read_blob("att/brand-new").unwrap(), None);
}

fn incident_at(time: &str, occurrence_count: i64) -> SecurityIncidentWrite {
    let evidence = [("hash".to_owned(), "a".repeat(64))];
    SecurityIncidentWrite {
        trust_domain: Some("https://api.test".to_owned()),
        code: "object_mismatch".to_owned(),
        operation: "backup.restore".to_owned(),
        object_kind: "document".to_owned(),
        object_id: Some("doc-1".to_owned()),
        organization_id: Some("org-1".to_owned()),
        evidence_hashes: StringMap::from_pairs(evidence),
        detected_at: time.to_owned(),
        last_detected_at: time.to_owned(),
        occurrence_count,
    }
}

#[test]
fn security_incident_occurrence_count_clamps_at_max_safe_integer() {
    let dir = TempTestDir::new("incident-clamp");
    let mut conn = open_chacha_db(&dir, "db.db", 0x71);
    let near_max = 9_007_199_254_740_990_i64;
    let first = incident_at("2026-06-01T00:00:00.000Z", near_max);
    let first = append_security_incident(&mut conn, &first)
        .unwrap()
        .unwrap();
    assert_eq!(first.occurrence_count, near_max);

    let again = incident_at("2026-06-02T00:00:00.000Z", 50);
    let clamped = append_security_incident(&mut conn, &again)
        .unwrap()
        .unwrap();
    assert_eq!(clamped.occurrence_count, 9_007_199_254_740_991_i64);
}

#[test]
fn recording_an_incident_tells_how_it_went() {
    let mut incident = incident_at("2026-06-01T00:00:00.000Z", 1);
    let mut full = NativeSqliteConnection::open_memory().unwrap();
    let failed = IncidentRecordingOutcome::of_recording(&mut full, &incident);
    assert!(
        matches!(failed, IncidentRecordingOutcome::Failed(_)),
        "no table"
    );

    ensure_full_database_schema(&mut full, 1_775_044_800_000).unwrap();
    let recorded = IncidentRecordingOutcome::of_recording(&mut full, &incident);
    let stored = list_security_incidents(&mut full, 10).unwrap();
    assert_eq!(
        recorded,
        IncidentRecordingOutcome::Recorded {
            incident_id: stored[0].id.clone(),
        }
    );

    // The device keeps the newest 1,000.
    let newer = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
        INSERT INTO security_incidents (id, trust_domain, code, operation, object_kind, object_id,
            organization_id, evidence_hashes, detected_at, last_detected_at, occurrence_count)
        SELECT 'newer-' || i, trust_domain, code, operation, object_kind, object_id,
            organization_id, evidence_hashes, '2026-07-01', '2026-07-01', 1
        FROM n, security_incidents";
    full.exec(&SqlQuery {
        sql: newer.to_owned(),
        bindings: Vec::new(),
    })
    .unwrap();
    incident.object_id = Some("doc-older".to_owned());
    assert_eq!(
        IncidentRecordingOutcome::of_recording(&mut full, &incident),
        IncidentRecordingOutcome::NotRetained
    );
}
