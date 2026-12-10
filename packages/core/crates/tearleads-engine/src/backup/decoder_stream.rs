//! Streaming `.tbu` v19 chunk reader, lightweight pass-1 blob part index, and
//! lazy pass-2 [`IndexedBlobByteSource`] matching
//! `packages/client-sdk/src/data/backup/backupChunkReader.ts`.

use std::fmt;
use std::io::Read;
use std::sync::{Arc, Mutex};

use flate2::read::GzDecoder;
use tearleads_client::backup::header::{
    BACKUP_CHUNK_HEADER_SIZE, ParsedBackupChunkHeader, ParsedBackupFileHeader,
    build_backup_chunk_aad, derive_backup_chunk_iv, parse_backup_chunk_header,
};
use tearleads_client::backup::table::{BackupIndex, BackupTable};
use tearleads_client::ports::BulkCryptoPort;
use zeroize::Zeroizing;

use crate::blobs::{BlobByteSource, BlobError};

use super::{BackupManifest, EngineBackupError, MAX_BACKUP_DECOMPRESSED_CHUNK_BYTES};

/// Lightweight byte-offset descriptor for one authenticated `BLOB_PART` chunk
/// inside a `.tbu` v19 archive.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IndexedBlobPart {
    /// Parsed 12-byte chunk header used to re-derive IV and AAD during pass 2.
    pub chunk_header: ParsedBackupChunkHeader,
    /// Byte offset inside decoded chunk plaintext where raw blob bytes begin.
    pub data_offset_in_plaintext: usize,
    /// Exact raw attachment byte count carried in this part.
    pub part_byte_length: usize,
    /// Cumulative byte offset of this part inside the logical attachment blob.
    pub part_offset_in_blob: u64,
    /// Byte offset inside the `.tbu` archive source where this chunk's payload starts.
    pub payload_file_offset: u64,
}

/// Metadata and chunk-offset index for one authenticated attachment blob in a
/// streamed `.tbu` v19 archive (holds no blob payload bytes in RAM).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IndexedBackupBlob {
    /// Attachment storage key.
    pub storage_key: String,
    /// Total logical byte length of the attachment blob.
    pub byte_length: u64,
    /// Ordered authenticated part locations within the archive source.
    pub parts: Vec<IndexedBlobPart>,
}

/// Pass-1 authenticated `.tbu` v19 archive whose attachment blobs are lazily
/// re-read and re-authenticated on demand via [`Self::open_blob_source`].
///
/// The derived PBKDF2 encryption key (when encrypted) is wrapped in
/// [`Zeroizing`] and wiped automatically on drop.
pub struct DecodedBackupStreamArchive<'a, C: BulkCryptoPort + ?Sized, S: BlobByteSource + ?Sized> {
    /// Validated archive manifest.
    pub manifest: BackupManifest,
    /// Parsed 56-byte wire file header.
    pub header: ParsedBackupFileHeader,
    /// Archived SQLite tables and rows.
    pub tables: Vec<BackupTable>,
    /// Archived SQLite indexes.
    pub indexes: Vec<BackupIndex>,
    /// Lightweight per-blob chunk-offset indexes (no attachment bytes buffered).
    pub blobs: Vec<IndexedBackupBlob>,
    pub(super) crypto: &'a C,
    pub(super) source: &'a S,
    pub(super) key: Option<Zeroizing<[u8; 32]>>,
}

impl<C: BulkCryptoPort + ?Sized, S: BlobByteSource + ?Sized> fmt::Debug
    for DecodedBackupStreamArchive<'_, C, S>
{
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DecodedBackupStreamArchive")
            .field("encrypted", &self.header.encrypted)
            .field("manifest", &self.manifest)
            .field("table_count", &self.tables.len())
            .field("index_count", &self.indexes.len())
            .field("blob_count", &self.blobs.len())
            .field("key", &self.key.as_ref().map(|_| "[REDACTED]"))
            .finish_non_exhaustive()
    }
}

