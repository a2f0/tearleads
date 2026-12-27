//! Canonical forms: the bytes hashes and signatures are computed over.
//!
//! Protobuf wire encoding is not canonical, so a digest or signature always
//! covers an explicit form built here, never raw Protobuf bytes. Keying
//! artifacts use canonical JSON ([`CanonicalJson`]) inside a domain-separated
//! frame ([`encode_domain_payload`]); [`canonical_envelope_hash`] is the
//! length-prefixed binary frame.
//!
//! Canonical JSON is the JSON value with object keys in UTF-16 code unit
//! order ([`compare_canonical_strings`]), strings and numbers spelled as
//! ECMAScript `JSON.stringify` spells them, and no whitespace. It refuses what
//! has no single such form: a repeated key, a lone surrogate, negative zero,
//! and a number that is not finite.

mod artifact_signer;
mod domain;
mod double;
mod ordering;
mod parse;
mod signed_name;
mod sort;
mod string_map;
mod string_set;
mod value;
mod write;

use sha2::{Digest as _, Sha256};

pub use self::artifact_signer::{
    ArtifactSigner, device_signer_name, parse_artifact_signer, same_artifact_signer_device,
};
pub use self::domain::{KeyingHashDomain, encode_domain_payload, keying_domain_hash};
pub use self::ordering::compare_canonical_strings;
pub use self::parse::{
    MAX_CANONICAL_JSON_DEPTH, canonicalize_json, parse_canonical_json, parse_canonical_json_within,
};
pub use self::signed_name::check_signed_name;
pub(crate) use self::sort::apply_permutation_swaps;
pub use self::sort::{
    collect_btree_map, collect_btree_set, sort_stable, sort_stable_by, sort_stable_by_key,
};
pub use self::string_map::{StringMap, StringMapIter};
pub use self::string_set::{StringSet, StringSetDifference};
pub use self::value::{CanonicalJson, CanonicalNumber, CanonicalObject};
pub use self::write::format_js_number;
use crate::CoreError;

/// Computes a domain-separated, length-prefixed canonical SHA-256 envelope hash.
///
/// Framing: `u32_be(domain.len()) || domain_utf8 || u32_be(version) || u64_be(payload.len()) || payload`.
/// This guarantees canonical hashing independent of Protobuf wire encoding.
///
/// # Errors
///
/// Returns [`CoreError::InvalidArgument`] if `domain` is empty, `version` is 0,
/// or `domain` exceeds `u32::MAX` bytes.
pub fn canonical_envelope_hash(
    domain: &str,
    version: u32,
    payload: &[u8],
) -> Result<[u8; 32], CoreError> {
    if domain.is_empty() {
        return Err(CoreError::InvalidArgument(
            "canonical envelope domain must not be empty".to_owned(),
        ));
    }
    if version == 0 {
        return Err(CoreError::InvalidArgument(
            "canonical envelope version must be at least 1".to_owned(),
        ));
    }

    let domain_len = u32::try_from(domain.len()).map_err(|_| {
        CoreError::InvalidArgument("canonical envelope domain length exceeds u32::MAX".to_owned())
    })?;
    let payload_len = u64::try_from(payload.len()).map_err(|_| {
        CoreError::InvalidArgument("canonical envelope payload length exceeds u64::MAX".to_owned())
    })?;

    let mut hasher = Sha256::new();
    hasher.update(domain_len.to_be_bytes());
    hasher.update(domain.as_bytes());
    hasher.update(version.to_be_bytes());
    hasher.update(payload_len.to_be_bytes());
    hasher.update(payload);
    Ok(hasher.finalize().into())
}

#[cfg(test)]
mod tests;
