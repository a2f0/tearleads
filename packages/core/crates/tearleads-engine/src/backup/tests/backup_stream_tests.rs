#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::sync::RwLock;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};

use tearleads_client::backup::table::BackupTable;
use tearleads_client::ports::{PortError, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::attachments::{PendingAttachmentRecord, upsert_pending_attachment};
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use crate::backup::codec::{BackupEncodeInput, encode_backup_archive};
use crate::backup::decoder::{
    decode_backup_archive_from_source, inspect_backup_manifest_from_source,
};
use crate::backup::pipeline::{export_local_backup_to_sink, restore_local_backup_from_source};
use crate::backup::{
    BACKUP_BLOB_CHUNK_SIZE_BYTES, BackupArchiveBlob, BackupByteSink, BackupSourceMetadata,
    EngineBackupError, ExportLocalBackupOptions, RestoreLocalBackupOptions,
};
use crate::blobs::envelope::ENCRYPTED_BLOB_CHUNK_SIZE;
use crate::blobs::{
    BlobByteSource, BlobError, BlobStorePort, EncryptedBlobKey, EncryptedBlobStore,
    MemoryBlobStore, PureRustBulkCrypto, SliceBlobSource, read_all_blob_source,
};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

const TS_TBU_V19_B64: &str = "VEVBUkxFQURTQkFLABMAAQAAA+hDFOXI1c3kWygLqQHInk/1PHb3Y+5DYJmfeD03AAAAAAAAAAAAAAEOAAEAAAAAAADbcHoDb1irAxICgQDJt8vqlRvuuUuRFo9U9e2onkQCqrL/XXzeNjZcFvyTDAMZuY6pj6IzsF3BjOkkbxKyj77FsCQyQ+6rP0mgdkVuGZwIR4fOt2qPbQS8WtezOC255s2EodyuhXhrTZytBUWFfH+ibFmi2yPLJoyBiOS+S84p2jH0QKUua86NOmEgE5SJzJstJluWvnC1kFqqbR57s4i39fLWuNeRIJ5nPqPmxZtP48bv9Wv75gsy1a7W9yP1fBZFoRFK+K0UAlud4GSFL/PZUBV5LBARZp+yTUzWua+l378Plq1lxu2Y2NGI4q7mYQhRzWP72CDRe+DcI2HGGJ/ZoFvr9159jYetszu2MQIAAADeAQEAAAAAAAFkuY0FE0DuQBaFD3ta1EglMdypXiAuT6sfQK4iVmi8L1u2aoiEY7Ye16MOBD0734gmzXjsH1/6wFeK1DOwLNUVhQ+ScSNMnsqtCOabH8DigP9X1RtilW0B/rRB/0+OgRBAk7YMnzJYVQ3aqPxwfk4oSOZ/5gn1yhf2cKvhnBQ4um5znIXq0n+AJdUS6zqcp+9rrfvEtMun6JB8Tt2+4r57m1bnMzXEir8YFfO3uQxcWJZ8k9Z5iSOo5qHLhc4GQzQXxTa5h7GLCChm99fZMVh4p/IXNvt7zAa8tSirkiYAAACRAgEAAAAAAAIn41GeShKWa12Ci52cJui42EiFSayioHUke4FJz+z5fagh/DHXRTseXF4kxsbVtPCYs1UtVK0qZE8Ssaw+pQgrUYpMd477LXCZbsZ0ow47roEXHp4Rn75D8nuJVPjtJ93WVVhflaNNufWyWeSyQvRm0NNBNbYMPHRD/Ep9MAG+xBi4rB3uNJXaP7k44VKCkxH8AAAAnQMAAAAAAAADg4vqSKihi9Yh9UzqicccNCPYfNSPDh9G/YYbU2P0jr0fkqIzbbyxRJhCxGzsT+/RCartMgXpdI1hbWkAYywthZhg8OH8qAEw+TKJfp3q2F8XaLzMASXUzfHdaoKCGg67vmdW8NB5aAh4ZTNjFLIVbT+ZcQUdS45B4Hgeu09AobzpgpwGNbk3LwEoP3/VyVQZX1muqdWC10MdSyu/DgAAAGEEAQAAAAAABFNeQInZcBof5QCQz1V7cveEHt63MsxohKhyKbK+6+0hcrVEBTpZPbS0iM7++Ns2r3UjeuCB4rJ6JZBBS0r0uQjUFc4+n83Xv3JFbbuRxGCta4S3Pnz8G+MW2fA+fqHSJH0=";

struct PatternBlobSource {
    byte_length: u64,
    seed: u8,
    max_read_len: AtomicUsize,
}

impl PatternBlobSource {
    fn new(byte_length: u64, seed: u8) -> Self {
        Self {
            byte_length,
            seed,
            max_read_len: AtomicUsize::new(0),
        }
    }
}

impl BlobByteSource for PatternBlobSource {
    fn byte_length(&self) -> u64 {
        self.byte_length
    }

    fn read_range(&self, offset: u64, len: usize) -> Result<Vec<u8>, BlobError> {
        let end = offset
            .checked_add(u64::try_from(len).unwrap_or(u64::MAX))
            .ok_or_else(|| BlobError::InvalidInput("overflow".to_owned()))?;
        if end > self.byte_length {
            return Err(BlobError::InvalidInput("out of bounds".to_owned()));
        }
        self.max_read_len.fetch_max(len, Ordering::Relaxed);
        let mut out = vec![0_u8; len];
        for (i, slot) in out.iter_mut().enumerate() {
            let pos = offset + u64::try_from(i).unwrap_or(0);
            *slot = u8::try_from((pos.wrapping_mul(31).wrapping_add(u64::from(self.seed))) % 251)
                .unwrap_or(0);
        }
        Ok(out)
    }
}

struct CountingSliceSource<'a> {
    bytes: &'a [u8],
    read_calls: AtomicUsize,
    total_bytes_read: AtomicU64,
}

