//! Streaming attachment blob v2 encryption (`prepare_blob_encryption`) and
//! authenticated envelope parsing/decryption (`parse_blob_v2_envelope`,
//! `decrypt_blob_v2_bytes`).

use serde_json::Value;
use sha2::{Digest as _, Sha256};
use tearleads_client::ports::BulkCryptoPort;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use zeroize::Zeroizing;

use crate::blobs::BlobByteSource;
use crate::blobs::envelope::{AES_GCM_TAG_BYTES, MAX_BLOB_HEADER_BYTES};

use super::super::crypto_blobs::{
    BLOB_CHUNK_SIZE_BYTES, BLOB_ENCRYPTED_BYTES_FORMAT, BLOB_ENVELOPE_V2_MAGIC, BlobChunkAadInput,
    BlobEnvelopeV2Header, blob_content_record_chunk_aad, derive_blob_base_iv, derive_blob_chunk_iv,
    derive_blob_content_record_key, encode_blob_envelope_v2_header,
};
use super::super::crypto_records::{
    CONTENT_RECORD_ENCRYPTION_SUITE, compute_content_record_nonce_domain_hash,
};
use super::super::{SyncError, hex_lower};
use super::parts::{
    EncryptedUploadPartsLayout, compute_blob_chunk_count, compute_blob_content_metadata_hash,
    compute_blob_encrypted_byte_length,
};

/// Prepared deterministic blob v2 encryption plan ready for multipart staging
/// and `WriteHeader` signing.
pub struct BlobEncryptionPlan {
    /// Owning organization ID.
    pub organization_id: String,
    /// Server blob `UUIDv4`.
    pub blob_id: String,
    /// Positive content-key epoch.
    pub content_key_epoch: u32,
    /// Fixed plaintext chunk size (`BLOB_CHUNK_SIZE_BYTES = 5 MiB`).
    pub chunk_size: usize,
    /// Number of encrypted AES-GCM chunks (`>= 1`).
    pub chunk_count: u32,
    /// Plaintext byte length.
    pub plaintext_byte_length: u64,
    /// Hex SHA-256 of the plaintext bytes.
    pub plaintext_sha256: String,
    /// Total encrypted v2 envelope byte length.
    pub encrypted_byte_length: u64,
    /// Hex SHA-256 of the full encrypted v2 envelope (`ciphertextHash` in `WriteHeader`).
    pub encrypted_sha256: String,
    /// 64-hex `blobContentMetadataHash`.
    pub metadata_hash: String,
    /// 64-hex `nonceDomainHash`.
    pub nonce_domain_hash: String,
    /// Derived 12-byte base IV.
    pub base_iv: [u8; 12],
    /// Derived 32-byte AES-256-GCM record key (redacted & zeroized).
    record_key: Zeroizing<[u8; 32]>,
    /// R2 transport part layout (`part_size = chunk_size + 16 + header.len()`).
    pub layout: EncryptedUploadPartsLayout,
}

impl std::fmt::Debug for BlobEncryptionPlan {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BlobEncryptionPlan")
            .field("organization_id", &self.organization_id)
            .field("blob_id", &self.blob_id)
            .field("content_key_epoch", &self.content_key_epoch)
            .field("plaintext_byte_length", &self.plaintext_byte_length)
            .field("encrypted_byte_length", &self.encrypted_byte_length)
            .field("part_count", &self.layout.part_count)
            .field("record_key", &"[REDACTED]")
            .finish_non_exhaustive()
    }
}

