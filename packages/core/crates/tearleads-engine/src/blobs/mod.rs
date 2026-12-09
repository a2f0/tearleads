//! Encrypted Blob Store v2 runtime, pure-Rust PBKDF2-HMAC-SHA256 key
//! derivation, standalone `PureRustBulkCrypto` (`BulkCryptoPort`), and chunked
//! byte-source/store traits (in-memory buffer API; incremental streaming host
//! I/O follows in Stage 4B).

/// Encrypted v2 wire envelope framing and header codec.
pub mod envelope;
/// Chunked AES-256-GCM encryption and random-access range decryption.
pub mod stream;

use std::collections::BTreeMap;

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Key, Nonce};
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};
use tearleads_client::ports::{BulkCryptoBackend, BulkCryptoPort, PortError, RngPort};
use thiserror::Error;
use zeroize::Zeroizing;

use self::envelope::{
    AES_GCM_IV_BYTES, DEFAULT_BLOB_KDF_ITERATIONS, KeyDerivationEnvelope, decrypt_blob_range,
    encrypt_blob_bytes, read_encrypted_blob_envelope,
};

type HmacSha256 = Hmac<Sha256>;

/// Errors produced by encrypted blob storage and streaming codecs.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum BlobError {
    /// Stored ciphertext, header, or authentication tag is damaged or forged.
    #[error("{0}")]
    Integrity(String),
    /// Caller supplied invalid configuration, key type, or read range.
    #[error("{0}")]
    InvalidInput(String),
    /// Cryptographic primitive or CSPRNG failure.
    #[error("{0}")]
    Crypto(String),
    /// Underlying blob backend storage I/O error.
    #[error("{0}")]
    Io(String),
}

/// Target-neutral random-access byte source for streaming encrypted blobs and
/// `.tbu` archives without buffering multi-gigabyte attachments in RAM.
pub trait BlobByteSource {
    /// Total readable byte length of this source.
    fn byte_length(&self) -> u64;

    /// Reads exactly `len` bytes starting at `offset`.
    ///
    /// # Errors
    /// Returns [`BlobError::InvalidInput`] or [`BlobError::Io`] if out of bounds.
    fn read_range(&self, offset: u64, len: usize) -> Result<Vec<u8>, BlobError>;
}

/// In-memory [`BlobByteSource`] backed by a byte slice.
#[derive(Debug, Clone, Copy)]
pub struct SliceBlobSource<'a>(pub &'a [u8]);

impl BlobByteSource for SliceBlobSource<'_> {
    fn byte_length(&self) -> u64 {
        u64::try_from(self.0.len()).unwrap_or(u64::MAX)
    }

    fn read_range(&self, offset: u64, len: usize) -> Result<Vec<u8>, BlobError> {
        let start = usize::try_from(offset)
            .map_err(|_| BlobError::InvalidInput("Blob offset exceeds usize.".to_owned()))?;
        let end = start
            .checked_add(len)
            .ok_or_else(|| BlobError::InvalidInput("Blob read range overflow.".to_owned()))?;
        let slice = self.0.get(start..end).ok_or_else(|| {
            BlobError::InvalidInput("Blob read range exceeds source length.".to_owned())
        })?;
        Ok(slice.to_vec())
    }
}

/// Target-neutral key-value attachment blob store trait (`MemoryBlobStore`,
/// OPFS worker store, or POSIX file store).
pub trait BlobStorePort {
    /// Reads full bytes for `storage_key`, or `Ok(None)` when absent.
    ///
    /// # Errors
    /// Returns [`BlobError`] on I/O or integrity failure.
    fn read_blob(&mut self, storage_key: &str) -> Result<Option<Vec<u8>>, BlobError>;

    /// Writes `bytes` under `storage_key`, replacing any prior value.
    ///
    /// # Errors
    /// Returns [`BlobError`] on I/O or encryption failure.
    fn write_blob(&mut self, storage_key: &str, bytes: &[u8]) -> Result<(), BlobError>;

    /// Deletes `storage_key` if present.
    ///
    /// # Errors
    /// Returns [`BlobError`] on I/O failure.
    fn delete_blob(&mut self, storage_key: &str) -> Result<(), BlobError>;
}

