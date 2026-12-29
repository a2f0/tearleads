//! Tree hashing primitives (both Tearleads canonical-JSON hashing for
//! `principal_history_index_nodes` and RFC 6962/9162 binary hashing for the
//! C2SP-compatible transparency log) plus lowercase-hex digest decoding.

use sha2::{Digest as _, Sha256};

use super::{DIGEST_LEN, Digest};
use crate::hash::sha256_bytes;

const EMPTY_TREE_FRAME: &[u8] =
    br#"{"domain":"tearleads.keying.transparency-empty-tree","payload":{"version":1}}"#;
const NODE_FRAME_PREFIX: &[u8] =
    br#"{"domain":"tearleads.keying.transparency-node","payload":{"leftHash":""#;
const NODE_FRAME_MIDDLE: &[u8] = br#"","rightHash":""#;
const NODE_FRAME_SUFFIX: &[u8] = br#"","version":1}}"#;

const RFC6962_LEAF_PREFIX: u8 = 0x00;
const RFC6962_NODE_PREFIX: u8 = 0x01;

const HEX_LEN: usize = DIGEST_LEN * 2;

/// Selects the hash triple `(empty, leaf, interior node)` for an RFC 9162 tree.
///
/// The symbolic Lean 4 completeness and soundness proofs hold over any
/// collision-free `(empty, leaf, node)` hash triple.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MerkleHashScheme {
    /// Tearleads canonical-JSON domain-framed tree hashes, used by
    /// `principal_history_index_nodes`.
    CanonicalJson,
    /// RFC 6962 / RFC 9162 binary tree hashes (`SHA-256("")`,
    /// `SHA-256(0x00 || leaf)`, `SHA-256(0x01 || left || right)`), matching
    /// stock C2SP `tlog-witness` verifiers byte-for-byte.
    Rfc6962Binary,
}

impl MerkleHashScheme {
    /// The root digest of an empty tree under this scheme.
    #[must_use]
    pub fn empty_tree_hash(self) -> Digest {
        match self {
            Self::CanonicalJson => empty_tree_hash(),
            Self::Rfc6962Binary => rfc6962_empty_tree_hash(),
        }
    }

    /// The interior node digest combining `left` and `right` under this scheme.
    #[must_use]
    pub fn node_hash(self, left: &Digest, right: &Digest) -> Digest {
        match self {
            Self::CanonicalJson => node_hash(left, right),
            Self::Rfc6962Binary => rfc6962_node_hash(left, right),
        }
    }
}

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

/// The root of an empty canonical-JSON tree (`principal_history_index_nodes`).
#[must_use]
pub fn empty_tree_hash() -> Digest {
    sha256_bytes(EMPTY_TREE_FRAME)
}

/// The hash of an interior node over `left` and `right` under canonical-JSON
/// framing (`principal_history_index_nodes`).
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

/// The RFC 6962 / RFC 9162 root of an empty tree: `SHA-256("")`.
#[must_use]
pub fn rfc6962_empty_tree_hash() -> Digest {
    sha256_bytes(b"")
}

/// The RFC 6962 / RFC 9162 leaf hash: `SHA-256(0x00 || leaf_bytes)`.
#[must_use]
pub fn rfc6962_leaf_hash(leaf_bytes: &[u8]) -> Digest {
    let mut hasher = Sha256::new();
    hasher.update([RFC6962_LEAF_PREFIX]);
    hasher.update(leaf_bytes);
    hasher.finalize().into()
}

/// The RFC 6962 / RFC 9162 interior node hash:
/// `SHA-256(0x01 || left || right)`.
#[must_use]
pub fn rfc6962_node_hash(left: &Digest, right: &Digest) -> Digest {
    let mut hasher = Sha256::new();
    hasher.update([RFC6962_NODE_PREFIX]);
    hasher.update(left);
    hasher.update(right);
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
