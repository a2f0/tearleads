//! The two hashes the tree is built from, and the hexadecimal form of a
//! digest.
//!
//! Each hash is SHA-256 over the canonical JSON of `{"domain", "payload"}`:
//! keys in code-unit order, no whitespace, digests as 64 lowercase
//! hexadecimal characters. Both frames have a fixed shape, so they are
//! assembled here byte for byte instead of through a JSON encoder.

use sha2::{Digest as _, Sha256};

use super::{DIGEST_LEN, Digest};
use crate::hash::sha256_bytes;

const EMPTY_TREE_FRAME: &[u8] =
    br#"{"domain":"tearleads.keying.transparency-empty-tree","payload":{"version":1}}"#;
const NODE_FRAME_PREFIX: &[u8] =
    br#"{"domain":"tearleads.keying.transparency-node","payload":{"leftHash":""#;
const NODE_FRAME_MIDDLE: &[u8] = br#"","rightHash":""#;
const NODE_FRAME_SUFFIX: &[u8] = br#"","version":1}}"#;

const HEX_LEN: usize = DIGEST_LEN * 2;

const fn hex_digit(nibble: u8) -> u8 {
    if nibble < 10 {
        b'0' + nibble
    } else {
        b'a' + (nibble - 10)
    }
}

const fn hex_value(digit: u8) -> Option<u8> {
    match digit {
        b'0'..=b'9' => Some(digit - b'0'),
        b'a'..=b'f' => Some(digit - b'a' + 10),
        _ => None,
    }
}

fn lower_hex(digest: &Digest) -> [u8; HEX_LEN] {
    let mut hex = [0_u8; HEX_LEN];
    let (pairs, _) = hex.as_chunks_mut::<2>();
    for (pair, byte) in pairs.iter_mut().zip(digest) {
        *pair = [hex_digit(byte >> 4), hex_digit(byte & 0x0f)];
    }
    hex
}

/// Reads a digest from exactly 64 ASCII lowercase hexadecimal bytes, the only
/// form the keying artifacts write one in. Uppercase digits, any other length,
/// and any other byte give `None`.
#[must_use]
pub fn digest_from_hex_bytes(bytes: &[u8]) -> Option<Digest> {
    let (pairs, rest) = bytes.as_chunks::<2>();
    if pairs.len() != DIGEST_LEN || !rest.is_empty() {
        return None;
    }
    let mut digest = [0_u8; DIGEST_LEN];
    for (byte, [high, low]) in digest.iter_mut().zip(pairs) {
        *byte = (hex_value(*high)? << 4) | hex_value(*low)?;
    }
    Some(digest)
}

/// Reads a digest from exactly 64 lowercase hexadecimal characters, the only
/// form the keying artifacts write one in. Uppercase digits, any other
/// length, and any other character give `None`.
#[must_use]
pub fn digest_from_hex(hex: &str) -> Option<Digest> {
    digest_from_hex_bytes(hex.as_bytes())
}

/// The root of a tree with no leaves.
#[must_use]
pub fn empty_tree_hash() -> Digest {
    sha256_bytes(EMPTY_TREE_FRAME)
}

/// The hash of the interior node over `left` and `right`.
#[must_use]
pub fn node_hash(left: &Digest, right: &Digest) -> Digest {
    let mut hasher = Sha256::new();
    hasher.update(NODE_FRAME_PREFIX);
    hasher.update(lower_hex(left));
    hasher.update(NODE_FRAME_MIDDLE);
    hasher.update(lower_hex(right));
    hasher.update(NODE_FRAME_SUFFIX);
    hasher.finalize().into()
}

#[cfg(test)]
pub(super) fn node_frame(left: &Digest, right: &Digest) -> Vec<u8> {
    [
        NODE_FRAME_PREFIX,
        &lower_hex(left),
        NODE_FRAME_MIDDLE,
        &lower_hex(right),
        NODE_FRAME_SUFFIX,
    ]
    .concat()
}

#[cfg(test)]
pub(super) const fn empty_tree_frame() -> &'static [u8] {
    EMPTY_TREE_FRAME
}
