//! The AES-256-GCM sealing and opening of one chunk of an Encrypted Blob Store
//! v2 blob. The byte sources in `sources.rs` go through the chunks.

use tearleads_client::ports::BulkCryptoPort;

use super::envelope::{
    AES_GCM_IV_BYTES, AES_GCM_TAG_BYTES, ENCRYPTED_BLOB_CHUNK_SIZE, ParsedEncryptedBlobEnvelope,
    get_chunk_plaintext_byte_length,
};
use super::{BlobByteSource, BlobError};

/// Derives per-chunk 12-byte AES-GCM IV via bitwise XOR of the trailing
/// big-endian `u32` word with `chunk_index`.
fn derive_chunk_iv(base_iv: &[u8; AES_GCM_IV_BYTES], chunk_index: u32) -> [u8; AES_GCM_IV_BYTES] {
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
fn chunk_additional_data(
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

pub(super) fn decrypt_one_chunk<S: BlobByteSource + ?Sized, C: BulkCryptoPort + ?Sized>(
    source: &S,
    parsed: &ParsedEncryptedBlobEnvelope,
    crypto: &C,
    ctx: &BlobDecryptContext<'_>,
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
    let aad = chunk_additional_data(
        ctx.namespace,
        ctx.storage_key,
        chunk_index,
        &parsed.header_bytes,
    )?;
    let plaintext = crypto
        .aes_256_gcm_open(ctx.key, &iv, &aad, &ciphertext)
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
pub(super) struct BlobDecryptContext<'a> {
    /// AES-256-GCM key bytes.
    pub(super) key: &'a [u8; 32],
    /// Encrypted blob store namespace bound in chunk AAD.
    pub(super) namespace: &'a str,
    /// Storage key bound in chunk AAD.
    pub(super) storage_key: &'a str,
}

tearleads_core::debug_fields! { BlobDecryptContext<'_> {
    key: "[REDACTED]", namespace, storage_key
} }