impl<'a> CountingSliceSource<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self {
            bytes,
            read_calls: AtomicUsize::new(0),
            total_bytes_read: AtomicU64::new(0),
        }
    }
}

impl BlobByteSource for CountingSliceSource<'_> {
    fn byte_length(&self) -> u64 {
        u64::try_from(self.bytes.len()).unwrap_or(u64::MAX)
    }

    fn read_range(&self, offset: u64, len: usize) -> Result<Vec<u8>, BlobError> {
        self.read_calls.fetch_add(1, Ordering::Relaxed);
        self.total_bytes_read
            .fetch_add(u64::try_from(len).unwrap_or(0), Ordering::Relaxed);
        SliceBlobSource(self.bytes).read_range(offset, len)
    }
}

struct MutableBlobSource(RwLock<Vec<u8>>);

impl BlobByteSource for MutableBlobSource {
    fn byte_length(&self) -> u64 {
        u64::try_from(self.0.read().unwrap().len()).unwrap_or(u64::MAX)
    }

    fn read_range(&self, offset: u64, len: usize) -> Result<Vec<u8>, BlobError> {
        let guard = self.0.read().unwrap();
        SliceBlobSource(&guard).read_range(offset, len)
    }
}

struct FailOnCreateTable<'a> {
    inner: &'a mut NativeSqliteConnection,
}

impl StoragePort for FailOnCreateTable<'_> {
    fn exec(
        &mut self,
        query: &SqlQuery,
    ) -> Result<tearleads_client::ports::SqlQueryResult, PortError> {
        if query.sql.starts_with(r#"CREATE TABLE "demo_rollback""#) {
            return Err(PortError::Io("injected mid-restore failure".to_owned()));
        }
        self.inner.exec(query)
    }

    fn exec_many(&mut self, sql: &str, bindings_batch: &[Vec<SqlValue>]) -> Result<u64, PortError> {
        self.inner.exec_many(sql, bindings_batch)
    }
}

struct TrackingSink<'a>(&'a mut Vec<u8>, &'a mut usize);

impl BackupByteSink for TrackingSink<'_> {
    fn write_chunk(&mut self, bytes: &[u8]) -> Result<(), EngineBackupError> {
        *self.1 = (*self.1).max(bytes.len());
        self.0.extend_from_slice(bytes);
        Ok(())
    }
}