/// Simple in-memory [`BlobStorePort`] for tests, deterministic simulators, and
/// wrapping inside [`EncryptedBlobStore`].
#[derive(Debug, Default, Clone)]
pub struct MemoryBlobStore {
    entries: BTreeMap<String, Vec<u8>>,
}

impl MemoryBlobStore {
    /// Creates an empty in-memory blob store.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns an immutable reference to raw stored bytes (encrypted if wrapped).
    #[must_use]
    pub fn raw_bytes(&self, storage_key: &str) -> Option<&[u8]> {
        self.entries.get(storage_key).map(Vec::as_slice)
    }

    /// Inserts raw bytes directly (for testing tamper/interop vectors).
    pub fn insert_raw(&mut self, storage_key: impl Into<String>, bytes: Vec<u8>) {
        self.entries.insert(storage_key.into(), bytes);
    }

    /// Number of stored keys.
    #[must_use]
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// Returns `true` when no blobs are stored.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

impl BlobStorePort for MemoryBlobStore {
    fn read_blob(&mut self, storage_key: &str) -> Result<Option<Vec<u8>>, BlobError> {
        Ok(self.entries.get(storage_key).cloned())
    }

    fn write_blob(&mut self, storage_key: &str, bytes: &[u8]) -> Result<(), BlobError> {
        self.entries.insert(storage_key.to_owned(), bytes.to_vec());
        Ok(())
    }

    fn delete_blob(&mut self, storage_key: &str) -> Result<(), BlobError> {
        self.entries.remove(storage_key);
        Ok(())
    }
}

/// Pure-Rust RFC 2898 PBKDF2-HMAC-SHA256 deriving a 32-byte key wrapped in
/// [`Zeroizing`] (one 32-byte SHA-256 block `INT_32_BE(1)`).
///
/// # Errors
/// Returns [`BlobError::InvalidInput`] if `iterations == 0`.
pub fn derive_pbkdf2_sha256_key(
    password: &[u8],
    salt: &[u8],
    iterations: u32,
) -> Result<Zeroizing<[u8; 32]>, BlobError> {
    if iterations == 0 {
        return Err(BlobError::InvalidInput(
            "PBKDF2 iteration count must be >= 1.".to_owned(),
        ));
    }
    let base_mac = HmacSha256::new_from_slice(password)
        .map_err(|_| BlobError::Crypto("HMAC-SHA256 key setup failed.".to_owned()))?;
    let mut prf = base_mac.clone();
    prf.update(salt);
    prf.update(&1_u32.to_be_bytes());
    let mut u: Zeroizing<[u8; 32]> = Zeroizing::new(prf.finalize().into_bytes().into());
    let mut out: Zeroizing<[u8; 32]> = Zeroizing::new(*u);
    for _ in 1..iterations {
        let mut round = base_mac.clone();
        round.update(&*u);
        *u = round.finalize().into_bytes().into();
        for (dst, src) in out.iter_mut().zip(u.iter()) {
            *dst ^= *src;
        }
    }
    Ok(out)
}

/// Pure-Rust AES-256-GCM + SHA-256 [`BulkCryptoPort`] usable identically on
/// native hosts and `wasm32` targets.
#[derive(Debug, Default, Clone, Copy)]
pub struct PureRustBulkCrypto;

impl BulkCryptoPort for PureRustBulkCrypto {
    fn backend(&self) -> BulkCryptoBackend {
        BulkCryptoBackend::NativeRust
    }

    fn aes_256_gcm_seal(
        &self,
        key: &[u8],
        iv: &[u8],
        aad: &[u8],
        plaintext: &[u8],
    ) -> Result<Vec<u8>, PortError> {
        let Ok(key_arr) = <[u8; 32]>::try_from(key) else {
            return Err(PortError::InvalidInput(
                "AES-256-GCM key must be 32 bytes".to_owned(),
            ));
        };
        let Ok(iv_arr) = <[u8; 12]>::try_from(iv) else {
            return Err(PortError::InvalidInput(
                "AES-256-GCM IV must be 12 bytes".to_owned(),
            ));
        };
        let cipher = Aes256Gcm::new(&Key::<Aes256Gcm>::from(key_arr));
        let nonce = Nonce::from(iv_arr);
        cipher
            .encrypt(
                &nonce,
                Payload {
                    msg: plaintext,
                    aad,
                },
            )
            .map_err(|_| PortError::CryptoFailed("AES-256-GCM seal failed".to_owned()))
    }

