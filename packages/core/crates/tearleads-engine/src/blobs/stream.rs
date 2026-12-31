//! Encrypted Blob Store v2 chunked AES-256-GCM streaming encryption and
//! random-access range decryption matching
//! `packages/client-sdk/src/data/blobs/encryptedBlobByteSource.ts`.

use tearleads_client::ports::BulkCryptoPort;
use tearleads_core::keying::base64::encode_canonical_base64;

use super::envelope::{
    AES_GCM_IV_BYTES, AES_GCM_TAG_BYTES, ENCRYPTED_BLOB_CHUNK_SIZE, ENCRYPTED_BLOB_STORE_FORMAT,
    ENCRYPTED_BLOB_STORE_VERSION, EncryptedBlobEnvelope, KeyDerivationEnvelope,
    ParsedEncryptedBlobEnvelope, get_chunk_count, get_chunk_plaintext_byte_length,
    serialize_encrypted_blob_envelope,
};
use super::{BlobByteSource, BlobError};

const CIPHER_AES_256_GCM: &str = "aes-256-gcm";

/// Derives per-chunk 12-byte AES-GCM IV via bitwise XOR of the trailing
/// big-endian `u32` word with `chunk_index`.
#[must_use]
pub fn derive_chunk_iv(
    base_iv: &[u8; AES_GCM_IV_BYTES],
    chunk_index: u32,
) -> [u8; AES_GCM_IV_BYTES] {
    let mut iv = *base_iv;
    let tail = u32::from_be_bytes([iv[8], iv[9], iv[10], iv[11]]);
    let xored = (tail ^ chunk_index).to_be_bytes();
    iv[8] = xored[0];
    iv[9] = xored[1];
    iv[10] = xored[2];
    iv[11] = xored[3];
    iv
}

/// Builds per-chunk AES-GCM AAD matching `chunkAdditionalData`:
/// `be_u32(ns.len) || ns || be_u32(key.len) || key || be_u32(chunk_index) || header_bytes`.
///
/// # Errors
/// Returns [`BlobError::InvalidInput`] if `namespace` or `storage_key` exceeds `u32::MAX` bytes.
pub fn chunk_additional_data(
    namespace: &str,
    storage_key: &str,
    chunk_index: u32,
    header_bytes: &[u8],
) -> Result<Vec<u8>, BlobError> {
    let ns_len = u32::try_from(namespace.len())
        .map_err(|_| BlobError::InvalidInput("namespace exceeds u32::MAX bytes".to_owned()))?;
    let key_len = u32::try_from(storage_key.len())
        .map_err(|_| BlobError::InvalidInput("storageKey exceeds u32::MAX bytes".to_owned()))?;
    let total = 4 + namespace.len() + 4 + storage_key.len() + 4 + header_bytes.len();
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(&ns_len.to_be_bytes());
    out.extend_from_slice(namespace.as_bytes());
    out.extend_from_slice(&key_len.to_be_bytes());
    out.extend_from_slice(storage_key.as_bytes());
    out.extend_from_slice(&chunk_index.to_be_bytes());
    out.extend_from_slice(header_bytes);
    Ok(out)
}

pub(super) struct BlobChunkSealKey<'a> {
    pub(super) key: &'a [u8; 32],
    pub(super) base_iv: &'a [u8; AES_GCM_IV_BYTES],
    pub(super) namespace: &'a str,
    pub(super) storage_key: &'a str,
}

pub(super) fn encrypt_one_chunk<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    seal: &BlobChunkSealKey<'_>,
    header_bytes: &[u8],
    chunk_index: u32,
    plaintext: &[u8],
) -> Result<Vec<u8>, BlobError> {
    let iv = derive_chunk_iv(seal.base_iv, chunk_index);
    let aad = chunk_additional_data(seal.namespace, seal.storage_key, chunk_index, header_bytes)?;
    let ciphertext = crypto
        .aes_256_gcm_seal(seal.key, &iv, &aad, plaintext)
        .map_err(|e| BlobError::Crypto(e.to_string()))?;
    if ciphertext.len() != plaintext.len() + AES_GCM_TAG_BYTES {
        return Err(BlobError::Crypto(
            "Unexpected ciphertext length.".to_owned(),
        ));
    }
    Ok(ciphertext)
}