impl<C: BulkCryptoPort + ?Sized, S: BlobByteSource + ?Sized> DecodedBackupStreamArchive<'_, C, S> {
    /// Returns `true` when the wire `.tbu` archive was AES-256-GCM encrypted.
    #[must_use]
    pub const fn encrypted(&self) -> bool {
        self.header.encrypted
    }

    /// Opens a lazy pass-2 [`IndexedBlobByteSource`] for `blob` that re-reads
    /// and re-authenticates only the 5 MiB part(s) touched by each range read.
    #[must_use]
    pub fn open_blob_source<'b>(
        &'b self,
        blob: &'b IndexedBackupBlob,
    ) -> IndexedBlobByteSource<'b, C, S> {
        IndexedBlobByteSource {
            crypto: self.crypto,
            source: self.source,
            header: &self.header,
            key: self.key.as_deref(),
            byte_length: blob.byte_length,
            parts: &blob.parts,
            cached_part: Mutex::new(None),
        }
    }

    /// Opens a lazy pass-2 [`IndexedBlobByteSource`] by index into [`Self::blobs`].
    #[must_use]
    pub fn open_blob_source_at(&self, index: usize) -> Option<IndexedBlobByteSource<'_, C, S>> {
        self.blobs
            .get(index)
            .map(|blob| self.open_blob_source(blob))
    }
}

type SharedPlaintext = Arc<Zeroizing<Vec<u8>>>;
type CachedBlobPart = Mutex<Option<(usize, SharedPlaintext)>>;

/// Lazy pass-2 random-access [`BlobByteSource`] backed by indexed `BLOB_PART`
/// chunks in a `.tbu` v19 archive.
///
/// Re-reads and re-authenticates at most one 5 MiB chunk at a time, caching the
/// most recent decoded part inside [`Zeroizing`] so sequential sub-chunk reads
/// avoid redundant decryption and wipe plaintext on eviction or drop.
pub struct IndexedBlobByteSource<'a, C: BulkCryptoPort + ?Sized, S: BlobByteSource + ?Sized> {
    crypto: &'a C,
    source: &'a S,
    header: &'a ParsedBackupFileHeader,
    key: Option<&'a [u8; 32]>,
    byte_length: u64,
    parts: &'a [IndexedBlobPart],
    cached_part: CachedBlobPart,
}

impl<C: BulkCryptoPort + ?Sized, S: BlobByteSource + ?Sized> fmt::Debug
    for IndexedBlobByteSource<'_, C, S>
{
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("IndexedBlobByteSource")
            .field("encrypted", &self.header.encrypted)
            .field("byte_length", &self.byte_length)
            .field("part_count", &self.parts.len())
            .field("key", &self.key.map(|_| "[REDACTED]"))
            .finish_non_exhaustive()
    }
}

impl<C: BulkCryptoPort + ?Sized, S: BlobByteSource + ?Sized> IndexedBlobByteSource<'_, C, S> {
    fn read_part_data(&self, part_index: usize) -> Result<Arc<Zeroizing<Vec<u8>>>, BlobError> {
        {
            let guard = self.cached_part.lock().map_err(|_| {
                BlobError::Io("Indexed backup blob part cache lock poisoned.".to_owned())
            })?;
            if let Some((cached_idx, ref cached_data)) = *guard
                && cached_idx == part_index
            {
                return Ok(Arc::clone(cached_data));
            }
        }

        let part = self.parts.get(part_index).ok_or_else(|| {
            BlobError::InvalidInput("Backup blob part index is out of range.".to_owned())
        })?;
        let plaintext = decode_chunk_payload_from_source(
            self.crypto,
            self.source,
            self.header,
            self.key,
            &part.chunk_header,
            part.payload_file_offset,
        )
        .map_err(map_backup_error_to_blob)?;

        let end = part
            .data_offset_in_plaintext
            .checked_add(part.part_byte_length)
            .ok_or_else(|| {
                BlobError::Integrity("Backup blob part bounds overflow during read.".to_owned())
            })?;
        let slice = plaintext
            .get(part.data_offset_in_plaintext..end)
            .ok_or_else(|| {
                BlobError::Integrity("Backup blob part was truncated during read.".to_owned())
            })?;
        if slice.len() != part.part_byte_length {
            return Err(BlobError::Integrity(
                "Backup blob part was truncated during read.".to_owned(),
            ));
        }

        let part_data = Arc::new(Zeroizing::new(slice.to_vec()));
        let mut guard = self.cached_part.lock().map_err(|_| {
            BlobError::Io("Indexed backup blob part cache lock poisoned.".to_owned())
        })?;
        *guard = Some((part_index, Arc::clone(&part_data)));
        Ok(part_data)
    }
}