    fn aes_256_gcm_open(
        &self,
        key: &[u8],
        iv: &[u8],
        aad: &[u8],
        ciphertext: &[u8],
    ) -> Result<Vec<u8>, PortError> {
        let Ok(key_arr) = <[u8; 32]>::try_from(key) else {
            return Err(PortError::InvalidInput(
                "AES-256-GCM key must be 32 bytes".to_owned(),
            ));
        };
        let Ok(iv_arr) = <[u8; 12]>::try_from(iv) else {
            return Err(PortError::InvalidInput(
                "AES-256-GCM IV must be 12 bytes".to_owned(),
            ));
        };
        let cipher = Aes256Gcm::new(&Key::<Aes256Gcm>::from(key_arr));
        let nonce = Nonce::from(iv_arr);
        cipher
            .decrypt(
                &nonce,
                Payload {
                    msg: ciphertext,
                    aad,
                },
            )
            .map_err(|_| PortError::CryptoFailed("AES-256-GCM authentication failed".to_owned()))
    }

    fn sha256(&self, data: &[u8]) -> [u8; 32] {
        Sha256::digest(data).into()
    }
}

/// Key configuration for [`EncryptedBlobStore`].
#[derive(Clone)]
pub enum EncryptedBlobKey {
    /// Direct 32-byte AES-256-GCM key (`keyDerivation = null`).
    RawKey(Zeroizing<[u8; 32]>),
    /// Passphrase stretched via PBKDF2-HMAC-SHA256 (`keyDerivation = pbkdf2-sha256`).
    Passphrase {
        /// Secret passphrase UTF-8 bytes wiped on drop.
        passphrase: Zeroizing<String>,
        /// PBKDF2 iterations (`DEFAULT_BLOB_KDF_ITERATIONS` = `310_000`).
        iterations: u32,
    },
}

impl std::fmt::Debug for EncryptedBlobKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::RawKey(_) => f.write_str("EncryptedBlobKey::RawKey([REDACTED])"),
            Self::Passphrase { iterations, .. } => f
                .debug_struct("EncryptedBlobKey::Passphrase")
                .field("iterations", iterations)
                .finish_non_exhaustive(),
        }
    }
}

/// Wrapping [`BlobStorePort`] encrypting every stored object using Tearleads'
/// v2 chunked AES-256-GCM envelope bound to `(namespace, storage_key)`.
#[derive(Debug)]
pub struct EncryptedBlobStore<Inner, Crypto, Rng> {
    inner: Inner,
    crypto: Crypto,
    rng: Rng,
    namespace: String,
    key: EncryptedBlobKey,
}

impl<Inner, Crypto, Rng> EncryptedBlobStore<Inner, Crypto, Rng> {
    /// Wraps `inner` with v2 encrypted blob framing.
    ///
    /// # Errors
    /// Returns [`BlobError::InvalidInput`] if `namespace` is empty or
    /// passphrase/iterations are invalid.
    pub fn new(
        inner: Inner,
        crypto: Crypto,
        rng: Rng,
        namespace: impl Into<String>,
        key: EncryptedBlobKey,
    ) -> Result<Self, BlobError> {
        let namespace = namespace.into();
        if namespace.is_empty() {
            return Err(BlobError::InvalidInput(
                "Encrypted blob store namespace must be non-empty.".to_owned(),
            ));
        }
        if let EncryptedBlobKey::Passphrase {
            passphrase,
            iterations,
        } = &key
        {
            if passphrase.is_empty() {
                return Err(BlobError::InvalidInput(
                    "Encrypted blob store key must be non-empty.".to_owned(),
                ));
            }
            if *iterations == 0 {
                return Err(BlobError::InvalidInput(
                    "Encrypted blob store KDF iterations must be a positive integer.".to_owned(),
                ));
            }
        }
        Ok(Self {
            inner,
            crypto,
            rng,
            namespace,
            key,
        })
    }

