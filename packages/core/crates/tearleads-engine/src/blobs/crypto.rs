//! Pure-Rust PBKDF2-HMAC-SHA256 key derivation and standalone
//! `PureRustBulkCrypto` (`BulkCryptoPort`) usable identically on native and
//! `wasm32` targets.

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Key, Nonce};
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};
use tearleads_client::ports::{BulkCryptoBackend, BulkCryptoPort, PortError};
use zeroize::Zeroizing;

use super::BlobError;

type HmacSha256 = Hmac<Sha256>;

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