impl BlobEncryptionPlan {
    /// Encrypts 0-based plaintext chunk `chunk_index` from `source`.
    ///
    /// # Errors
    /// Returns [`SyncError`] on bounds, source read, or AEAD failure.
    pub fn encrypt_chunk<C: BulkCryptoPort + ?Sized, S: BlobByteSource + ?Sized>(
        &self,
        crypto: &C,
        source: &S,
        chunk_index: u32,
    ) -> Result<Vec<u8>, SyncError> {
        if chunk_index >= self.chunk_count {
            return Err(SyncError::Crypto(
                "blob chunk index out of range".to_owned(),
            ));
        }
        let cs_u64 = u64::try_from(self.chunk_size).unwrap_or(1);
        let offset = u64::from(chunk_index) * cs_u64;
        let len_u64 = if self.plaintext_byte_length == 0 {
            0
        } else {
            self.plaintext_byte_length
                .saturating_sub(offset)
                .min(cs_u64)
        };
        let len = usize::try_from(len_u64)
            .map_err(|_| SyncError::Crypto("chunk length exceeds usize".to_owned()))?;
        let plain = Zeroizing::new(if len == 0 {
            Vec::new()
        } else {
            source
                .read_range(offset, len)
                .map_err(|e| SyncError::Crypto(format!("blob source read failed: {e}")))?
        });
        let iv = derive_blob_chunk_iv(&self.base_iv, chunk_index);
        let aad = blob_content_record_chunk_aad(&BlobChunkAadInput {
            organization_id: &self.organization_id,
            blob_id: &self.blob_id,
            content_key_epoch: self.content_key_epoch,
            content_record_id: &self.blob_id,
            chunk_count: self.chunk_count,
            chunk_index,
            chunk_plaintext_byte_length: len_u64,
            chunk_size: self.chunk_size,
            metadata_hash: &self.metadata_hash,
            nonce_domain_hash: &self.nonce_domain_hash,
            plaintext_byte_length: self.plaintext_byte_length,
        })?;
        Ok(crypto.aes_256_gcm_seal(&*self.record_key, &iv, &aad, &plain)?)
    }

    /// Materializes 0-based R2 transport part `part_index` from `source`.
    ///
    /// # Errors
    /// Returns [`SyncError`] on encryption or read failure.
    pub fn encrypt_transport_part<C: BulkCryptoPort + ?Sized, S: BlobByteSource + ?Sized>(
        &self,
        crypto: &C,
        source: &S,
        part_index: usize,
    ) -> Result<Vec<u8>, SyncError> {
        self.layout
            .assemble_part(part_index, |idx| self.encrypt_chunk(crypto, source, idx))
    }

    /// Materializes 0-based R2 transport part `part_index`, reusing `last_chunk`
    /// across adjacent parts so straddling chunks are encrypted only once.
    ///
    /// # Errors
    /// Returns [`SyncError`] on encryption or read failure.
    pub fn encrypt_transport_part_cached<C: BulkCryptoPort + ?Sized, S: BlobByteSource + ?Sized>(
        &self,
        crypto: &C,
        source: &S,
        part_index: usize,
        last_chunk: &mut Option<(u32, Vec<u8>)>,
    ) -> Result<Vec<u8>, SyncError> {
        self.layout
            .assemble_part_cached(part_index, last_chunk, |idx| {
                self.encrypt_chunk(crypto, source, idx)
            })
    }
}

