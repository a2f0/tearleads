//! Concrete [`BlobByteSource`] adapters and streaming chunked AES-256-GCM
//! encrypting/decrypting byte sources matching
//! `packages/client-sdk/src/data/blobs/encryptedBlobByteSource.ts`.

use std::fmt;
use std::sync::{Arc, Mutex};

use tearleads_client::ports::BulkCryptoPort;
use tearleads_core::keying::base64::encode_canonical_base64;
use zeroize::Zeroizing;

use super::envelope::{
    AES_GCM_IV_BYTES, AES_GCM_TAG_BYTES, ENCRYPTED_BLOB_CHUNK_SIZE, ENCRYPTED_BLOB_STORE_FORMAT,
    ENCRYPTED_BLOB_STORE_VERSION, EncryptedBlobEnvelope, KeyDerivationEnvelope,
    ParsedEncryptedBlobEnvelope, get_chunk_count, get_chunk_plaintext_byte_length,
    serialize_encrypted_blob_envelope,
};
use super::stream::{BlobChunkSealKey, BlobDecryptContext, decrypt_one_chunk, encrypt_one_chunk};
use super::{BlobByteSource, BlobError};

const CIPHER_AES_256_GCM: &str = "aes-256-gcm";

impl<T: BlobByteSource + ?Sized> BlobByteSource for &T {
    fn byte_length(&self) -> u64 {
        (**self).byte_length()
    }

    fn read_range(&self, offset: u64, len: usize) -> Result<Vec<u8>, BlobError> {
        (**self).read_range(offset, len)
    }
}

impl<T: BlobByteSource + ?Sized> BlobByteSource for Box<T> {
    fn byte_length(&self) -> u64 {
        (**self).byte_length()
    }

    fn read_range(&self, offset: u64, len: usize) -> Result<Vec<u8>, BlobError> {
        (**self).read_range(offset, len)
    }
}

fn slice_read_range(bytes: &[u8], offset: u64, len: usize) -> Result<Vec<u8>, BlobError> {
    let start = usize::try_from(offset)
        .map_err(|_| BlobError::InvalidInput("Blob offset exceeds usize.".to_owned()))?;
    let end = start
        .checked_add(len)
        .ok_or_else(|| BlobError::InvalidInput("Blob read range overflow.".to_owned()))?;
    let slice = bytes.get(start..end).ok_or_else(|| {
        BlobError::InvalidInput("Blob read range exceeds source length.".to_owned())
    })?;
    Ok(slice.to_vec())
}

/// In-memory [`BlobByteSource`] backed by a borrowed byte slice.
#[derive(Debug, Clone, Copy)]
pub struct SliceBlobSource<'a>(pub &'a [u8]);

impl BlobByteSource for SliceBlobSource<'_> {
    fn byte_length(&self) -> u64 {
        u64::try_from(self.0.len()).unwrap_or(u64::MAX)
    }

    fn read_range(&self, offset: u64, len: usize) -> Result<Vec<u8>, BlobError> {
        slice_read_range(self.0, offset, len)
    }
}

/// In-memory [`BlobByteSource`] backed by an owned byte vector.
#[derive(Debug, Clone)]
pub struct OwnedBlobSource(pub Vec<u8>);

impl BlobByteSource for OwnedBlobSource {
    fn byte_length(&self) -> u64 {
        u64::try_from(self.0.len()).unwrap_or(u64::MAX)
    }

    fn read_range(&self, offset: u64, len: usize) -> Result<Vec<u8>, BlobError> {
        slice_read_range(&self.0, offset, len)
    }
}

/// Zero-copy shared in-memory [`BlobByteSource`] backed by an `Arc<[u8]>`.
#[derive(Debug, Clone)]
pub struct SharedBlobSource(pub Arc<[u8]>);

impl BlobByteSource for SharedBlobSource {
    fn byte_length(&self) -> u64 {
        u64::try_from(self.0.len()).unwrap_or(u64::MAX)
    }

