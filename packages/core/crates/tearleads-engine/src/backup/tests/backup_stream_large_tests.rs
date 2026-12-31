#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};

use tearleads_client::repos::attachments::{PendingAttachmentRecord, upsert_pending_attachment};

use crate::backup::codec::{
    BackupBlobStreamEntry, BackupEncodeInput, VecBackupSink, encode_backup_to_sink,
};
use crate::backup::decoder::{
    decode_backup_archive_from_source, inspect_backup_manifest_from_source,
};
use crate::backup::pipeline::export_local_backup_to_sink;
use crate::backup::{
    BACKUP_BLOB_CHUNK_SIZE_BYTES, BackupByteSink, BackupSourceMetadata, EngineBackupError,
    ExportLocalBackupOptions,
};
use crate::blobs::{BlobByteSource, BlobError, BlobStorePort, MemoryBlobStore, PureRustBulkCrypto};
use crate::test_support::{TempTestDir, TestRng, open_chacha_db};

const PAGE_BYTES: usize = 4096;

fn build_seed_page(seed: u8) -> [u8; PAGE_BYTES] {
    let mut page = [0_u8; PAGE_BYTES];
    for (i, slot) in page.iter_mut().enumerate() {
        *slot = u8::try_from((i * 31 + usize::from(seed)) % 251).unwrap_or(0);
    }
    page
}

/// Fills `dst` with deterministic, position-dependent bytes starting at `base_offset`
/// using fast 4 KiB page copies (stamping the page index into each page's first 8 bytes).
fn fill_pattern_slice(dst: &mut [u8], base_offset: u64, page: &[u8; PAGE_BYTES]) {
    let page_u64 = u64::try_from(PAGE_BYTES).unwrap_or(1);
    let mut pos = 0_usize;
    while pos < dst.len() {
        let abs = base_offset + u64::try_from(pos).unwrap_or(0);
        let page_idx = abs / page_u64;
        let in_page = usize::try_from(abs % page_u64).unwrap_or(0);
        let take = (PAGE_BYTES - in_page).min(dst.len() - pos);
        let slice = &mut dst[pos..pos + take];
        slice.copy_from_slice(&page[in_page..in_page + take]);
        if in_page < 8 {
            let tag = page_idx.to_le_bytes();
            let stamp_end = (8 - in_page).min(take);
            for i in 0..stamp_end {
                slice[i] ^= tag[in_page + i];
            }
        }
        pos += take;
    }
}

struct PatternBlobSource {
    byte_length: u64,
    page: [u8; PAGE_BYTES],
    max_read_len: AtomicUsize,
}

impl PatternBlobSource {
    fn new(byte_length: u64, seed: u8) -> Self {
        Self {
            byte_length,
            page: build_seed_page(seed),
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
        fill_pattern_slice(&mut out, offset, &self.page);
        Ok(out)
    }
}

/// Zero-RAM virtual `.tbu` v19 archive source recorded from `encode_backup_to_sink`.
/// Stores tiny framing bytes (< 8 KiB) while generating 5 MiB blob data on the fly
/// so > 256 MiB streaming tests exercise constant chunk windows and zero disk I/O.
struct VirtualArchiveSegment {
    start: u64,
    len: u64,
    kind: SegmentKind,
}

enum SegmentKind {
    Literal(Vec<u8>),
    Pattern { blob_offset: u64 },
}

struct VirtualArchiveBuilder {
    segments: Vec<VirtualArchiveSegment>,
    total_len: u64,
    max_write_len: usize,
    page: [u8; PAGE_BYTES],
    blob_cursor: u64,
}

impl VirtualArchiveBuilder {
    fn new(blob_seed: u8) -> Self {
        Self {
            segments: Vec::new(),
            total_len: 0,
            max_write_len: 0,
            page: build_seed_page(blob_seed),
            blob_cursor: 0,
        }
    }

    fn finish(self) -> VirtualArchiveSource {
        VirtualArchiveSource {
            segments: self.segments,
            total_len: self.total_len,
            page: self.page,
            max_read_len: AtomicUsize::new(0),
            total_bytes_read: AtomicU64::new(0),
        }
    }
}

impl BackupByteSink for VirtualArchiveBuilder {
    fn write_chunk(&mut self, bytes: &[u8]) -> Result<(), EngineBackupError> {
        self.max_write_len = self.max_write_len.max(bytes.len());
        let start = self.total_len;
        let len = u64::try_from(bytes.len()).unwrap_or(0);
        if bytes.len() > 1024 * 1024 {
            let hdr_len =
                usize::try_from(u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
                    .unwrap_or(0);
            let data_start = 4 + hdr_len;
            let prefix = bytes[..data_start].to_vec();
            let data_len = bytes.len() - data_start;
            let prefix_len = u64::try_from(prefix.len()).unwrap_or(0);
            self.segments.push(VirtualArchiveSegment {
                start,
                len: prefix_len,
                kind: SegmentKind::Literal(prefix),
            });
            self.segments.push(VirtualArchiveSegment {
                start: start + prefix_len,
                len: u64::try_from(data_len).unwrap_or(0),
                kind: SegmentKind::Pattern {
                    blob_offset: self.blob_cursor,
                },
            });
            self.blob_cursor += u64::try_from(data_len).unwrap_or(0);
        } else {
            self.segments.push(VirtualArchiveSegment {
                start,
                len,
                kind: SegmentKind::Literal(bytes.to_vec()),
            });
        }
        self.total_len += len;
        Ok(())
    }
}

struct VirtualArchiveSource {
    segments: Vec<VirtualArchiveSegment>,
    total_len: u64,
    page: [u8; PAGE_BYTES],
    max_read_len: AtomicUsize,
    total_bytes_read: AtomicU64,
}

impl VirtualArchiveSource {
    fn reset_counters(&self) {
        self.max_read_len.store(0, Ordering::Relaxed);
        self.total_bytes_read.store(0, Ordering::Relaxed);
    }
}

impl BlobByteSource for VirtualArchiveSource {
    fn byte_length(&self) -> u64 {
        self.total_len
    }

