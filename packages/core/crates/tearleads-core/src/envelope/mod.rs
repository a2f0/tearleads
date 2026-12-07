//! AES-256-GCM and the ML-KEM-1024 key wraps built on it.
//!
//! Nonces and encapsulation seeds are arguments: nothing here draws
//! randomness. Shared secrets and derived wrapping keys stay in zeroized
//! memory and are never returned.

pub mod aead;
pub mod content_key;
pub mod dek;

use crate::CoreError;
use crate::pqc::ML_KEM1024_CIPHERTEXT_BYTES;

/// The AES-GCM IV of a key wrap: the first 12 bytes of its ML-KEM-1024
/// ciphertext, which is fresh for every encapsulation.
fn kem_wrap_iv(kem_ciphertext: &[u8]) -> Result<&[u8], CoreError> {
    kem_ciphertext.get(..aead::AES_GCM_IV_BYTES).ok_or_else(|| {
        CoreError::InvalidArgument(format!(
            "ML-KEM-1024 ciphertext must be {ML_KEM1024_CIPHERTEXT_BYTES} bytes"
        ))
    })
}

/// Shared helpers for envelope tests.
#[cfg(test)]
pub(crate) mod testing {
    /// Decodes a lowercase hex string.
    pub(crate) fn unhex(hex: &str) -> Vec<u8> {
        assert_eq!(hex.len() % 2, 0, "hex string has an odd length");
        (0..hex.len())
            .step_by(2)
            .map(|index| u8::from_str_radix(&hex[index..index + 2], 16).unwrap())
            .collect()
    }

    /// Byte `i` is `(i * multiplier + offset) mod 256`.
    pub(crate) fn pattern(length: usize, multiplier: usize, offset: usize) -> Vec<u8> {
        (0..length)
            .map(|index| u8::try_from((index * multiplier + offset) % 256).unwrap())
            .collect()
    }
}