    fn read_range(&self, offset: u64, len: usize) -> Result<Vec<u8>, BlobError> {
        slice_read_range(&self.0, offset, len)
    }
}

/// Reads an entire [`BlobByteSource`] into a `Vec<u8>` in bounded 5 MiB chunks,
/// invoking a zero-length read on empty sources so encrypted zero-byte blobs
/// still authenticate chunk `0`.
///
/// # Errors
/// Returns [`BlobError`] if `source` exceeds addressable memory or any chunk
/// read/authentication fails.
pub fn read_all_blob_source<S: BlobByteSource + ?Sized>(source: &S) -> Result<Vec<u8>, BlobError> {
    let total = usize::try_from(source.byte_length()).map_err(|_| {
        BlobError::InvalidInput("Blob source byte length exceeds addressable memory.".to_owned())
    })?;
    let mut out = Vec::with_capacity(total);
    for_each_blob_chunk(source, |chunk| {
        out.extend_from_slice(chunk);
        Ok(())
    })?;
    Ok(out)
}

/// Hands the bytes of `source` to `take` in order, at most 5 MiB at a time. An
/// empty source is read once as well, so that an encrypted one is still
/// authenticated.
///
/// # Errors
/// Returns the [`BlobError`] of `source` or of `take`, and
/// [`BlobError::Io`] if `source` returns fewer bytes than it holds.
pub fn for_each_blob_chunk<S: BlobByteSource + ?Sized>(
    source: &S,
    mut take: impl FnMut(&[u8]) -> Result<(), BlobError>,
) -> Result<(), BlobError> {
    let total = source.byte_length();
    if total == 0 {
        let _ = source.read_range(0, 0)?;
        return Ok(());
    }
    let chunk_cap = u64::try_from(ENCRYPTED_BLOB_CHUNK_SIZE).unwrap_or(1);
    let mut offset = 0_u64;
    while offset < total {
        let chunk_len = usize::try_from((total - offset).min(chunk_cap)).unwrap_or(0);
        let chunk = source.read_range(offset, chunk_len)?;
        if chunk.len() != chunk_len {
            return Err(BlobError::Io(
                "Blob byte source returned fewer bytes than requested.".to_owned(),
            ));
        }
        take(&chunk)?;
        offset = offset.saturating_add(u64::try_from(chunk_len).unwrap_or(0));
    }
    Ok(())
}

fn copy_intersection(
    chunk: &[u8],
    chunk_offset: u64,
    output: &mut [u8],
    read_offset: u64,
    read_end: u64,
) {
    let chunk_end = chunk_offset.saturating_add(u64::try_from(chunk.len()).unwrap_or(0));
    let inter_start = read_offset.max(chunk_offset);
    let inter_end = read_end.min(chunk_end);
    if inter_start >= inter_end {
        return;
    }
    let src_start = usize::try_from(inter_start - chunk_offset).unwrap_or(0);
    let src_end = usize::try_from(inter_end - chunk_offset).unwrap_or(0);
    let dst_start = usize::try_from(inter_start - read_offset).unwrap_or(0);
    let dst_end = usize::try_from(inter_end - read_offset).unwrap_or(0);
    if let (Some(src), Some(dst)) = (
        chunk.get(src_start..src_end),
        output.get_mut(dst_start..dst_end),
    ) {
        dst.copy_from_slice(src);
    }
}

struct SealedChunkCache {
    highest_sealed: Option<u32>,
    cached: Option<(u32, Arc<Vec<u8>>)>,
}