    fn read_range(&self, offset: u64, len: usize) -> Result<Vec<u8>, BlobError> {
        let end = offset + u64::try_from(len).unwrap_or(u64::MAX);
        if end > self.total_len {
            return Err(BlobError::InvalidInput("out of bounds".to_owned()));
        }
        self.max_read_len.fetch_max(len, Ordering::Relaxed);
        self.total_bytes_read
            .fetch_add(u64::try_from(len).unwrap_or(0), Ordering::Relaxed);

        let mut out = vec![0_u8; len];
        let mut cursor = offset;
        let mut out_pos = 0_usize;
        let idx = self
            .segments
            .partition_point(|seg| seg.start + seg.len <= cursor);
        for seg in &self.segments[idx..] {
            if seg.start >= end {
                break;
            }
            let inter_start = cursor.max(seg.start);
            let inter_end = end.min(seg.start + seg.len);
            if inter_start >= inter_end {
                continue;
            }
            let copy_len = usize::try_from(inter_end - inter_start).unwrap_or(0);
            let local_off = inter_start - seg.start;
            match &seg.kind {
                SegmentKind::Literal(lit) => {
                    let s = usize::try_from(local_off).unwrap_or(0);
                    out[out_pos..out_pos + copy_len].copy_from_slice(&lit[s..s + copy_len]);
                }
                SegmentKind::Pattern { blob_offset } => {
                    fill_pattern_slice(
                        &mut out[out_pos..out_pos + copy_len],
                        blob_offset + local_off,
                        &self.page,
                    );
                }
            }
            cursor = inter_end;
            out_pos += copy_len;
        }
        Ok(out)
    }
}

#[test]
fn synthetic_over_256_mib_virtual_stream_bounds_chunk_windows_with_no_cap() {
    // 270 MiB = 54 x 5 MiB parts, strictly exceeding the former 256 MiB ceiling!
    let huge_len: u64 = 270 * 1024 * 1024;
    let seed = 0x5A_u8;
    let virtual_blob = PatternBlobSource::new(huge_len, seed);
    let mut recorder = VirtualArchiveBuilder::new(seed);

    let (manifest, bytes_written) = encode_backup_to_sink(
        &PureRustBulkCrypto,
        &mut TestRng(9),
        BackupEncodeInput {
            tables: &[],
            indexes: &[],
            missing_blob_storage_keys: &[],
            source: &BackupSourceMetadata {
                database_id: Some("db-huge".to_owned()),
                signing_fingerprint: None,
                user_agent: None,
            },
            created_at: "2026-06-15T10:20:30.000Z",
            password: None,
            kdf_iterations: None,
        },
        &[BackupBlobStreamEntry {
            storage_key: "att/huge-270m",
            source: &virtual_blob,
        }],
        &mut recorder,
    )
    .unwrap();

    assert_eq!(manifest.summary.blob_count, 1);
    assert_eq!(manifest.summary.blob_bytes, huge_len);
    assert!(bytes_written > huge_len);
    assert!(virtual_blob.max_read_len.load(Ordering::Relaxed) <= BACKUP_BLOB_CHUNK_SIZE_BYTES);
    assert!(recorder.max_write_len <= BACKUP_BLOB_CHUNK_SIZE_BYTES + 4096);

    let archive = recorder.finish();
    assert_eq!(archive.byte_length(), bytes_written);

    // 1. Inspect reads < 2 KiB out of the > 270 MiB archive.
    let (_, inspected) =
        inspect_backup_manifest_from_source(&PureRustBulkCrypto, &archive, None).unwrap();
    assert_eq!(inspected.summary.blob_bytes, huge_len);
    assert!(archive.total_bytes_read.load(Ordering::Relaxed) < 2048);

    // 2. Pass-1 decode authenticates all 54 parts + END with <= 5 MiB + framing reads.
    archive.reset_counters();
    let decoded = decode_backup_archive_from_source(&PureRustBulkCrypto, &archive, None).unwrap();
    assert_eq!(decoded.blobs.len(), 1);
    assert_eq!(decoded.blobs[0].byte_length, huge_len);
    assert_eq!(decoded.blobs[0].parts.len(), 54);
    assert!(archive.max_read_len.load(Ordering::Relaxed) <= BACKUP_BLOB_CHUNK_SIZE_BYTES + 4096);

    // 3. Pass-2 lazy read at 260 MiB boundary touches ONLY the 2 overlapping 5 MiB parts!
    archive.reset_counters();
    let lazy = decoded.open_blob_source(&decoded.blobs[0]);
    let offset_260m = 52_u64 * u64::try_from(BACKUP_BLOB_CHUNK_SIZE_BYTES).unwrap() - 512;
    let slice = lazy.read_range(offset_260m, 1024).unwrap();
    assert_eq!(slice, virtual_blob.read_range(offset_260m, 1024).unwrap());
    let pass2_read = archive.total_bytes_read.load(Ordering::Relaxed);
    assert!(
        pass2_read <= 2 * u64::try_from(BACKUP_BLOB_CHUNK_SIZE_BYTES + 4096).unwrap(),
        "pass-2 read {pass2_read} bytes; expected only 2 overlapping 5 MiB chunks"
    );
}

struct TrackedSource {
    inner: Box<dyn BlobByteSource>,
    live: Arc<AtomicUsize>,
}

impl Drop for TrackedSource {
    fn drop(&mut self) {
        self.live.fetch_sub(1, Ordering::SeqCst);
    }
}

impl BlobByteSource for TrackedSource {
    fn byte_length(&self) -> u64 {
        self.inner.byte_length()
    }

