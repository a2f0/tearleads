//! Encrypted Blob Store v2 runtime, pure-Rust PBKDF2-HMAC-SHA256 key
//! derivation, standalone `PureRustBulkCrypto` (`BulkCryptoPort`), and
//! streaming chunked byte-source/store traits.

/// Pure-Rust PBKDF2-HMAC-SHA256 and `PureRustBulkCrypto`.
mod crypto;
/// Encrypted v2 wire envelope framing and header codec.
pub mod envelope;
/// Concrete byte sources and streaming AES-256-GCM encrypting/decrypting sources.
pub mod sources;
/// Chunked AES-256-GCM encryption and random-access range decryption.
pub mod stream;

use std::sync::Arc;

use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_core::canonical::StringMap;
use thiserror::Error;
use zeroize::Zeroizing;

pub use self::crypto::{PureRustBulkCrypto, derive_pbkdf2_sha256_key};
use self::envelope::{
    AES_GCM_IV_BYTES, DEFAULT_BLOB_KDF_ITERATIONS, KeyDerivationEnvelope,
    read_encrypted_blob_envelope,
};
pub use self::sources::{
    DecryptedBlobByteSource, EncryptedBlobByteSource, OwnedBlobSource, SharedBlobSource,
    SliceBlobSource, encrypt_blob_from_source, for_each_blob_chunk, read_all_blob_source,
};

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
    /// Underlying blob storage ran out of disk space or browser storage quota.
    #[error("storage full: {0}")]
    StorageFull(String),
    /// Underlying blob backend storage I/O error.
    #[error("{0}")]
    Io(String),
}

fn is_io_storage_full(err: &std::io::Error) -> bool {
    #[cfg(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "dragonfly"
    ))]
    const EDQUOT_BSD: i32 = 69;
    #[cfg(any(target_os = "linux", target_os = "android"))]
    const EDQUOT_LINUX: i32 = 122;
    #[cfg(windows)]
    const ERROR_HANDLE_DISK_FULL: i32 = 39;
    #[cfg(windows)]
    const ERROR_DISK_FULL: i32 = 112;

    if err.kind() == std::io::ErrorKind::StorageFull {
        return true;
    }
    #[cfg(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "dragonfly"
    ))]
    if err.raw_os_error() == Some(EDQUOT_BSD) {
        return true;
    }
    #[cfg(any(target_os = "linux", target_os = "android"))]
    if err.raw_os_error() == Some(EDQUOT_LINUX) {
        return true;
    }
    #[cfg(windows)]
    if matches!(
        err.raw_os_error(),
        Some(ERROR_HANDLE_DISK_FULL | ERROR_DISK_FULL)
    ) {
        return true;
    }
    false
}

impl BlobError {
    /// Returns `true` when this error reports exhausted local disk space or
    /// browser storage quota.
    #[must_use]
    pub const fn is_storage_full(&self) -> bool {
        matches!(self, Self::StorageFull(_))
    }

    /// Classifies a host [`std::io::Error`] into [`Self::StorageFull`] when
    /// the OS reported `ENOSPC`, `EDQUOT`, or Windows disk-full errors, and
    /// [`Self::Io`] otherwise.
    #[must_use]
    pub fn from_io(err: &std::io::Error) -> Self {
        if is_io_storage_full(err) {
            Self::StorageFull(err.to_string())
        } else {
            Self::Io(err.to_string())
        }
    }
}

impl From<std::io::Error> for BlobError {
    fn from(err: std::io::Error) -> Self {
        Self::from_io(&err)
    }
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

    /// Opens a random-access [`BlobByteSource`] for `storage_key`, or `Ok(None)` when absent.
    ///
    /// Defaults to reading full bytes via [`Self::read_blob`] into an [`OwnedBlobSource`];
    /// streaming backends override this to avoid materializing large blobs in RAM.
    ///
    /// # Errors
    /// Returns [`BlobError`] on I/O, envelope, or key-derivation failure.
    fn open_byte_source(
        &mut self,
        storage_key: &str,
    ) -> Result<Option<Box<dyn BlobByteSource>>, BlobError> {
        Ok(self
            .read_blob(storage_key)?
            .map(|bytes| Box::new(OwnedBlobSource(bytes)) as Box<dyn BlobByteSource>))
    }