/// Streaming v2 AES-256-GCM encrypting [`BlobByteSource`] that reads and seals
/// at most one 5 MiB plaintext chunk at a time.
///
/// Sequential-only contract: caches the most recently sealed chunk so
/// sequential writers crossing chunk boundaries do not re-encrypt it, and
/// fails closed if a caller seeks backward to an already-evicted chunk (which
/// would otherwise risk AES-256-GCM nonce reuse if the underlying source
/// changed).
pub struct EncryptedBlobByteSource<'a, S: BlobByteSource + ?Sized, C: BulkCryptoPort + ?Sized> {
    plaintext_source: &'a S,
    crypto: &'a C,
    key: Zeroizing<[u8; 32]>,
    base_iv: [u8; AES_GCM_IV_BYTES],
    namespace: String,
    storage_key: String,
    envelope: EncryptedBlobEnvelope,
    header_bytes: Vec<u8>,
    prefix_bytes: Vec<u8>,
    encrypted_byte_length: u64,
    sealed_state: Mutex<SealedChunkCache>,
}

impl<S: BlobByteSource + ?Sized, C: BulkCryptoPort + ?Sized> fmt::Debug
    for EncryptedBlobByteSource<'_, S, C>
{
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("EncryptedBlobByteSource")
            .field("namespace", &self.namespace)
            .field("storage_key", &self.storage_key)
            .field(
                "plaintext_byte_length",
                &self.envelope.plaintext_byte_length,
            )
            .field("encrypted_byte_length", &self.encrypted_byte_length)
            .field("key", &"[REDACTED]")
            .finish_non_exhaustive()
    }
}

/// Constructs an [`EncryptedBlobByteSource`] streaming v2 AES-256-GCM
/// ciphertext directly from `plaintext_source` without buffering the whole blob.
///
/// # Errors
/// Returns [`BlobError::InvalidInput`] on empty `namespace`, oversized header,
/// or chunk/length overflow.
pub fn encrypt_blob_from_source<'a, S: BlobByteSource + ?Sized, C: BulkCryptoPort + ?Sized>(
    crypto: &'a C,
    key: &[u8; 32],
    base_iv: &[u8; AES_GCM_IV_BYTES],
    namespace: &str,
    storage_key: &str,
    key_derivation: Option<KeyDerivationEnvelope>,
    plaintext_source: &'a S,
) -> Result<EncryptedBlobByteSource<'a, S, C>, BlobError> {
    if namespace.is_empty() {
        return Err(BlobError::InvalidInput(
            "Encrypted blob store namespace must be non-empty.".to_owned(),
        ));
    }
    let plaintext_len = plaintext_source.byte_length();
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
    let prefix_len = u64::try_from(prefix_bytes.len()).unwrap_or(u64::MAX);
    let tag_bytes = u64::from(chunk_count)
        .checked_mul(u64::try_from(AES_GCM_TAG_BYTES).unwrap_or(16))
        .ok_or_else(|| {
            BlobError::InvalidInput("Encrypted blob byte length overflow.".to_owned())
        })?;
    let encrypted_byte_length = prefix_len
        .checked_add(plaintext_len)
        .and_then(|n| n.checked_add(tag_bytes))
        .ok_or_else(|| {
            BlobError::InvalidInput("Encrypted blob byte length overflow.".to_owned())
        })?;

    Ok(EncryptedBlobByteSource {
        plaintext_source,
        crypto,
        key: Zeroizing::new(*key),
        base_iv: *base_iv,
        namespace: namespace.to_owned(),
        storage_key: storage_key.to_owned(),
        envelope,
        header_bytes,
        prefix_bytes,
        encrypted_byte_length,
        sealed_state: Mutex::new(SealedChunkCache {
            highest_sealed: None,
            cached: None,
        }),
    })
}