impl<C: BulkCryptoPort + ?Sized, S: BlobByteSource + ?Sized> BlobByteSource
    for IndexedBlobByteSource<'_, C, S>
{
    fn byte_length(&self) -> u64 {
        self.byte_length
    }

    fn read_range(&self, offset: u64, len: usize) -> Result<Vec<u8>, BlobError> {
        let len_u64 = u64::try_from(len)
            .map_err(|_| BlobError::InvalidInput("Blob read length exceeds u64.".to_owned()))?;
        let end_offset = offset
            .checked_add(len_u64)
            .ok_or_else(|| BlobError::InvalidInput("Blob read range overflow.".to_owned()))?;
        if end_offset > self.byte_length {
            return Err(BlobError::InvalidInput(
                "Backup blob read range is out of bounds.".to_owned(),
            ));
        }
        if len == 0 {
            if self.byte_length == 0 && !self.parts.is_empty() {
                let _ = self.read_part_data(0)?;
            }
            return Ok(Vec::new());
        }

        let mut out = vec![0_u8; len];
        let mut out_offset = 0_usize;
        let mut cursor = offset;
        let mut remaining = len;

        let start_part = self.parts.partition_point(|part| {
            let part_end = part
                .part_offset_in_blob
                .saturating_add(u64::try_from(part.part_byte_length).unwrap_or(0));
            part_end <= cursor
        });

        for (rel_idx, part) in self
            .parts
            .get(start_part..)
            .unwrap_or(&[])
            .iter()
            .enumerate()
        {
            if part.part_offset_in_blob >= end_offset {
                break;
            }
            let part_end = part
                .part_offset_in_blob
                .saturating_add(u64::try_from(part.part_byte_length).unwrap_or(0));
            if part_end <= cursor {
                continue;
            }
            let part_data = self.read_part_data(start_part + rel_idx)?;
            let start_in_part =
                usize::try_from(cursor - part.part_offset_in_blob).map_err(|_| {
                    BlobError::Integrity("Backup blob part offset exceeds usize.".to_owned())
                })?;
            let avail_in_part = part.part_byte_length.saturating_sub(start_in_part);
            let copy_len = remaining.min(avail_in_part);
            let Some(src_slice) = part_data.get(start_in_part..start_in_part + copy_len) else {
                return Err(BlobError::Integrity(
                    "Backup blob part slice out of bounds during read.".to_owned(),
                ));
            };
            let Some(dst_slice) = out.get_mut(out_offset..out_offset + copy_len) else {
                return Err(BlobError::Io(
                    "Internal backup blob output buffer bounds error.".to_owned(),
                ));
            };
            dst_slice.copy_from_slice(src_slice);
            out_offset += copy_len;
            cursor = cursor.saturating_add(u64::try_from(copy_len).unwrap_or(0));
            remaining -= copy_len;
            if remaining == 0 {
                break;
            }
        }

        if remaining != 0 {
            return Err(BlobError::Integrity(
                "Backup blob read did not cover requested bytes.".to_owned(),
            ));
        }
        Ok(out)
    }
}

fn map_backup_error_to_blob(err: EngineBackupError) -> BlobError {
    match err {
        EngineBackupError::Blob(blob_err) => blob_err,
        EngineBackupError::Authentication(msg) | EngineBackupError::InvalidArchive(msg) => {
            BlobError::Integrity(msg)
        }
        other => BlobError::Io(other.to_string()),
    }
}

pub(super) fn gzip_decompress_bounded(compressed: &[u8]) -> Result<Vec<u8>, EngineBackupError> {
    let decoder = GzDecoder::new(compressed);
    let limit = u64::try_from(MAX_BACKUP_DECOMPRESSED_CHUNK_BYTES)
        .unwrap_or(u64::MAX)
        .saturating_add(1);
    let mut out = Vec::new();
    decoder
        .take(limit)
        .read_to_end(&mut out)
        .map_err(|e| EngineBackupError::InvalidArchive(format!("gzip decompress failed: {e}")))?;
    if out.len() > MAX_BACKUP_DECOMPRESSED_CHUNK_BYTES {
        return Err(EngineBackupError::InvalidArchive(format!(
            "Backup chunk exceeds the {MAX_BACKUP_DECOMPRESSED_CHUNK_BYTES}-byte limit."
        )));
    }
    Ok(out)
}