/// Encrypts `plaintext` into the complete v2 wire payload using `crypto` (`BulkCryptoPort`).
///
/// # Errors
/// Returns [`BlobError::InvalidInput`] or [`BlobError::Crypto`].
pub fn encrypt_blob_bytes<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    key: &[u8; 32],
    base_iv: &[u8; AES_GCM_IV_BYTES],
    namespace: &str,
    storage_key: &str,
    key_derivation: Option<KeyDerivationEnvelope>,
    plaintext: &[u8],
) -> Result<Vec<u8>, BlobError> {
    if namespace.is_empty() {
        return Err(BlobError::InvalidInput(
            "Encrypted blob store namespace must be non-empty.".to_owned(),
        ));
    }
    let plaintext_len = u64::try_from(plaintext.len()).unwrap_or(u64::MAX);
    let chunk_count = get_chunk_count(plaintext_len)?;
    let envelope = EncryptedBlobEnvelope {
        chunk_count,
        chunk_size: ENCRYPTED_BLOB_CHUNK_SIZE,
        cipher: CIPHER_AES_256_GCM.to_owned(),
        format: ENCRYPTED_BLOB_STORE_FORMAT.to_owned(),
        iv: encode_canonical_base64(base_iv),
        key_derivation,
        plaintext_byte_length: plaintext_len,
        version: ENCRYPTED_BLOB_STORE_VERSION,
    };
    let (header_bytes, prefix_bytes) = serialize_encrypted_blob_envelope(&envelope)?;
    let total_cap = prefix_bytes.len()
        + plaintext.len()
        + usize::try_from(chunk_count).unwrap_or(0) * AES_GCM_TAG_BYTES;
    let mut out = Vec::with_capacity(total_cap);
    out.extend_from_slice(&prefix_bytes);

    let seal_key = BlobChunkSealKey {
        key,
        base_iv,
        namespace,
        storage_key,
    };
    for chunk_index in 0..chunk_count {
        let start = usize::try_from(chunk_index).unwrap_or(0) * ENCRYPTED_BLOB_CHUNK_SIZE;
        let len = get_chunk_plaintext_byte_length(plaintext_len, chunk_index)?;
        let slice = plaintext.get(start..start + len).unwrap_or(&[]);
        let ciphertext = encrypt_one_chunk(crypto, &seal_key, &header_bytes, chunk_index, slice)?;
        out.extend_from_slice(&ciphertext);
    }
    Ok(out)
}

pub(super) fn decrypt_one_chunk<S: BlobByteSource + ?Sized, C: BulkCryptoPort + ?Sized>(
    source: &S,
    parsed: &ParsedEncryptedBlobEnvelope,
    crypto: &C,
    key: &[u8; 32],
    namespace: &str,
    storage_key: &str,
    chunk_index: u32,
) -> Result<Vec<u8>, BlobError> {
    let expected_plain_len =
        get_chunk_plaintext_byte_length(parsed.envelope.plaintext_byte_length, chunk_index)?;
    let stride = u64::try_from(ENCRYPTED_BLOB_CHUNK_SIZE + AES_GCM_TAG_BYTES).unwrap_or(1);
    let offset = parsed
        .prefix_byte_length
        .checked_add(u64::from(chunk_index).saturating_mul(stride))
        .ok_or_else(|| BlobError::Integrity("Ciphertext chunk offset overflow.".to_owned()))?;
    let ciphertext = source.read_range(offset, expected_plain_len + AES_GCM_TAG_BYTES)?;
    let iv = derive_chunk_iv(&parsed.iv, chunk_index);
    let aad = chunk_additional_data(namespace, storage_key, chunk_index, &parsed.header_bytes)?;
    let plaintext = crypto
        .aes_256_gcm_open(key, &iv, &aad, &ciphertext)
        .map_err(|_| {
            BlobError::Integrity("Encrypted blob store payload could not be decrypted.".to_owned())
        })?;
    if plaintext.len() != expected_plain_len {
        return Err(BlobError::Integrity(
            "Unexpected plaintext length.".to_owned(),
        ));
    }
    Ok(plaintext)
}