impl<S: BlobByteSource + ?Sized, C: BulkCryptoPort + ?Sized> EncryptedBlobByteSource<'_, S, C> {
    fn read_encrypted_chunk(&self, chunk_index: u32) -> Result<Arc<Vec<u8>>, BlobError> {
        {
            let guard = self.sealed_state.lock().map_err(|_| {
                BlobError::Io("Encrypted blob chunk cache lock poisoned.".to_owned())
            })?;
            if let Some((cached_idx, ref cached_bytes)) = guard.cached
                && cached_idx == chunk_index
            {
                return Ok(Arc::clone(cached_bytes));
            }
            if guard.highest_sealed.is_some_and(|max| chunk_index <= max) {
                return Err(BlobError::InvalidInput(
                    "EncryptedBlobByteSource cannot re-seal an already-evicted chunk.".to_owned(),
                ));
            }
        }

        let plain_len =
            get_chunk_plaintext_byte_length(self.envelope.plaintext_byte_length, chunk_index)?;
        let chunk_size_u64 = u64::try_from(ENCRYPTED_BLOB_CHUNK_SIZE).unwrap_or(1);
        let plain_offset = u64::from(chunk_index)
            .checked_mul(chunk_size_u64)
            .ok_or_else(|| {
                BlobError::InvalidInput("Plaintext chunk offset overflow.".to_owned())
            })?;
        let plaintext = Zeroizing::new(self.plaintext_source.read_range(plain_offset, plain_len)?);
        if plaintext.len() != plain_len {
            return Err(BlobError::Io(
                "Plaintext blob source returned fewer bytes than requested.".to_owned(),
            ));
        }
        let seal_key = BlobChunkSealKey {
            key: &self.key,
            base_iv: &self.base_iv,
            namespace: &self.namespace,
            storage_key: &self.storage_key,
        };
        let sealed = Arc::new(encrypt_one_chunk(
            self.crypto,
            &seal_key,
            &self.header_bytes,
            chunk_index,
            &plaintext,
        )?);
        let mut guard = self
            .sealed_state
            .lock()
            .map_err(|_| BlobError::Io("Encrypted blob chunk cache lock poisoned.".to_owned()))?;
        guard.highest_sealed = Some(
            guard
                .highest_sealed
                .map_or(chunk_index, |prev| prev.max(chunk_index)),
        );
        guard.cached = Some((chunk_index, Arc::clone(&sealed)));
        Ok(sealed)
    }
}

impl<S: BlobByteSource + ?Sized, C: BulkCryptoPort + ?Sized> BlobByteSource
    for EncryptedBlobByteSource<'_, S, C>
{
    fn byte_length(&self) -> u64 {
        self.encrypted_byte_length
    }

    fn read_range(&self, offset: u64, len: usize) -> Result<Vec<u8>, BlobError> {
        let len_u64 = u64::try_from(len)
            .map_err(|_| BlobError::InvalidInput("Blob read length exceeds u64.".to_owned()))?;
        let end = offset
            .checked_add(len_u64)
            .ok_or_else(|| BlobError::InvalidInput("Blob read range overflow.".to_owned()))?;
        if end > self.encrypted_byte_length {
            return Err(BlobError::InvalidInput(
                "Blob read range exceeds encrypted source length.".to_owned(),
            ));
        }
        if len == 0 {
            return Ok(Vec::new());
        }

        let mut output = vec![0_u8; len];
        copy_intersection(&self.prefix_bytes, 0, &mut output, offset, end);

        let prefix_len = u64::try_from(self.prefix_bytes.len()).unwrap_or(0);
        let encrypted_start = offset.max(prefix_len);
        if encrypted_start >= end {
            return Ok(output);
        }

        let stride = u64::try_from(ENCRYPTED_BLOB_CHUNK_SIZE + AES_GCM_TAG_BYTES).unwrap_or(1);
        let rel_start = encrypted_start - prefix_len;
        let rel_end = end - prefix_len;
        let first_chunk = u32::try_from(rel_start / stride).unwrap_or(0);
        let last_chunk = u32::try_from(rel_end.saturating_sub(1) / stride)
            .unwrap_or(0)
            .min(self.envelope.chunk_count.saturating_sub(1));

        for chunk_index in first_chunk..=last_chunk {
            let ciphertext = self.read_encrypted_chunk(chunk_index)?;
            let chunk_offset =
                prefix_len.saturating_add(u64::from(chunk_index).saturating_mul(stride));
            copy_intersection(&ciphertext, chunk_offset, &mut output, offset, end);
        }
        Ok(output)
    }
}

