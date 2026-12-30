//! Bytes and SHA-256 digests as lowercase hexadecimal text.

use crate::sync::SyncError;

/// Encodes `bytes` as lowercase hexadecimal.
#[inline(never)]
#[must_use]
pub fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len().saturating_mul(2));
    for &byte in bytes {
        let hi = usize::from(byte >> 4);
        let lo = usize::from(byte & 0x0f);
        if let (Some(&h), Some(&l)) = (HEX.get(hi), HEX.get(lo)) {
            out.push(char::from(h));
            out.push(char::from(l));
        }
    }
    out
}

/// Returns `true` iff `value` is a 64-character lowercase SHA-256 hex digest.
#[inline(never)]
#[must_use]
pub fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Decodes a 64-character lowercase hex digest into 32 raw bytes.
///
/// # Errors
/// Returns [`SyncError::Crypto`] when `hex` is not 64 lowercase hex characters.
#[inline(never)]
pub(crate) fn decode_sha256_hex(hex: &str) -> Result<[u8; 32], SyncError> {
    if !is_sha256_hex(hex) {
        return Err(SyncError::crypto(
            "expected 64-character lowercase hex digest",
        ));
    }
    let mut out = [0_u8; 32];
    let bytes = hex.as_bytes();
    for (idx, slot) in out.iter_mut().enumerate() {
        let hi = hex_nibble(*bytes.get(idx * 2).unwrap_or(&0))?;
        let lo = hex_nibble(*bytes.get(idx * 2 + 1).unwrap_or(&0))?;
        *slot = (hi << 4) | lo;
    }
    Ok(out)
}

/// The value of one lowercase hexadecimal digit.
pub(crate) fn hex_nibble(byte: u8) -> Result<u8, SyncError> {
    match byte {
        b'0'..=b'9' => Ok(byte - b'0'),
        b'a'..=b'f' => Ok(byte - b'a' + 10),
        _ => Err(SyncError::crypto("invalid lowercase hex digit")),
    }
}