/// Key and AAD scope needed to authenticate and decrypt chunks of an encrypted v2 blob.
pub struct BlobDecryptContext<'a> {
    /// AES-256-GCM key bytes.
    pub key: &'a [u8; 32],
    /// Encrypted blob store namespace bound in chunk AAD.
    pub namespace: &'a str,
    /// Storage key bound in chunk AAD.
    pub storage_key: &'a str,
}

impl std::fmt::Debug for BlobDecryptContext<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BlobDecryptContext")
            .field("key", &"[REDACTED]")
            .field("namespace", &self.namespace)
            .field("storage_key", &self.storage_key)
            .finish()
    }
}

/// Decrypts an arbitrary plaintext byte range `[offset, offset + len)` from an
/// encrypted v2 `BlobByteSource`, authenticating every overlapping 5 MiB chunk
/// (including chunk `0` when `plaintext_byte_length == 0` and `len == 0`).
///
/// # Errors
/// Returns [`BlobError::InvalidInput`] on out-of-range reads or
/// [`BlobError::Integrity`] on authentication/format failures.
pub fn decrypt_blob_range<S: BlobByteSource + ?Sized, C: BulkCryptoPort + ?Sized>(
    source: &S,
    parsed: &ParsedEncryptedBlobEnvelope,
    crypto: &C,
    ctx: &BlobDecryptContext<'_>,
    offset: u64,
    len: usize,
) -> Result<Vec<u8>, BlobError> {
    let end = offset
        .checked_add(u64::try_from(len).unwrap_or(u64::MAX))
        .ok_or_else(|| BlobError::InvalidInput("Blob read range overflow.".to_owned()))?;
    if end > parsed.envelope.plaintext_byte_length {
        return Err(BlobError::InvalidInput(
            "Blob read range exceeds plaintext byte length.".to_owned(),
        ));
    }
    if len == 0 {
        if parsed.envelope.plaintext_byte_length == 0 {
            let _ = decrypt_one_chunk(
                source,
                parsed,
                crypto,
                ctx.key,
                ctx.namespace,
                ctx.storage_key,
                0,
            )?;
        }
        return Ok(Vec::new());
    }
    let chunk_size_u64 = u64::try_from(ENCRYPTED_BLOB_CHUNK_SIZE).unwrap_or(1);
    let first_chunk = u32::try_from(offset / chunk_size_u64).unwrap_or(0);
    let last_chunk = u32::try_from((end - 1) / chunk_size_u64).unwrap_or(0);
    let mut output = vec![0_u8; len];
    for chunk_index in first_chunk..=last_chunk {
        let plain = decrypt_one_chunk(
            source,
            parsed,
            crypto,
            ctx.key,
            ctx.namespace,
            ctx.storage_key,
            chunk_index,
        )?;
        let chunk_offset = u64::from(chunk_index) * chunk_size_u64;
        let chunk_end = chunk_offset + u64::try_from(plain.len()).unwrap_or(0);
        let inter_start = offset.max(chunk_offset);
        let inter_end = end.min(chunk_end);
        if inter_start < inter_end {
            let src_start = usize::try_from(inter_start - chunk_offset).unwrap_or(0);
            let src_end = usize::try_from(inter_end - chunk_offset).unwrap_or(0);
            let dst_start = usize::try_from(inter_start - offset).unwrap_or(0);
            let dst_end = usize::try_from(inter_end - offset).unwrap_or(0);
            if let (Some(src), Some(dst)) = (
                plain.get(src_start..src_end),
                output.get_mut(dst_start..dst_end),
            ) {
                dst.copy_from_slice(src);
            }
        }
    }
    Ok(output)
}