fn seed_multi_chunk_source(
    src_conn: &mut NativeSqliteConnection,
    src_blobs: &mut EncryptedBlobStore<MemoryBlobStore, PureRustBulkCrypto, TestRng>,
    big_len: u64,
) -> PatternBlobSource {
    let big_src = PatternBlobSource::new(big_len, 0x29);
    src_blobs
        .write_byte_source("att/big-11m", &big_src)
        .unwrap();
    src_blobs
        .write_byte_source("att/empty-0", &SliceBlobSource(&[]))
        .unwrap();
    assert!(big_src.max_read_len.load(Ordering::Relaxed) <= ENCRYPTED_BLOB_CHUNK_SIZE);
    for (slot_id, key, len) in [
        ("slot-big", "att/big-11m", i64::try_from(big_len).unwrap()),
        ("slot-empty", "att/empty-0", 0_i64),
    ] {
        upsert_pending_attachment(
            src_conn,
            &PendingAttachmentRecord {
                local_id: "doc-stream".to_owned(),
                slot_id: slot_id.to_owned(),
                content_sha256: "a".repeat(64),
                storage_key: key.to_owned(),
                name: format!("{slot_id}.bin"),
                byte_length: len,
                mime_type: None,
                created_at: "2026-06-01T00:00:00.000Z".to_owned(),
                requeued: false,
                upload: None,
            },
        )
        .unwrap();
    }
    big_src
}

fn verify_streamed_inspect_and_lazy_decode(
    archive_bytes: &[u8],
    big_len: u64,
    big_src: &PatternBlobSource,
) {
    let counting = CountingSliceSource::new(archive_bytes);
    let (hdr, manifest) =
        inspect_backup_manifest_from_source(&PureRustBulkCrypto, &counting, Some("stream-secret"))
            .unwrap();
    assert!(hdr.encrypted);
    assert_eq!(manifest.summary.blob_bytes, big_len);
    assert!(counting.total_bytes_read.load(Ordering::Relaxed) < 2048);

    let decoded =
        decode_backup_archive_from_source(&PureRustBulkCrypto, &counting, Some("stream-secret"))
            .unwrap();
    let big_meta = decoded
        .blobs
        .iter()
        .find(|b| b.storage_key == "att/big-11m")
        .unwrap();
    assert_eq!(big_meta.parts.len(), 3);
    assert_eq!(big_meta.byte_length, big_len);
    let lazy_big = decoded.open_blob_source(big_meta);
    let boundary = u64::try_from(BACKUP_BLOB_CHUNK_SIZE_BYTES - 128).unwrap();
    let span = lazy_big.read_range(boundary, 256).unwrap();
    assert_eq!(span, big_src.read_range(boundary, 256).unwrap());

    let calls_before = counting.read_calls.load(Ordering::Relaxed);
    let inner_off = u64::try_from(BACKUP_BLOB_CHUNK_SIZE_BYTES + 64).unwrap();
    let inner_slice = lazy_big.read_range(inner_off, 128).unwrap();
    assert_eq!(counting.read_calls.load(Ordering::Relaxed), calls_before);
    assert_eq!(inner_slice, big_src.read_range(inner_off, 128).unwrap());
}

