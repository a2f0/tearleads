//! Canonical, domain-separated byte framing for hashing.
//!
//! Protobuf wire encoding is not canonical, so digests are always computed
//! over an explicit frame built here, never over raw Protobuf bytes.

use sha2::{Digest as _, Sha256};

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
mod tests {
    use super::*;
    use crate::encode_lower_hex;

    #[test]
    fn canonical_envelope_hash_separates_domains_and_versions() {
        let a = canonical_envelope_hash("tearleads.envelope", 1, b"hello").unwrap();
        assert_eq!(
            encode_lower_hex(&a),
            "1a795630a2278a362a7e9cce2ef47fa0888709c418bd0aa6380249382e1b1662"
        );
        let b = canonical_envelope_hash("tearleads.envelope", 2, b"hello").unwrap();
        let c = canonical_envelope_hash("tearleads.other", 1, b"hello").unwrap();
        assert_ne!(a, b);
        assert_ne!(a, c);
        assert_ne!(b, c);
    }

    #[test]
    fn canonical_envelope_hash_rejects_empty_domain_and_zero_version() {
        let err = canonical_envelope_hash("", 1, b"hello").unwrap_err();
        assert_eq!(
            err,
            CoreError::InvalidArgument("canonical envelope domain must not be empty".to_owned())
        );
        let err_ver = canonical_envelope_hash("tearleads.envelope", 0, b"hello").unwrap_err();
        assert_eq!(
            err_ver,
            CoreError::InvalidArgument("canonical envelope version must be at least 1".to_owned())
        );
    }
}