    /// Streams `source` into `storage_key`, replacing any prior value.
    ///
    /// Defaults to reading `source` via [`read_all_blob_source`] and calling
    /// [`Self::write_blob`]; streaming backends override this to stream chunks
    /// with bounded memory.
    ///
    /// # Errors
    /// Returns [`BlobError`] on I/O, encryption, or source read failure.
    fn write_byte_source(
        &mut self,
        storage_key: &str,
        source: &dyn BlobByteSource,
    ) -> Result<(), BlobError> {
        let bytes = read_all_blob_source(source)?;
        self.write_blob(storage_key, &bytes)
    }
}

/// Simple in-memory [`BlobStorePort`] for tests, deterministic simulators, and
/// wrapping inside [`EncryptedBlobStore`].
#[derive(Debug, Default, Clone)]
pub struct MemoryBlobStore {
    entries: StringMap<Arc<[u8]>>,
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
        self.entries.get(storage_key).map(|bytes| &**bytes)
    }

    /// Inserts raw bytes directly (for testing tamper/interop vectors).
    pub fn insert_raw(&mut self, storage_key: impl Into<String>, bytes: Vec<u8>) {
        self.entries.insert(storage_key.into(), Arc::from(bytes));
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
        Ok(self.entries.get(storage_key).map(|bytes| bytes.to_vec()))
    }

    fn write_blob(&mut self, storage_key: &str, bytes: &[u8]) -> Result<(), BlobError> {
        self.entries
            .insert(storage_key.to_owned(), Arc::from(bytes));
        Ok(())
    }

    fn delete_blob(&mut self, storage_key: &str) -> Result<(), BlobError> {
        self.entries.remove(storage_key);
        Ok(())
    }

    fn open_byte_source(
        &mut self,
        storage_key: &str,
    ) -> Result<Option<Box<dyn BlobByteSource>>, BlobError> {
        Ok(self
            .entries
            .get(storage_key)
            .cloned()
            .map(|bytes| Box::new(SharedBlobSource(bytes)) as Box<dyn BlobByteSource>))
    }

    fn write_byte_source(
        &mut self,
        storage_key: &str,
        source: &dyn BlobByteSource,
    ) -> Result<(), BlobError> {
        let bytes = read_all_blob_source(source)?;
        self.entries
            .insert(storage_key.to_owned(), Arc::from(bytes));
        Ok(())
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
    Crypto: BulkCryptoPort + Clone + 'static,
    Rng: RngPort,
{
    fn read_blob(&mut self, storage_key: &str) -> Result<Option<Vec<u8>>, BlobError> {
        let Some(source) = self.open_byte_source(storage_key)? else {
            return Ok(None);
        };
        read_all_blob_source(&*source).map(Some)
    }

    fn write_blob(&mut self, storage_key: &str, bytes: &[u8]) -> Result<(), BlobError> {
        self.write_byte_source(storage_key, &SliceBlobSource(bytes))
    }

    fn delete_blob(&mut self, storage_key: &str) -> Result<(), BlobError> {
        self.inner.delete_blob(storage_key)
    }

    fn open_byte_source(
        &mut self,
        storage_key: &str,
    ) -> Result<Option<Box<dyn BlobByteSource>>, BlobError> {
        let Some(encrypted_source) = self.inner.open_byte_source(storage_key)? else {
            return Ok(None);
        };
        let parsed = read_encrypted_blob_envelope(&*encrypted_source)?;
        let key = self.resolve_read_key(parsed.envelope.key_derivation.as_ref())?;
        Ok(Some(Box::new(DecryptedBlobByteSource::new(
            encrypted_source,
            parsed,
            self.crypto.clone(),
            key,
            self.namespace.clone(),
            storage_key.to_owned(),
        ))))
    }

    fn write_byte_source(
        &mut self,
        storage_key: &str,
        source: &dyn BlobByteSource,
    ) -> Result<(), BlobError> {
        let (key, kdf) = self.resolve_write_key()?;
        let mut base_iv = [0_u8; AES_GCM_IV_BYTES];
        self.rng
            .fill_bytes(&mut base_iv)
            .map_err(|e| BlobError::Crypto(e.to_string()))?;
        let encrypted_source = encrypt_blob_from_source(
            &self.crypto,
            &key,
            &base_iv,
            &self.namespace,
            storage_key,
            kdf,
            source,
        )?;
        self.inner.write_byte_source(storage_key, &encrypted_source)
    }
}

#[cfg(test)]
mod blobs_tests;