    /// Convenience helper creating a passphrase key with default `310,000` iterations.
    #[must_use]
    pub fn passphrase_key(passphrase: impl Into<String>) -> EncryptedBlobKey {
        EncryptedBlobKey::Passphrase {
            passphrase: Zeroizing::new(passphrase.into()),
            iterations: DEFAULT_BLOB_KDF_ITERATIONS,
        }
    }

    /// Borrows the underlying raw store (for inspection in tests).
    #[must_use]
    pub fn inner(&self) -> &Inner {
        &self.inner
    }

    /// Mutably borrows the underlying raw store.
    #[must_use]
    pub fn inner_mut(&mut self) -> &mut Inner {
        &mut self.inner
    }

    fn resolve_read_key(
        &self,
        kdf: Option<&KeyDerivationEnvelope>,
    ) -> Result<Zeroizing<[u8; 32]>, BlobError> {
        match (&self.key, kdf) {
            (EncryptedBlobKey::RawKey(raw), None) => Ok(raw.clone()),
            (EncryptedBlobKey::RawKey(_), Some(_)) => Err(BlobError::InvalidInput(
                "Encrypted blob store payload requires a passphrase key.".to_owned(),
            )),
            (EncryptedBlobKey::Passphrase { .. }, None) => Err(BlobError::InvalidInput(
                "Encrypted blob store payload was not written with passphrase key derivation."
                    .to_owned(),
            )),
            (EncryptedBlobKey::Passphrase { passphrase, .. }, Some(env)) => {
                let salt = env.salt_bytes()?;
                derive_pbkdf2_sha256_key(passphrase.as_bytes(), &salt, env.iterations)
            }
        }
    }

    fn resolve_write_key(
        &self,
    ) -> Result<(Zeroizing<[u8; 32]>, Option<KeyDerivationEnvelope>), BlobError> {
        match &self.key {
            EncryptedBlobKey::RawKey(raw) => Ok((raw.clone(), None)),
            EncryptedBlobKey::Passphrase {
                passphrase,
                iterations,
            } => {
                let env = KeyDerivationEnvelope::for_namespace(&self.namespace, *iterations)?;
                let salt = env.salt_bytes()?;
                let derived = derive_pbkdf2_sha256_key(passphrase.as_bytes(), &salt, *iterations)?;
                Ok((derived, Some(env)))
            }
        }
    }
}

impl<Inner, Crypto, Rng> BlobStorePort for EncryptedBlobStore<Inner, Crypto, Rng>
where
    Inner: BlobStorePort,
    Crypto: BulkCryptoPort,
    Rng: RngPort,
{
    fn read_blob(&mut self, storage_key: &str) -> Result<Option<Vec<u8>>, BlobError> {
        let Some(raw) = self.inner.read_blob(storage_key)? else {
            return Ok(None);
        };
        let source = SliceBlobSource(&raw);
        let parsed = read_encrypted_blob_envelope(&source)?;
        let key = self.resolve_read_key(parsed.envelope.key_derivation.as_ref())?;
        let plain_len = usize::try_from(parsed.envelope.plaintext_byte_length).map_err(|_| {
            BlobError::Integrity("Encrypted blob plaintext length exceeds memory.".to_owned())
        })?;
        let plain = decrypt_blob_range(
            &source,
            &parsed,
            &self.crypto,
            &key,
            &self.namespace,
            storage_key,
            0,
            plain_len,
        )?;
        Ok(Some(plain))
    }

    fn write_blob(&mut self, storage_key: &str, bytes: &[u8]) -> Result<(), BlobError> {
        let (key, kdf) = self.resolve_write_key()?;
        let mut base_iv = [0_u8; AES_GCM_IV_BYTES];
        self.rng
            .fill_bytes(&mut base_iv)
            .map_err(|e| BlobError::Crypto(e.to_string()))?;
        let encrypted = encrypt_blob_bytes(
            &self.crypto,
            &key,
            &base_iv,
            &self.namespace,
            storage_key,
            kdf,
            bytes,
        )?;
        self.inner.write_blob(storage_key, &encrypted)
    }

    fn delete_blob(&mut self, storage_key: &str) -> Result<(), BlobError> {
        self.inner.delete_blob(storage_key)
    }
}
