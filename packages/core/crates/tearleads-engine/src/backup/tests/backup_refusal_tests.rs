#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};

use super::backup_file_fixture::{
    RESTORE, WithoutTable, attach, back_up, backup_file, empty_table, note_folder_epoch,
    note_purge, restore,
};
use crate::backup::{EngineBackupError, IncidentRecordingOutcome, RestoreLocalBackupOptions};
use crate::blobs::{BlobError, BlobStorePort, MemoryBlobStore};
use crate::test_support::{TempTestDir, open_chacha_db};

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
    note_folder_epoch(&mut src, "ctr-eq", (5, "1"), "2026-06-01T00:00:00.000Z");
    let mut src_blobs = MemoryBlobStore::new();
    src_blobs
        .write_blob("att/eq-blob", b"must-never-land")
        .unwrap();
    attach(&mut src, ("doc-eq", "slot-eq"), "att/eq-blob", 15);
    let file = back_up(&mut src, &mut src_blobs);

    // Target DB has SAME epoch 5 but a DIFFERENT manifest hash.
    let mut dst = open_chacha_db(&dir, "dst.db", 0x52);
    note_folder_epoch(&mut dst, "ctr-eq", (5, "9"), "2026-06-02T00:00:00.000Z");
    let mut dst_blobs = CountingBlobStore::new();
    let err = restore(&mut dst, &mut dst_blobs, &file, &RESTORE).unwrap_err();
    assert!(matches!(err, EngineBackupError::Validation(_)));
    assert_eq!(dst_blobs.writes, 0);
    assert_eq!(dst_blobs.read_blob("att/eq-blob").unwrap(), None);
}

#[test]
fn purge_checkpoint_conflict_refuses_restore_and_records_security_incident() {
    let dir = TempTestDir::new("backup-purge-conflict");
    let mut src = open_chacha_db(&dir, "src.db", 0x31);
    note_purge(
        &mut src,
        "srv-conflict",
        ["1", "2"],
        "2026-06-01T00:00:00.000Z",
    );
    let mut src_blobs = MemoryBlobStore::new();
    let file = back_up(&mut src, &mut src_blobs);

    let mut dst = open_chacha_db(&dir, "dst.db", 0x32);
    note_purge(
        &mut dst,
        "srv-conflict",
        ["3", "4"],
        "2026-06-02T00:00:00.000Z",
    );
    let mut dst_blobs = MemoryBlobStore::new();
    let options = RestoreLocalBackupOptions {
        trust_domain: Some("https://api.test"),
        ..RESTORE
    };
    let err = restore(&mut dst, &mut dst_blobs, &file, &options).unwrap_err();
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

#[test]
fn restore_rolls_back_overwritten_and_new_blobs_when_sqlite_restore_fails() {
    let dir = TempTestDir::new("backup-blob-undo");
    let mut conn = open_chacha_db(&dir, "db.db", 0x44);

    let bad_table = empty_table(
        "bad_tbl",
        &["id"],
        "CREATE TABLE bad_tbl (id TEXT); DROP TABLE documents;",
    );
    let bad_file = backup_file(
        &[bad_table],
        &[("att/never-written", b"should-not-write".as_slice())],
    );
    let mut blobs = MemoryBlobStore::new();
    blobs.write_blob("att/existing", b"original-bytes").unwrap();
    assert!(matches!(
        restore(&mut conn, &mut blobs, &bad_file, &RESTORE),
        Err(EngineBackupError::Validation(_))
    ));
    assert_eq!(blobs.read_blob("att/never-written").unwrap(), None);

    let ok_table = empty_table(
        "demo_restore",
        &["id"],
        r#"CREATE TABLE "demo_restore" ("id" TEXT PRIMARY KEY NOT NULL)"#,
    );
    let ok_file = backup_file(
        &[ok_table, super::baseline_ledger_table()],
        &[
            ("att/existing", b"overwritten-bytes".as_slice()),
            ("att/brand-new", b"new-bytes".as_slice()),
        ],
    );

    let mut failing = WithoutTable(&mut conn, "demo_restore");
    let err = restore(&mut failing, &mut blobs, &ok_file, &RESTORE).unwrap_err();
    assert!(matches!(err, EngineBackupError::Port(_)));
    assert_eq!(
        blobs.read_blob("att/existing").unwrap().as_deref(),
        Some(b"original-bytes".as_slice())
    );
    assert_eq!(blobs.read_blob("att/brand-new").unwrap(), None);
}

#[test]
fn security_incident_occurrence_count_clamps_at_max_safe_integer() {
    use tearleads_client::repos::incidents::{SecurityIncidentWrite, append_security_incident};

    let dir = TempTestDir::new("incident-clamp");
    let mut conn = open_chacha_db(&dir, "db.db", 0x71);
    let mut evidence = tearleads_core::canonical::StringMap::new();
    evidence.insert("hash".to_owned(), "a".repeat(64));
    let mut count_after = |detected_at: &str, occurrence_count: i64| {
        let incident = SecurityIncidentWrite {
            trust_domain: Some("https://api.test".to_owned()),
            code: "object_mismatch".to_owned(),
            operation: "backup.restore".to_owned(),
            object_kind: "document".to_owned(),
            object_id: Some("doc-clamp".to_owned()),
            organization_id: Some("org-1".to_owned()),
            evidence_hashes: evidence.clone(),
            detected_at: detected_at.to_owned(),
            last_detected_at: detected_at.to_owned(),
            occurrence_count,
        };
        let appended = append_security_incident(&mut conn, &incident).unwrap();
        appended.unwrap().occurrence_count
    };
    let near_max = 9_007_199_254_740_990_i64;
    assert_eq!(count_after("2026-06-01T00:00:00.000Z", near_max), near_max);
    assert_eq!(
        count_after("2026-06-02T00:00:00.000Z", 50),
        9_007_199_254_740_991_i64
    );
}