#[test]
fn multi_chunk_encrypted_stream_export_inspect_restore_and_zero_byte_blob_roundtrip() {
    let dir = TempTestDir::new("backup-stream-multi");
    let mut src_conn = open_chacha_db(&dir, "src.db", 0x11);
    let mut src_blobs = EncryptedBlobStore::new(
        MemoryBlobStore::new(),
        PureRustBulkCrypto,
        TestRng(1),
        "ns-stream",
        EncryptedBlobKey::RawKey(Zeroizing::new([0x55_u8; 32])),
    )
    .unwrap();

    // 11 MiB (3 x 5 MiB parts) + 0-byte attachment blob.
    let big_len = u64::try_from(2 * ENCRYPTED_BLOB_CHUNK_SIZE + 1024 * 1024).unwrap();
    let big_src = seed_multi_chunk_source(&mut src_conn, &mut src_blobs, big_len);

    let mut archive_bytes = Vec::new();
    let mut max_sink_chunk = 0_usize;
    let mut sink = TrackingSink(&mut archive_bytes, &mut max_sink_chunk);
    let exported = export_local_backup_to_sink(
        &mut src_conn,
        &mut src_blobs,
        &PureRustBulkCrypto,
        &mut TestRng(2),
        &ExportLocalBackupOptions {
            password: Some("stream-secret"),
            kdf_iterations: Some(1000),
            include_blobs: true,
            created_at: "2026-06-15T10:20:30.000Z",
            source: BackupSourceMetadata {
                database_id: Some("db-stream".to_owned()),
                signing_fingerprint: Some("aabbccddeeff0011".to_owned()),
                user_agent: Some("tearleads-test".to_owned()),
            },
        },
        &mut sink,
    )
    .unwrap();
    assert_eq!(
        exported.bytes_written,
        u64::try_from(archive_bytes.len()).unwrap()
    );
    assert_eq!(exported.manifest.summary.blob_count, 2);
    assert_eq!(exported.manifest.summary.blob_bytes, big_len);
    assert!(max_sink_chunk <= BACKUP_BLOB_CHUNK_SIZE_BYTES + 4096);

    verify_streamed_inspect_and_lazy_decode(&archive_bytes, big_len, &big_src);

    let boundary = u64::try_from(BACKUP_BLOB_CHUNK_SIZE_BYTES - 128).unwrap();
    let mut dst_conn = open_chacha_db(&dir, "dst.db", 0x22);
    let mut dst_blobs = EncryptedBlobStore::new(
        MemoryBlobStore::new(),
        PureRustBulkCrypto,
        TestRng(3),
        "ns-dst",
        EncryptedBlobKey::RawKey(Zeroizing::new([0x66_u8; 32])),
    )
    .unwrap();
    let restored = restore_local_backup_from_source(
        &mut dst_conn,
        &mut dst_blobs,
        &PureRustBulkCrypto,
        &mut TestRng(31),
        &FixedClock(1_781_518_830_000),
        &SliceBlobSource(&archive_bytes),
        &RestoreLocalBackupOptions {
            password: Some("stream-secret"),
            trust_domain: None,
            now_iso: "2026-06-15T10:20:30.000Z",
        },
    )
    .unwrap();
    assert_eq!(restored.restored_blob_count, 2);

    let restored_big = dst_blobs.open_byte_source("att/big-11m").unwrap().unwrap();
    assert_eq!(restored_big.byte_length(), big_len);
    assert_eq!(
        restored_big.read_range(boundary, 256).unwrap(),
        big_src.read_range(boundary, 256).unwrap()
    );
    assert_eq!(
        restored_big.read_range(big_len - 512, 512).unwrap(),
        big_src.read_range(big_len - 512, 512).unwrap()
    );
    let restored_empty = dst_blobs.open_byte_source("att/empty-0").unwrap().unwrap();
    assert_eq!(restored_empty.byte_length(), 0);
    assert_eq!(read_all_blob_source(&*restored_empty).unwrap(), b"");
}