    fn read_range(&self, offset: u64, len: usize) -> Result<Vec<u8>, BlobError> {
        self.inner.read_range(offset, len)
    }
}

struct LiveSourceTrackingStore {
    inner: MemoryBlobStore,
    live: Arc<AtomicUsize>,
    peak_live: Arc<AtomicUsize>,
}

impl BlobStorePort for LiveSourceTrackingStore {
    fn read_blob(&mut self, storage_key: &str) -> Result<Option<Vec<u8>>, BlobError> {
        self.inner.read_blob(storage_key)
    }

    fn write_blob(&mut self, storage_key: &str, bytes: &[u8]) -> Result<(), BlobError> {
        self.inner.write_blob(storage_key, bytes)
    }

    fn delete_blob(&mut self, storage_key: &str) -> Result<(), BlobError> {
        self.inner.delete_blob(storage_key)
    }

    fn open_byte_source(
        &mut self,
        storage_key: &str,
    ) -> Result<Option<Box<dyn BlobByteSource>>, BlobError> {
        let Some(src) = self.inner.open_byte_source(storage_key)? else {
            return Ok(None);
        };
        let now = self.live.fetch_add(1, Ordering::SeqCst) + 1;
        self.peak_live.fetch_max(now, Ordering::SeqCst);
        Ok(Some(Box::new(TrackedSource {
            inner: src,
            live: Arc::clone(&self.live),
        })))
    }
}

#[test]
fn export_local_backup_to_sink_opens_at_most_one_blob_source_at_a_time() {
    let dir = TempTestDir::new("backup-one-source");
    let mut conn = open_chacha_db(&dir, "src.db", 0x33);
    let mut blobs = LiveSourceTrackingStore {
        inner: MemoryBlobStore::new(),
        live: Arc::new(AtomicUsize::new(0)),
        peak_live: Arc::new(AtomicUsize::new(0)),
    };
    for idx in 0..12_u32 {
        let key = format!("att/item-{idx:02}");
        blobs.write_blob(&key, &vec![0xA5_u8; 4096]).unwrap();
        upsert_pending_attachment(
            &mut conn,
            &PendingAttachmentRecord {
                local_id: "doc-many".to_owned(),
                slot_id: format!("slot-{idx:02}"),
                content_sha256: "b".repeat(64),
                storage_key: key,
                name: format!("file-{idx}.bin"),
                byte_length: 4096,
                mime_type: None,
                created_at: "2026-06-01T00:00:00.000Z".to_owned(),
                requeued: false,
                upload: None,
            },
        )
        .unwrap();
    }

    let mut sink = VecBackupSink::new();
    let exported = export_local_backup_to_sink(
        &mut conn,
        &mut blobs,
        &PureRustBulkCrypto,
        &mut TestRng(21),
        &ExportLocalBackupOptions {
            password: None,
            kdf_iterations: None,
            include_blobs: true,
            created_at: "2026-06-15T10:20:30.000Z",
            source: BackupSourceMetadata {
                database_id: None,
                signing_fingerprint: None,
                user_agent: None,
            },
        },
        &mut sink,
    )
    .unwrap();
    assert_eq!(exported.manifest.summary.blob_count, 12);
    assert_eq!(blobs.live.load(Ordering::SeqCst), 0);
    assert_eq!(
        blobs.peak_live.load(Ordering::SeqCst),
        1,
        "export must never keep more than one BlobByteSource live simultaneously"
    );
}
