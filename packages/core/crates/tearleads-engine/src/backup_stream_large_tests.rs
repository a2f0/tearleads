#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};

use crate::backup::codec::{BackupBlobStreamEntry, encode_backup_to_sink};
use crate::backup::decoder::{
    decode_backup_archive_from_source, inspect_backup_manifest_from_source,
};
use crate::backup::{
    BACKUP_BLOB_CHUNK_SIZE_BYTES, BackupByteSink, BackupSourceMetadata, EngineBackupError,
};
use crate::blobs::{BlobByteSource, BlobError, PureRustBulkCrypto};
use crate::test_support::TestRng;

fn pattern_byte(offset: u64, seed: u8) -> u8 {
    u8::try_from((offset.wrapping_mul(31).wrapping_add(u64::from(seed))) % 251).unwrap_or(0)
}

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
            *slot = pattern_byte(offset + u64::try_from(i).unwrap_or(0), self.seed);
        }
        Ok(out)
    }
}

/// Zero-RAM virtual `.tbu` v19 archive source recorded from `encode_backup_to_sink`.
/// Stores tiny framing bytes (< 8 KiB) while generating 5 MiB blob data on the fly
/// so > 256 MiB streaming tests use constant O(1) memory and zero disk space.
struct VirtualArchiveSegment {
    start: u64,
    len: u64,
    kind: SegmentKind,
}

enum SegmentKind {
    Literal(Vec<u8>),
    Pattern { blob_offset: u64, seed: u8 },
}

struct VirtualArchiveBuilder {
    segments: Vec<VirtualArchiveSegment>,
    total_len: u64,
    max_write_len: usize,
    blob_seed: u8,
    blob_cursor: u64,
}

impl VirtualArchiveBuilder {
    fn new(blob_seed: u8) -> Self {
        Self {
            segments: Vec::new(),
            total_len: 0,
            max_write_len: 0,
            blob_seed,
            blob_cursor: 0,
        }
    }

    fn finish(self) -> VirtualArchiveSource {
        VirtualArchiveSource {
            segments: self.segments,
            total_len: self.total_len,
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
        // Large uncompressed BLOB_PART payloads (> 1 MiB) store only their tiny
        // 4-byte length + JSON header literally and represent the raw blob slice
        // parametrically so peak test memory stays bounded for > 256 MiB streams.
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
                    seed: self.blob_seed,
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
                SegmentKind::Pattern { blob_offset, seed } => {
                    for i in 0..copy_len {
                        out[out_pos + i] = pattern_byte(
                            blob_offset + local_off + u64::try_from(i).unwrap(),
                            *seed,
                        );
                    }
                }
            }
            cursor = inter_end;
            out_pos += copy_len;
        }
        Ok(out)
    }
}

#[test]
fn synthetic_over_256_mib_virtual_stream_proves_bounded_memory_and_no_cap() {
    // 270 MiB = 54 x 5 MiB parts, strictly exceeding the former 256 MiB ceiling!
    let huge_len: u64 = 270 * 1024 * 1024;
    let seed = 0x5A_u8;
    let virtual_blob = PatternBlobSource::new(huge_len, seed);
    let mut recorder = VirtualArchiveBuilder::new(seed);

    let (manifest, bytes_written) = encode_backup_to_sink(
        &PureRustBulkCrypto,
        &mut TestRng(9),
        &[],
        &[],
        &[BackupBlobStreamEntry {
            storage_key: "att/huge-270m",
            source: &virtual_blob,
        }],
        &[],
        BackupSourceMetadata {
            database_id: Some("db-huge".to_owned()),
            signing_fingerprint: None,
            user_agent: None,
        },
        "2026-06-15T10:20:30.000Z",
        None,
        None,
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