/// Prepares a deterministic blob v2 encryption plan (`chunk_size == 5 MiB`,
/// streaming plaintext & ciphertext SHA-256 passes) matching `prepareBlobEncryption`.
///
/// # Errors
/// Returns [`SyncError`] on invalid bounds, source read failure, or crypto error.
pub fn prepare_blob_encryption<C: BulkCryptoPort + ?Sized, S: BlobByteSource + ?Sized>(
    crypto: &C,
    organization_id: &str,
    blob_id: &str,
    content_key_epoch: u32,
    blob_dek: &[u8; 32],
    nonce_seed: &[u8; 12],
    source: &S,
) -> Result<BlobEncryptionPlan, SyncError> {
    if organization_id.is_empty() || blob_id.is_empty() || content_key_epoch < 1 {
        return Err(SyncError::Crypto(
            "blob encryption requires organizationId, blobId, and epoch >= 1".to_owned(),
        ));
    }
    let chunk_size = BLOB_CHUNK_SIZE_BYTES;
    let plaintext_byte_length = source.byte_length();
    let chunk_count = compute_blob_chunk_count(plaintext_byte_length, chunk_size)?;
    let plaintext_sha256 = hash_source_sha256(source, chunk_size, chunk_count)?;
    let base_iv = derive_blob_base_iv(chunk_size, nonce_seed, &plaintext_sha256)?;
    let nonce_domain_hash = compute_content_record_nonce_domain_hash(
        1,
        organization_id,
        "blob",
        blob_id,
        content_key_epoch,
        blob_id,
    )?;
    let metadata_hash = compute_blob_content_metadata_hash(
        blob_id,
        plaintext_byte_length,
        chunk_count,
        chunk_size,
        content_key_epoch,
    )?;
    let record_key = derive_blob_content_record_key(
        blob_dek,
        organization_id,
        blob_id,
        content_key_epoch,
        blob_id,
    )?;
    let header_bytes = encode_blob_envelope_v2_header(&BlobEnvelopeV2Header {
        blob_id: blob_id.to_owned(),
        byte_length: plaintext_byte_length,
        chunk_count,
        chunk_size,
        content_key_epoch,
        content_record_id: blob_id.to_owned(),
        encryption_suite: CONTENT_RECORD_ENCRYPTION_SUITE.to_owned(),
        iv: encode_canonical_base64(&base_iv),
        metadata_hash: metadata_hash.clone(),
        nonce_domain_hash: nonce_domain_hash.clone(),
    })?;
    let encrypted_byte_length =
        compute_blob_encrypted_byte_length(header_bytes.len(), plaintext_byte_length, chunk_count)?;
    let layout = EncryptedUploadPartsLayout::new(
        encrypted_byte_length,
        chunk_size + AES_GCM_TAG_BYTES,
        header_bytes,
    )?;
    let mut plan = BlobEncryptionPlan {
        organization_id: organization_id.to_owned(),
        blob_id: blob_id.to_owned(),
        content_key_epoch,
        chunk_size,
        chunk_count,
        plaintext_byte_length,
        plaintext_sha256,
        encrypted_byte_length,
        encrypted_sha256: String::new(),
        metadata_hash,
        nonce_domain_hash,
        base_iv,
        record_key,
        layout,
    };
    let mut hasher = Sha256::new();
    hasher.update(&plan.layout.header_bytes);
    for idx in 0..chunk_count {
        let ct = plan.encrypt_chunk(crypto, source, idx)?;
        hasher.update(&ct);
    }
    plan.encrypted_sha256 = hex_lower(&hasher.finalize());
    Ok(plan)
}

fn hash_source_sha256<S: BlobByteSource + ?Sized>(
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
            hasher.update(&*chunk);
        }
    }
    Ok(hex_lower(&hasher.finalize()))
}

/// Parsed blob v2 header + byte offset where chunk `0` ciphertext begins.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedBlobV2Envelope {
    /// Validated wire header.
    pub header: BlobEnvelopeV2Header,
    /// Decoded 12-byte base IV.
    pub base_iv: [u8; 12],
    /// Byte offset where chunk `0` ciphertext starts.
    pub payload_offset: usize,
}

/// Parses and validates a complete encrypted attachment blob v2 byte buffer
/// (`parseBlobEncryptedBytes` parity).
///
/// # Errors
/// Returns [`SyncError::Crypto`] on bad magic, header JSON, chunk layout, or length mismatch.
pub fn parse_blob_v2_envelope(bytes: &[u8]) -> Result<ParsedBlobV2Envelope, SyncError> {
    let fixed_len = BLOB_ENVELOPE_V2_MAGIC.len() + 4;
    if bytes.len() < fixed_len
        || bytes.get(..BLOB_ENVELOPE_V2_MAGIC.len()) != Some(BLOB_ENVELOPE_V2_MAGIC)
    {
        return Err(SyncError::Crypto(
            "invalid blob v2 envelope magic".to_owned(),
        ));
    }
    let len_arr: [u8; 4] = bytes
        .get(BLOB_ENVELOPE_V2_MAGIC.len()..fixed_len)
        .and_then(|s| s.try_into().ok())
        .ok_or_else(|| SyncError::Crypto("truncated blob v2 header length".to_owned()))?;
    let header_len = usize::try_from(u32::from_be_bytes(len_arr)).unwrap_or(usize::MAX);
    if header_len == 0 || header_len > MAX_BLOB_HEADER_BYTES {
        return Err(SyncError::Crypto(
            "blob v2 header length out of range".to_owned(),
        ));
    }
    let payload_offset = fixed_len
        .checked_add(header_len)
        .ok_or_else(|| SyncError::Crypto("blob v2 header offset overflow".to_owned()))?;
    let hdr_bytes = bytes
        .get(fixed_len..payload_offset)
        .ok_or_else(|| SyncError::Crypto("truncated blob v2 header JSON".to_owned()))?;
    let (header, base_iv) = parse_header_fields(hdr_bytes)?;
    let expected_total =
        compute_blob_encrypted_byte_length(payload_offset, header.byte_length, header.chunk_count)?;
    if u64::try_from(bytes.len()).unwrap_or(u64::MAX) != expected_total {
        return Err(SyncError::Crypto(
            "blob v2 encrypted byte length mismatch".to_owned(),
        ));
    }
    Ok(ParsedBlobV2Envelope {
        header,
        base_iv,
        payload_offset,
    })
}

