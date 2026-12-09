//! Attachment blob v2 metadata hashing, chunk/size math, and R2 fixed-size
//! transport part repartitioning (`encryptedUploadParts.ts` parity).

use sha2::{Digest as _, Sha256};
use tearleads_core::canonical::CanonicalJson;
use tearleads_core::hash::sha256_bytes;
use zeroize::Zeroizing;

use crate::blobs::BlobByteSource;
use crate::blobs::envelope::AES_GCM_TAG_BYTES;

use super::super::crypto::{canonical_domain_bytes, canonical_obj, canonical_u64};
use super::super::crypto_blobs::{BLOB_ENCRYPTED_BYTES_FORMAT, MAX_BLOB_CHUNK_COUNT};
use super::super::{SyncError, hex_lower};

/// Maximum encrypted multipart upload part byte length (`32 MiB`).
pub const MAX_MULTIPART_BLOB_PART_BYTES: usize = 32 * 1024 * 1024;

/// Computes `blobContentMetadataHash` matching
/// `packages/crypto/src/envelopes/blobContentMetadata.ts`.
///
/// # Errors
/// Returns [`SyncError::Crypto`] on canonical encoding failure or invalid bounds.
pub fn compute_blob_content_metadata_hash(
    blob_id: &str,
    byte_length: u64,
    chunk_count: u32,
    chunk_size: usize,
    content_key_epoch: u32,
) -> Result<String, SyncError> {
    if blob_id.is_empty() || chunk_count == 0 || chunk_size == 0 || content_key_epoch < 1 {
        return Err(SyncError::Crypto(
            "blob content metadata requires non-empty blobId and positive layout bounds".to_owned(),
        ));
    }
    let chunk_size_u64 = u64::try_from(chunk_size)
        .map_err(|_| SyncError::Crypto("chunkSize exceeds u64".to_owned()))?;
    let payload = canonical_obj(vec![
        ("blobId", CanonicalJson::from(blob_id)),
        ("byteLength", canonical_u64(byte_length)?),
        ("chunkCount", canonical_u64(u64::from(chunk_count))?),
        ("chunkSize", canonical_u64(chunk_size_u64)?),
        (
            "contentKeyEpoch",
            canonical_u64(u64::from(content_key_epoch))?,
        ),
        ("format", CanonicalJson::from(BLOB_ENCRYPTED_BYTES_FORMAT)),
        ("recordKind", CanonicalJson::from("blob_bytes")),
        ("version", canonical_u64(2)?),
    ])?;
    let frame = canonical_domain_bytes("tearleads.blob.content-record-metadata", payload)?;
    Ok(hex_lower(&sha256_bytes(&frame)))
}

/// Computes `max(1, ceil(plaintext_byte_length / chunk_size))`, enforcing
/// `<= MAX_BLOB_CHUNK_COUNT`.
///
/// # Errors
/// Returns [`SyncError::Crypto`] when `chunk_size == 0` or chunk count exceeds `10_000`.
pub fn compute_blob_chunk_count(
    plaintext_byte_length: u64,
    chunk_size: usize,
) -> Result<u32, SyncError> {
    if chunk_size == 0 {
        return Err(SyncError::Crypto("blob chunk size must be > 0".to_owned()));
    }
    let cs = u64::try_from(chunk_size).unwrap_or(1);
    let count = plaintext_byte_length.div_ceil(cs).max(1);
    if count > u64::try_from(MAX_BLOB_CHUNK_COUNT).unwrap_or(10_000) {
        return Err(SyncError::Crypto(format!(
            "blob chunk count {count} exceeds maximum {MAX_BLOB_CHUNK_COUNT}"
        )));
    }
    u32::try_from(count).map_err(|_| SyncError::Crypto("blob chunk count overflow".to_owned()))
}

/// Computes exact encrypted byte length of a blob v2 envelope.
///
/// # Errors
/// Returns [`SyncError::Crypto`] on integer overflow.
pub fn compute_blob_encrypted_byte_length(
    header_byte_length: usize,
    plaintext_byte_length: u64,
    chunk_count: u32,
) -> Result<u64, SyncError> {
    let hdr = u64::try_from(header_byte_length)
        .map_err(|_| SyncError::Crypto("header byte length exceeds u64".to_owned()))?;
    let tags = u64::from(chunk_count)
        .checked_mul(u64::try_from(AES_GCM_TAG_BYTES).unwrap_or(16))
        .ok_or_else(|| SyncError::Crypto("blob tag byte length overflow".to_owned()))?;
    hdr.checked_add(plaintext_byte_length)
        .and_then(|v| v.checked_add(tags))
        .ok_or_else(|| SyncError::Crypto("blob encrypted byte length overflow".to_owned()))
}