/// Streaming v2 AES-256-GCM decrypting [`BlobByteSource`] that lazily
/// authenticates and decrypts only the 5 MiB chunk(s) overlapping each read,
/// immediately zeroizing temporary plaintext buffers after each read and
/// zeroizing its 32-byte key on drop.
pub struct DecryptedBlobByteSource<C: BulkCryptoPort> {
    encrypted_source: Box<dyn BlobByteSource>,
    parsed: ParsedEncryptedBlobEnvelope,
    crypto: C,
    key: Zeroizing<[u8; 32]>,
    namespace: String,
    storage_key: String,
}

impl<C: BulkCryptoPort> fmt::Debug for DecryptedBlobByteSource<C> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DecryptedBlobByteSource")
            .field("namespace", &self.namespace)
            .field("storage_key", &self.storage_key)
            .field(
                "plaintext_byte_length",
                &self.parsed.envelope.plaintext_byte_length,
            )
            .field("key", &"[REDACTED]")
            .finish_non_exhaustive()
    }
}

impl<C: BulkCryptoPort> DecryptedBlobByteSource<C> {
    /// Creates a streaming decrypting byte source over a validated v2 envelope.
    #[must_use]
    pub fn new(
        encrypted_source: Box<dyn BlobByteSource>,
        parsed: ParsedEncryptedBlobEnvelope,
        crypto: C,
        key: Zeroizing<[u8; 32]>,
        namespace: String,
        storage_key: String,
    ) -> Self {
        Self {
            encrypted_source,
            parsed,
            crypto,
            key,
            namespace,
            storage_key,
        }
    }

    fn read_decrypted_chunk(&self, chunk_index: u32) -> Result<Zeroizing<Vec<u8>>, BlobError> {
        let ctx = BlobDecryptContext {
            key: &self.key,
            namespace: &self.namespace,
            storage_key: &self.storage_key,
        };
        decrypt_one_chunk(
            &*self.encrypted_source,
            &self.parsed,
            &self.crypto,
            &ctx,
            chunk_index,
        )
        .map(Zeroizing::new)
    }
}

impl<C: BulkCryptoPort> BlobByteSource for DecryptedBlobByteSource<C> {
    fn byte_length(&self) -> u64 {
        self.parsed.envelope.plaintext_byte_length
    }

    fn read_range(&self, offset: u64, len: usize) -> Result<Vec<u8>, BlobError> {
        let len_u64 = u64::try_from(len)
            .map_err(|_| BlobError::InvalidInput("Blob read length exceeds u64.".to_owned()))?;
        let end = offset
            .checked_add(len_u64)
            .ok_or_else(|| BlobError::InvalidInput("Blob read range overflow.".to_owned()))?;
        if end > self.parsed.envelope.plaintext_byte_length {
            return Err(BlobError::InvalidInput(
                "Blob read range exceeds plaintext byte length.".to_owned(),
            ));
        }
        if len == 0 {
            if self.parsed.envelope.plaintext_byte_length == 0 {
                let _ = self.read_decrypted_chunk(0)?;
            }
            return Ok(Vec::new());
        }

        let chunk_size_u64 = u64::try_from(ENCRYPTED_BLOB_CHUNK_SIZE).unwrap_or(1);
        let first_chunk = u32::try_from(offset / chunk_size_u64).unwrap_or(0);
        let last_chunk = u32::try_from((end - 1) / chunk_size_u64).unwrap_or(0);
        let mut output = vec![0_u8; len];
        for chunk_index in first_chunk..=last_chunk {
            let plain = self.read_decrypted_chunk(chunk_index)?;
            let chunk_offset = u64::from(chunk_index).saturating_mul(chunk_size_u64);
            copy_intersection(&plain, chunk_offset, &mut output, offset, end);
        }
        Ok(output)
    }
}