fn parse_header_fields(hdr_bytes: &[u8]) -> Result<(BlobEnvelopeV2Header, [u8; 12]), SyncError> {
    let val: Value = serde_json::from_slice(hdr_bytes)
        .map_err(|_| SyncError::Crypto("invalid blob v2 header JSON".to_owned()))?;
    let obj = val
        .as_object()
        .ok_or_else(|| SyncError::Crypto("blob v2 header must be object".to_owned()))?;
    let get_s = |k: &str| {
        obj.get(k)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| SyncError::Crypto(format!("blob v2 header missing {k}")))
    };
    if get_s("format")? != BLOB_ENCRYPTED_BYTES_FORMAT
        || obj.get("version").and_then(Value::as_u64) != Some(2)
        || get_s("encryptionSuite")? != CONTENT_RECORD_ENCRYPTION_SUITE
    {
        return Err(SyncError::Crypto(
            "blob v2 header format/version/suite mismatch".to_owned(),
        ));
    }
    let byte_length = obj
        .get("byteLength")
        .and_then(Value::as_u64)
        .ok_or_else(|| SyncError::Crypto("blob v2 header missing byteLength".to_owned()))?;
    let chunk_size_u64 = obj
        .get("chunkSize")
        .and_then(Value::as_u64)
        .ok_or_else(|| SyncError::Crypto("blob v2 header missing chunkSize".to_owned()))?;
    if chunk_size_u64 != u64::try_from(BLOB_CHUNK_SIZE_BYTES).unwrap_or(0) {
        return Err(SyncError::Crypto(
            "blob v2 chunkSize must equal 5 MiB".to_owned(),
        ));
    }
    let expected_chunks = compute_blob_chunk_count(byte_length, BLOB_CHUNK_SIZE_BYTES)?;
    if obj.get("chunkCount").and_then(Value::as_u64) != Some(u64::from(expected_chunks)) {
        return Err(SyncError::Crypto(
            "blob v2 chunkCount disagrees with byteLength".to_owned(),
        ));
    }
    let epoch_u64 = obj
        .get("contentKeyEpoch")
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
        .ok_or_else(|| SyncError::Crypto("blob v2 header invalid contentKeyEpoch".to_owned()))?;
    let content_key_epoch = u32::try_from(epoch_u64)
        .map_err(|_| SyncError::Crypto("blob v2 contentKeyEpoch exceeds u32".to_owned()))?;
    let iv_str = get_s("iv")?;
    let iv_vec = decode_canonical_base64(iv_str)
        .ok_or_else(|| SyncError::Crypto("blob v2 iv is not canonical base64".to_owned()))?;
    let base_iv: [u8; 12] = iv_vec
        .as_slice()
        .try_into()
        .map_err(|_| SyncError::Crypto("blob v2 iv must be 12 bytes".to_owned()))?;
    Ok((
        BlobEnvelopeV2Header {
            blob_id: get_s("blobId")?.to_owned(),
            byte_length,
            chunk_count: expected_chunks,
            chunk_size: BLOB_CHUNK_SIZE_BYTES,
            content_key_epoch,
            content_record_id: get_s("contentRecordId")?.to_owned(),
            encryption_suite: CONTENT_RECORD_ENCRYPTION_SUITE.to_owned(),
            iv: iv_str.to_owned(),
            metadata_hash: get_s("metadataHash")?.to_owned(),
            nonce_domain_hash: get_s("nonceDomainHash")?.to_owned(),
        },
        base_iv,
    ))
}

