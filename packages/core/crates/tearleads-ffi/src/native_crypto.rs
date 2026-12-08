//! Native Rust bulk cryptography adapter implementing
//! [`tearleads_client::ports::BulkCryptoPort`] directly over `tearleads-core`.
//!
//! Compiled only for non-`wasm32` native targets so browser and `WebView`
//! bundles continue routing bulk AES-256-GCM through `WebCrypto` while native
//! hosts (`UniFFI` Swift/Kotlin, desktop, CLI) execute hardware-accelerated
//! Rust AEAD and SHA-256 directly in-process.

use tearleads_client::backup::header::{build_backup_chunk_aad, derive_backup_chunk_iv};
use tearleads_client::ports::{BulkCryptoBackend, BulkCryptoPort, PortError};
use tearleads_core::CoreError;
use tearleads_core::envelope::aead::{aes_256_gcm_open, aes_256_gcm_seal};
use tearleads_core::hash::sha256_bytes;
use zeroize::Zeroizing;

/// Native [`BulkCryptoPort`] backed by `tearleads-core` AES-256-GCM and SHA-256.
#[derive(Debug, Clone, Copy, Default)]
pub struct NativeBulkCrypto;

impl NativeBulkCrypto {
    /// Creates a new native bulk-crypto adapter.
    #[must_use]
    pub const fn new() -> Self {
        Self
    }

    /// Seals one `.tbu` v19 backup chunk directly in native Rust using
    /// `tearleads-client`'s chunk IV derivation and 68-byte AAD assembly.
    ///
    /// # Errors
    /// Returns [`PortError::InvalidInput`] if header lengths, key length, or
    /// chunk index are invalid, or [`PortError::CryptoFailed`] if sealing fails.
    pub fn seal_backup_chunk(
        &self,
        key: &[u8],
        base_iv: &[u8],
        chunk_index: u32,
        file_header_bytes: &[u8],
        chunk_header_bytes: &[u8],
        plaintext: &[u8],
    ) -> Result<Vec<u8>, PortError> {
        let iv = derive_backup_chunk_iv(base_iv, f64::from(chunk_index))
            .map_err(|err| PortError::InvalidInput(err.to_string()))?;
        let aad = build_backup_chunk_aad(file_header_bytes, chunk_header_bytes)
            .map_err(|err| PortError::InvalidInput(err.to_string()))?;
        self.aes_256_gcm_seal(key, &iv, &aad, plaintext)
    }

    /// Opens and authenticates one `.tbu` v19 backup chunk directly in native
    /// Rust, preserving [`Zeroizing`] end-to-end without an intermediate plain
    /// `Vec<u8>` buffer.
    ///
    /// # Errors
    /// Returns [`PortError::InvalidInput`] for malformed headers/keys/IVs or
    /// [`PortError::CryptoFailed`] when authentication tag verification fails.
    pub fn open_backup_chunk(
        &self,
        key: &[u8],
        base_iv: &[u8],
        chunk_index: u32,
        file_header_bytes: &[u8],
        chunk_header_bytes: &[u8],
        ciphertext: &[u8],
    ) -> Result<Zeroizing<Vec<u8>>, PortError> {
        let iv = derive_backup_chunk_iv(base_iv, f64::from(chunk_index))
            .map_err(|err| PortError::InvalidInput(err.to_string()))?;
        let aad = build_backup_chunk_aad(file_header_bytes, chunk_header_bytes)
            .map_err(|err| PortError::InvalidInput(err.to_string()))?;
        open_zeroizing(key, &iv, &aad, ciphertext)
    }
}

/// Maps `tearleads-core` domain errors into target-neutral [`PortError`] values;
/// exhaustive so any new [`CoreError`] variant forces an explicit decision here.
fn map_core_crypto_error(err: CoreError) -> PortError {
    match err {
        CoreError::InvalidArgument(msg) | CoreError::Decode(msg) => PortError::InvalidInput(msg),
        CoreError::Unimplemented(msg) => PortError::Unavailable(msg),
    }
}

fn open_zeroizing(
    key: &[u8],
    iv: &[u8],
    aad: &[u8],
    ciphertext: &[u8],
) -> Result<Zeroizing<Vec<u8>>, PortError> {
    let opened = aes_256_gcm_open(key, iv, ciphertext, aad).map_err(map_core_crypto_error)?;
    opened.ok_or_else(|| {
        PortError::CryptoFailed("AES-256-GCM authentication tag verification failed".to_owned())
    })
}

impl BulkCryptoPort for NativeBulkCrypto {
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
        aes_256_gcm_seal(key, iv, plaintext, aad).map_err(map_core_crypto_error)
    }

    /// Decrypts AES-256-GCM ciphertext. Note: the target-neutral
    /// [`BulkCryptoPort`] trait returns a plain `Vec<u8>`; callers that need
    /// automatic drop-time wiping should wrap the returned buffer in
    /// [`Zeroizing`] or use [`NativeBulkCrypto::open_backup_chunk`].
    fn aes_256_gcm_open(
        &self,
        key: &[u8],
        iv: &[u8],
        aad: &[u8],
        ciphertext: &[u8],
    ) -> Result<Vec<u8>, PortError> {
        let mut plaintext = open_zeroizing(key, iv, aad, ciphertext)?;
        Ok(core::mem::take(&mut *plaintext))
    }

    fn sha256(&self, data: &[u8]) -> [u8; 32] {
        sha256_bytes(data)
    }
}