#[test]
fn streaming_ts_parity_pass2_tamper_and_multi_chunk_staged_rollback() {
    // 1. Wire parity against real TypeScript `.tbu` v19 encrypted archive.
    let ts_bytes = decode_canonical_base64(TS_TBU_V19_B64).unwrap();
    let ts_src = MutableBlobSource(RwLock::new(ts_bytes));
    let decoded = decode_backup_archive_from_source(
        &PureRustBulkCrypto,
        &ts_src,
        Some("tbu-v19-interop-password"),
    )
    .unwrap();
    assert_eq!(decoded.blobs.len(), 1);
    let lazy = decoded.open_blob_source(&decoded.blobs[0]);
    assert_eq!(
        read_all_blob_source(&lazy).unwrap(),
        b"Attachment binary bytes inside .tbu v19!"
    );

    // 2. Flip 1 ciphertext bit AFTER pass 1 -> pass-2 lazy read must fail authentication!
    let part_off = usize::try_from(decoded.blobs[0].parts[0].payload_file_offset).unwrap();
    ts_src.0.write().unwrap()[part_off] ^= 0x01;
    let lazy_tampered = decoded.open_blob_source(&decoded.blobs[0]);
    assert!(matches!(
        lazy_tampered.read_range(0, 8),
        Err(BlobError::Integrity(_))
    ));

    // 3. Multi-chunk (> 5 MiB) staged blob rollback on mid-restore SQLite failure.
    let dir = TempTestDir::new("backup-staged-rollback");
    let mut conn = open_chacha_db(&dir, "db.db", 0x45);
    let mut blobs = EncryptedBlobStore::new(
        MemoryBlobStore::new(),
        PureRustBulkCrypto,
        TestRng(12),
        "ns-rb",
        EncryptedBlobKey::RawKey(Zeroizing::new([0x77_u8; 32])),
    )
    .unwrap();
    let orig_len = u64::try_from(ENCRYPTED_BLOB_CHUNK_SIZE + 65_536).unwrap();
    let orig_src = PatternBlobSource::new(orig_len, 0x11);
    blobs.write_byte_source("att/existing", &orig_src).unwrap();

    let archive = build_rollback_test_archive();

    let mut failing = FailOnCreateTable { inner: &mut conn };
    let err = run_rollback_restore(&mut failing, &mut blobs, &archive);
    assert!(matches!(err, EngineBackupError::Port(_)));

    // Original multi-chunk blob is intact, new blob is gone, zero undo staging keys leaked!
    assert_eq!(blobs.inner().len(), 1);
    assert!(blobs.open_byte_source("att/brand-new").unwrap().is_none());
    let restored_orig = blobs.open_byte_source("att/existing").unwrap().unwrap();
    assert_eq!(restored_orig.byte_length(), orig_len);
    assert_eq!(
        restored_orig
            .read_range(u64::try_from(ENCRYPTED_BLOB_CHUNK_SIZE - 64).unwrap(), 128)
            .unwrap(),
        orig_src
            .read_range(u64::try_from(ENCRYPTED_BLOB_CHUNK_SIZE - 64).unwrap(), 128)
            .unwrap()
    );
}

fn run_rollback_restore<S: StoragePort + ?Sized, B: BlobStorePort + ?Sized>(
    storage: &mut S,
    blobs: &mut B,
    archive: &[u8],
) -> EngineBackupError {
    restore_local_backup_from_source(
        storage,
        blobs,
        &PureRustBulkCrypto,
        &mut TestRng(31),
        &FixedClock(1_781_518_830_000),
        &SliceBlobSource(archive),
        &RestoreLocalBackupOptions {
            password: None,
            trust_domain: None,
            now_iso: "2026-06-15T10:00:00.000Z",
        },
    )
    .unwrap_err()
}

fn build_rollback_test_archive() -> Vec<u8> {
    let table = BackupTable {
        name: "demo_rollback".to_owned(),
        sql: r#"CREATE TABLE "demo_rollback" ("id" TEXT PRIMARY KEY NOT NULL)"#.to_owned(),
        columns: vec!["id".to_owned()],
        rows: Vec::new(),
    };
    let (_, archive) = encode_backup_archive(
        &PureRustBulkCrypto,
        &mut TestRng(13),
        BackupEncodeInput {
            tables: &[table, super::baseline_ledger_table()],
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
            BackupArchiveBlob {
                storage_key: "att/existing".to_owned(),
                bytes: vec![0xEE_u8; 1024],
            },
            BackupArchiveBlob {
                storage_key: "att/brand-new".to_owned(),
                bytes: b"must-be-rolled-back".to_vec(),
            },
        ],
    )
    .unwrap();
    archive
}

#[test]
fn streaming_restore_preserves_storage_full_when_blob_rollback_also_fails() {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    let mut inner = MemoryBlobStore::new();
    inner.write_blob("att/existing", b"prior-bytes").unwrap();
    // Allow 2 writes: (1) staging undo copy of att/existing, (2) overwriting att/existing.
    // Write 3 (att/brand-new) and rollback's restore of att/existing both hit StorageFull.
    let mut blobs = crate::test_support::StorageFullBlobStore {
        inner,
        remaining_writes: 2,
    };
    let archive = build_rollback_test_archive();
    let err = run_rollback_restore(&mut conn, &mut blobs, &archive);
    assert!(err.is_storage_full(), "expected storage_full, got {err:?}");
    assert!(matches!(
        err,
        EngineBackupError::Blob(BlobError::StorageFull(_))
    ));
    assert!(
        err.to_string().contains("blob rollback also failed"),
        "missing rollback detail: {err}"
    );
}