/// Validates envelope metadata against `(organization_id, expected_blob_id, expected_epoch)`
/// and decrypts all chunks of a blob v2 byte buffer.
///
/// # Errors
/// Returns [`SyncError::Crypto`] or [`SyncError::Port`] if any header check or AEAD tag fails.
pub fn decrypt_blob_v2_bytes<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    blob_dek: &[u8; 32],
    organization_id: &str,
    expected_blob_id: &str,
    expected_epoch: u32,
    encrypted_bytes: &[u8],
) -> Result<Zeroizing<Vec<u8>>, SyncError> {
    let parsed = parse_blob_v2_envelope(encrypted_bytes)?;
    let hdr = &parsed.header;
    if hdr.blob_id != expected_blob_id
        || hdr.content_record_id != expected_blob_id
        || hdr.content_key_epoch != expected_epoch
    {
        return Err(SyncError::Crypto(
            "blob v2 header identity/epoch mismatch".to_owned(),
        ));
    }
    let expected_nonce = compute_content_record_nonce_domain_hash(
        1,
        organization_id,
        "blob",
        expected_blob_id,
        hdr.content_key_epoch,
        &hdr.content_record_id,
    )?;
    let expected_meta = compute_blob_content_metadata_hash(
        expected_blob_id,
        hdr.byte_length,
        hdr.chunk_count,
        hdr.chunk_size,
        hdr.content_key_epoch,
    )?;
    if hdr.nonce_domain_hash != expected_nonce || hdr.metadata_hash != expected_meta {
        return Err(SyncError::Crypto(
            "blob v2 nonce or metadata hash mismatch".to_owned(),
        ));
    }
    let record_key = derive_blob_content_record_key(
        blob_dek,
        organization_id,
        expected_blob_id,
        hdr.content_key_epoch,
        &hdr.content_record_id,
    )?;
    let plain_cap = usize::try_from(hdr.byte_length)
        .map_err(|_| SyncError::Crypto("blob plaintext size exceeds memory".to_owned()))?;
    let mut plaintext = Zeroizing::new(Vec::with_capacity(plain_cap));
    let mut pos = parsed.payload_offset;
    let cs_u64 = u64::try_from(hdr.chunk_size).unwrap_or(1);

    for idx in 0..hdr.chunk_count {
        let off = u64::from(idx) * cs_u64;
        let chunk_plain_len = if hdr.byte_length == 0 {
            0_u64
        } else {
            hdr.byte_length.saturating_sub(off).min(cs_u64)
        };
        let ct_len = usize::try_from(chunk_plain_len)
            .ok()
            .and_then(|n| n.checked_add(AES_GCM_TAG_BYTES))
            .ok_or_else(|| SyncError::Crypto("blob chunk ciphertext length overflow".to_owned()))?;
        let ct_slice = encrypted_bytes
            .get(pos..pos + ct_len)
            .ok_or_else(|| SyncError::Crypto("truncated blob v2 chunk ciphertext".to_owned()))?;
        let iv = derive_blob_chunk_iv(&parsed.base_iv, idx);
        let aad = blob_content_record_chunk_aad(&BlobChunkAadInput {
            organization_id,
            blob_id: expected_blob_id,
            content_key_epoch: hdr.content_key_epoch,
            content_record_id: &hdr.content_record_id,
            chunk_count: hdr.chunk_count,
            chunk_index: idx,
            chunk_plaintext_byte_length: chunk_plain_len,
            chunk_size: hdr.chunk_size,
            metadata_hash: &hdr.metadata_hash,
            nonce_domain_hash: &hdr.nonce_domain_hash,
            plaintext_byte_length: hdr.byte_length,
        })?;
        let opened = Zeroizing::new(crypto.aes_256_gcm_open(&*record_key, &iv, &aad, ct_slice)?);
        if u64::try_from(opened.len()).unwrap_or(u64::MAX) != chunk_plain_len {
            return Err(SyncError::Crypto(
                "decrypted blob chunk length mismatch".to_owned(),
            ));
        }
        plaintext.extend_from_slice(&opened);
        pos += ct_len;
    }
    Ok(plaintext)
}