/// Pure R2 transport part layout matching `createEncryptedUploadParts` in
/// `packages/client-sdk/src/data/blobs/attachments/encryptedUploadParts.ts`.
///
/// Including `header_bytes.len()` in `transport_part_size` keeps every non-final
/// part equal-sized (R2 requirement) and caps max-size envelopes at `10,000` parts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EncryptedUploadPartsLayout {
    /// Total encrypted envelope byte length.
    pub total_byte_length: u64,
    /// Encrypted chunk stride (`plaintext_chunk_size + AES_GCM_TAG_BYTES`).
    pub encrypted_chunk_stride: usize,
    /// Fixed transport part size (`encrypted_chunk_stride + header_bytes.len()`).
    pub transport_part_size: usize,
    /// Total number of transport parts (`>= 1`).
    pub part_count: usize,
    /// Encoded v2 header prefix bytes (`BLOB_ENVELOPE_V2_MAGIC || u32_be || json`).
    pub header_bytes: Vec<u8>,
}

impl EncryptedUploadPartsLayout {
    /// Builds a validated transport part layout.
    ///
    /// # Errors
    /// Returns [`SyncError::Crypto`] if bounds overflow or exceed `MAX_MULTIPART_BLOB_PART_BYTES`.
    pub fn new(
        total_byte_length: u64,
        encrypted_chunk_stride: usize,
        header_bytes: Vec<u8>,
    ) -> Result<Self, SyncError> {
        let transport_part_size = encrypted_chunk_stride
            .checked_add(header_bytes.len())
            .ok_or_else(|| {
                SyncError::Crypto("multipart transport part size overflow".to_owned())
            })?;
        if transport_part_size == 0 || transport_part_size > MAX_MULTIPART_BLOB_PART_BYTES {
            return Err(SyncError::Crypto(format!(
                "multipart transport part size {transport_part_size} out of bounds"
            )));
        }
        let ps_u64 = u64::try_from(transport_part_size).unwrap_or(1);
        let part_count_u64 = total_byte_length.div_ceil(ps_u64).max(1);
        let part_count = usize::try_from(part_count_u64)
            .map_err(|_| SyncError::Crypto("multipart part count overflow".to_owned()))?;
        if part_count > MAX_BLOB_CHUNK_COUNT {
            return Err(SyncError::Crypto(format!(
                "multipart part count {part_count} exceeds {MAX_BLOB_CHUNK_COUNT}"
            )));
        }
        Ok(Self {
            total_byte_length,
            encrypted_chunk_stride,
            transport_part_size,
            part_count,
            header_bytes,
        })
    }

    /// Exact byte length of 0-based transport part `part_index`.
    ///
    /// # Errors
    /// Returns [`SyncError::Crypto`] when `part_index >= self.part_count`.
    pub fn part_byte_length(&self, part_index: usize) -> Result<usize, SyncError> {
        if part_index >= self.part_count {
            return Err(SyncError::Crypto(
                "multipart part index out of range".to_owned(),
            ));
        }
        let start = u64::try_from(part_index)
            .ok()
            .and_then(|i| i.checked_mul(u64::try_from(self.transport_part_size).ok()?))
            .ok_or_else(|| SyncError::Crypto("multipart part offset overflow".to_owned()))?;
        let remaining = self.total_byte_length.saturating_sub(start);
        let ps = u64::try_from(self.transport_part_size).unwrap_or(u64::MAX);
        usize::try_from(remaining.min(ps))
            .map_err(|_| SyncError::Crypto("multipart part length exceeds usize".to_owned()))
    }

    /// Materializes 0-based transport part `part_index` using `encrypt_chunk(chunk_index)`.
    ///
    /// # Errors
    /// Returns [`SyncError`] if `part_index` is out of range or `encrypt_chunk` fails.
    pub fn assemble_part<F>(
        &self,
        part_index: usize,
        encrypt_chunk: F,
    ) -> Result<Vec<u8>, SyncError>
    where
        F: FnMut(u32) -> Result<Vec<u8>, SyncError>,
    {
        let mut last_chunk = None;
        self.assemble_part_cached(part_index, &mut last_chunk, encrypt_chunk)
    }

