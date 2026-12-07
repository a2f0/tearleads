//! Hash primitives: SHA-256 (FIPS 180-4), HMAC-SHA256 (RFC 2104), and
//! HKDF-SHA256 (RFC 5869).
//!
//! Every function is pure. Tags, pseudorandom keys, and output keying material
//! come back in [`Zeroizing`] wrappers, and the `RustCrypto` hashers are built
//! with their `zeroize` features, so hasher state is wiped when it is dropped.

use hkdf::Hkdf;
use hmac::{Hmac, KeyInit as _, Mac as _};
use sha2::digest::common::hazmat::{SerializableState as _, SerializedState};
use sha2::{Digest as _, Sha256};
use zeroize::{Zeroize as _, Zeroizing};

use crate::CoreError;

/// Length in bytes of a SHA-256 digest, an HMAC-SHA256 tag, and an HKDF-SHA256
/// pseudorandom key.
pub const SHA256_OUTPUT_LEN: usize = 32;

/// Largest HKDF-SHA256 output in bytes: `255 * 32` (RFC 5869 section 2.3).
pub const HKDF_SHA256_MAX_OUTPUT_LEN: usize = 255 * SHA256_OUTPUT_LEN;

/// Length in bytes of an encoded SHA-256 stream state.
pub const SHA256_STREAM_STATE_LEN: usize = 104;

const SHA256_BLOCK_LEN: usize = 64;

/// Most whole blocks a stream may have compressed. SHA-256 encodes the message
/// length as a 64-bit count of bits, so a stream holds fewer than `2^61` bytes.
const SHA256_STREAM_MAX_BLOCKS: u64 = (u64::MAX / 8 - 63) / 64;

fn invalid(message: &str) -> CoreError {
    CoreError::InvalidArgument(message.to_owned())
}

/// Computes the SHA-256 digest of `data`.
#[must_use]
pub fn sha256_bytes(data: &[u8]) -> [u8; SHA256_OUTPUT_LEN] {
    Sha256::digest(data).into()
}

/// Reads the compressed block count and the buffered byte count out of an
/// encoded stream state: the eight state words, then the block count as a
/// little-endian `u64`, then one byte counting the buffered bytes that follow.
fn sha256_stream_position(state: &SerializedState<Sha256>) -> Option<(u64, usize)> {
    let blocks = state.get(32..40)?.try_into().ok().map(u64::from_le_bytes)?;
    let buffered = usize::from(*state.get(40)?);
    Some((blocks, buffered))
}

/// Restores the hasher encoded by `state`, refusing a state that could not
/// absorb `incoming` more bytes within the SHA-256 message length limit.
fn sha256_stream_resume(state: &[u8], incoming: usize) -> Result<Sha256, CoreError> {
    let (hasher, blocks, buffered) = if state.is_empty() {
        (Sha256::new(), 0, 0)
    } else {
        let encoded = <&SerializedState<Sha256>>::try_from(state)
            .map_err(|_| invalid("SHA-256 stream state must be empty or 104 bytes"))?;
        let (blocks, buffered) = sha256_stream_position(encoded)
            .ok_or_else(|| invalid("SHA-256 stream state is malformed"))?;
        let hasher = Sha256::deserialize(encoded)
            .map_err(|_| invalid("SHA-256 stream state is malformed"))?;
        (hasher, blocks, buffered)
    };

    let incoming_blocks = buffered
        .checked_add(incoming)
        .map(|bytes| bytes / SHA256_BLOCK_LEN)
        .and_then(|count| u64::try_from(count).ok());
    let within_limit = incoming_blocks
        .and_then(|count| blocks.checked_add(count))
        .is_some_and(|total| total <= SHA256_STREAM_MAX_BLOCKS);
    if !within_limit {
        return Err(invalid(
            "SHA-256 stream exceeds the SHA-256 message length limit",
        ));
    }
    Ok(hasher)
}

/// Absorbs `data` into the SHA-256 stream encoded by `state` and returns the
/// new encoded state, [`SHA256_STREAM_STATE_LEN`] bytes long.
///
/// An empty `state` starts a new stream. The state carries the chaining value
/// and up to 63 buffered input bytes, so treat it like the input it hashes. It
/// is valid only for the build of this crate that produced it.
///
/// # Errors
///
/// Returns [`CoreError::InvalidArgument`] if `state` is neither empty nor a
/// well-formed encoded state, or if the stream would exceed the SHA-256
/// message length limit.
pub fn sha256_stream_update(state: &[u8], data: &[u8]) -> Result<Zeroizing<Vec<u8>>, CoreError> {
    let mut hasher = sha256_stream_resume(state, data.len())?;
    hasher.update(data);
    let mut encoded = hasher.serialize();
    let next = Zeroizing::new(encoded.to_vec());
    encoded.as_mut_slice().zeroize();
    Ok(next)
}