pub(super) fn decode_chunk_payload_from_source<
    C: BulkCryptoPort + ?Sized,
    S: BlobByteSource + ?Sized,
>(
    crypto: &C,
    source: &S,
    header: &ParsedBackupFileHeader,
    key: Option<&[u8; 32]>,
    parsed_hdr: &ParsedBackupChunkHeader,
    payload_file_offset: u64,
) -> Result<Vec<u8>, EngineBackupError> {
    let payload_len_u64 = u64::from(parsed_hdr.payload_length);
    let payload_end = payload_file_offset
        .checked_add(payload_len_u64)
        .ok_or_else(|| {
            EngineBackupError::InvalidArchive("Backup chunk payload truncated.".to_owned())
        })?;
    if payload_end > source.byte_length() {
        return Err(EngineBackupError::InvalidArchive(
            "Backup chunk payload truncated.".to_owned(),
        ));
    }
    let payload_len = usize::try_from(parsed_hdr.payload_length).map_err(|_| {
        EngineBackupError::InvalidArchive("Backup chunk payload exceeds memory.".to_owned())
    })?;
    let payload_bytes = if payload_len == 0 {
        Vec::new()
    } else {
        source.read_range(payload_file_offset, payload_len)?
    };
    if payload_bytes.len() != payload_len {
        return Err(EngineBackupError::InvalidArchive(
            "Backup chunk payload truncated.".to_owned(),
        ));
    }

    let body = if let Some(k) = key {
        let iv = derive_backup_chunk_iv(&header.base_iv, f64::from(parsed_hdr.chunk_index))?;
        let aad =
            build_backup_chunk_aad(&header.raw_header_bytes, &parsed_hdr.raw_chunk_header_bytes)?;
        crypto
            .aes_256_gcm_open(k, &iv, &aad, &payload_bytes)
            .map_err(|_| {
                EngineBackupError::Authentication(
                    "Backup password is incorrect or the file is corrupt.".to_owned(),
                )
            })?
    } else {
        payload_bytes
    };

    if parsed_hdr.compressed {
        gzip_decompress_bounded(&body)
    } else {
        if body.len() > MAX_BACKUP_DECOMPRESSED_CHUNK_BYTES {
            return Err(EngineBackupError::InvalidArchive(format!(
                "Backup chunk exceeds the {MAX_BACKUP_DECOMPRESSED_CHUNK_BYTES}-byte limit."
            )));
        }
        Ok(body)
    }
}

pub(super) fn read_chunk_from_source<C: BulkCryptoPort + ?Sized, S: BlobByteSource + ?Sized>(
    crypto: &C,
    source: &S,
    header: &ParsedBackupFileHeader,
    key: Option<&[u8; 32]>,
    offset: &mut u64,
    chunk_index: u32,
) -> Result<(ParsedBackupChunkHeader, u64, Vec<u8>), EngineBackupError> {
    let hdr_size_u64 = u64::try_from(BACKUP_CHUNK_HEADER_SIZE).unwrap_or(12);
    let payload_file_offset = offset.checked_add(hdr_size_u64).ok_or_else(|| {
        EngineBackupError::InvalidArchive("Backup chunk header truncated.".to_owned())
    })?;
    if payload_file_offset > source.byte_length() {
        return Err(EngineBackupError::InvalidArchive(
            "Backup chunk header truncated.".to_owned(),
        ));
    }
    let hdr_bytes = source.read_range(*offset, BACKUP_CHUNK_HEADER_SIZE)?;
    let parsed_hdr = parse_backup_chunk_header(&hdr_bytes, f64::from(chunk_index))?;
    let payload_end = payload_file_offset
        .checked_add(u64::from(parsed_hdr.payload_length))
        .ok_or_else(|| {
            EngineBackupError::InvalidArchive("Backup chunk payload truncated.".to_owned())
        })?;
    let plaintext = decode_chunk_payload_from_source(
        crypto,
        source,
        header,
        key,
        &parsed_hdr,
        payload_file_offset,
    )?;
    *offset = payload_end;
    Ok((parsed_hdr, payload_file_offset, plaintext))
}