    /// Materializes 0-based transport part `part_index`, caching the most recently
    /// encrypted chunk in `last_chunk` so sequential multi-part uploads encrypt each
    /// straddling chunk at most once instead of twice.
    ///
    /// # Errors
    /// Returns [`SyncError`] if `part_index` is out of range, slice bounds mismatch,
    /// or `encrypt_chunk` fails.
    pub fn assemble_part_cached<F>(
        &self,
        part_index: usize,
        last_chunk: &mut Option<(u32, Vec<u8>)>,
        mut encrypt_chunk: F,
    ) -> Result<Vec<u8>, SyncError>
    where
        F: FnMut(u32) -> Result<Vec<u8>, SyncError>,
    {
        let out_len = self.part_byte_length(part_index)?;
        let mut out = vec![0_u8; out_len];
        let start = u64::try_from(part_index)
            .ok()
            .and_then(|i| i.checked_mul(u64::try_from(self.transport_part_size).ok()?))
            .ok_or_else(|| SyncError::Crypto("multipart part start overflow".to_owned()))?;
        let end = start
            .checked_add(u64::try_from(out_len).unwrap_or(0))
            .ok_or_else(|| SyncError::Crypto("multipart part end overflow".to_owned()))?;
        let hdr_len = u64::try_from(self.header_bytes.len()).unwrap_or(0);

        if start < hdr_len {
            let hdr_start = usize::try_from(start).unwrap_or(0);
            let hdr_end = usize::try_from(end.min(hdr_len)).unwrap_or(0);
            let copy_len = hdr_end.saturating_sub(hdr_start);
            let dst = out.get_mut(..copy_len).ok_or_else(|| {
                SyncError::Crypto("multipart header output slice out of bounds".to_owned())
            })?;
            let src = self.header_bytes.get(hdr_start..hdr_end).ok_or_else(|| {
                SyncError::Crypto("multipart header source slice out of bounds".to_owned())
            })?;
            dst.copy_from_slice(src);
        }

        let stride_u64 = u64::try_from(self.encrypted_chunk_stride).unwrap_or(1);
        let mut pos = start.max(hdr_len);
        while pos < end {
            let rel = pos.saturating_sub(hdr_len);
            let chunk_idx_u64 = rel / stride_u64;
            let chunk_idx = u32::try_from(chunk_idx_u64)
                .map_err(|_| SyncError::Crypto("chunk index exceeds u32".to_owned()))?;
            let chunk_start = hdr_len + chunk_idx_u64 * stride_u64;
            if last_chunk.as_ref().map(|(idx, _)| *idx) != Some(chunk_idx) {
                *last_chunk = Some((chunk_idx, encrypt_chunk(chunk_idx)?));
            }
            let Some((_, chunk_bytes)) = last_chunk.as_ref() else {
                return Err(SyncError::Crypto(
                    "missing cached encrypted blob chunk".to_owned(),
                ));
            };
            let offset = usize::try_from(pos.saturating_sub(chunk_start))
                .map_err(|_| SyncError::Crypto("chunk slice offset overflow".to_owned()))?;
            let avail = chunk_bytes.len().saturating_sub(offset);
            let need = usize::try_from(end.saturating_sub(pos)).unwrap_or(0);
            let copy_len = avail.min(need);
            if copy_len == 0 {
                return Err(SyncError::Crypto(
                    "encrypted blob chunk is shorter than layout".to_owned(),
                ));
            }
            let dst_off = usize::try_from(pos.saturating_sub(start)).unwrap_or(0);
            let dst = out.get_mut(dst_off..dst_off + copy_len).ok_or_else(|| {
                SyncError::Crypto("multipart chunk output slice out of bounds".to_owned())
            })?;
            let src = chunk_bytes.get(offset..offset + copy_len).ok_or_else(|| {
                SyncError::Crypto("multipart chunk source slice out of bounds".to_owned())
            })?;
            dst.copy_from_slice(src);
            pos = pos.saturating_add(u64::try_from(copy_len).unwrap_or(0));
        }
        Ok(out)
    }
}

pub(super) fn hash_source_sha256<S: BlobByteSource + ?Sized>(
    source: &S,
    chunk_size: usize,
    chunk_count: u32,
) -> Result<String, SyncError> {
    let total = source.byte_length();
    let mut hasher = Sha256::new();
    let cs_u64 = u64::try_from(chunk_size).unwrap_or(1);
    for idx in 0..chunk_count {
        let off = u64::from(idx) * cs_u64;
        let len_u64 = total.saturating_sub(off).min(cs_u64);
        let len = usize::try_from(len_u64).unwrap_or(0);
        if len > 0 {
            let chunk =
                Zeroizing::new(source.read_range(off, len).map_err(|e| {
                    SyncError::Crypto(format!("blob source hash read failed: {e}"))
                })?);
            if chunk.len() != len {
                return Err(SyncError::Crypto(format!(
                    "blob source short read during hash: expected {len} bytes, got {}",
                    chunk.len()
                )));
            }
            hasher.update(&*chunk);
        }
    }
    Ok(hex_lower(&hasher.finalize()))
}