/// Absorbs the final `data` into the SHA-256 stream encoded by `state` and
/// returns the digest of everything the stream absorbed.
///
/// With an empty `state` this is [`sha256_bytes`] of `data`.
///
/// # Errors
///
/// Returns [`CoreError::InvalidArgument`] under the same conditions as
/// [`sha256_stream_update`].
pub fn sha256_stream_finalize(
    state: &[u8],
    data: &[u8],
) -> Result<[u8; SHA256_OUTPUT_LEN], CoreError> {
    let mut hasher = sha256_stream_resume(state, data.len())?;
    hasher.update(data);
    Ok(hasher.finalize().into())
}

/// Computes the HMAC-SHA256 tag of `data` under `key`. The key may be any
/// length.
///
/// # Errors
///
/// Returns [`CoreError::InvalidArgument`] if the HMAC implementation refuses
/// the key, which it does for no key length.
pub fn hmac_sha256(
    key: &[u8],
    data: &[u8],
) -> Result<Zeroizing<[u8; SHA256_OUTPUT_LEN]>, CoreError> {
    let mut mac =
        Hmac::<Sha256>::new_from_slice(key).map_err(|_| invalid("HMAC-SHA256 key was refused"))?;
    mac.update(data);
    let mut tag = mac.finalize().into_bytes();
    let owned = Zeroizing::new(tag.into());
    tag.as_mut_slice().zeroize();
    Ok(owned)
}

/// HKDF-SHA256 extract: derives the pseudorandom key for input keying material
/// `ikm`. An empty `salt` is the RFC 5869 default of 32 zero bytes.
#[must_use]
pub fn hkdf_sha256_extract(salt: &[u8], ikm: &[u8]) -> Zeroizing<[u8; SHA256_OUTPUT_LEN]> {
    let (mut prk, _) = Hkdf::<Sha256>::extract(Some(salt), ikm);
    let owned = Zeroizing::new(prk.into());
    prk.as_mut_slice().zeroize();
    owned
}

/// HKDF-SHA256 expand: derives `length` bytes of output keying material from
/// the pseudorandom key `prk` and the context `info`.
///
/// # Errors
///
/// Returns [`CoreError::InvalidArgument`] if `prk` is shorter than
/// [`SHA256_OUTPUT_LEN`] or `length` exceeds [`HKDF_SHA256_MAX_OUTPUT_LEN`].
pub fn hkdf_sha256_expand(
    prk: &[u8],
    info: &[u8],
    length: usize,
) -> Result<Zeroizing<Vec<u8>>, CoreError> {
    // Checked first so a refused length never allocates its output.
    if length > HKDF_SHA256_MAX_OUTPUT_LEN {
        return Err(invalid("HKDF-SHA256 output must be at most 8160 bytes"));
    }
    let hkdf = Hkdf::<Sha256>::from_prk(prk)
        .map_err(|_| invalid("HKDF-SHA256 pseudorandom key must be at least 32 bytes"))?;
    let mut okm = Zeroizing::new(vec![0_u8; length]);
    hkdf.expand(info, okm.as_mut_slice())
        .map_err(|_| invalid("HKDF-SHA256 output must be at most 8160 bytes"))?;
    Ok(okm)
}

/// HKDF-SHA256 extract-then-expand: derives `length` bytes of output keying
/// material from `ikm`, `salt`, and `info`. An empty `salt` is the RFC 5869
/// default of 32 zero bytes.
///
/// # Errors
///
/// Returns [`CoreError::InvalidArgument`] if `length` exceeds
/// [`HKDF_SHA256_MAX_OUTPUT_LEN`].
pub fn hkdf_sha256(
    ikm: &[u8],
    salt: &[u8],
    info: &[u8],
    length: usize,
) -> Result<Zeroizing<Vec<u8>>, CoreError> {
    let prk = hkdf_sha256_extract(salt, ikm);
    hkdf_sha256_expand(prk.as_slice(), info, length)
}

#[cfg(test)]
mod tests;
