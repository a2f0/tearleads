//! Hash primitives (SHA-256).

use sha2::{Digest as _, Sha256};

/// Computes the SHA-256 digest of `data`.
#[must_use]
pub fn sha256_bytes(data: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hasher.finalize().into()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::encode_lower_hex;

    #[test]
    fn sha256_matches_nist_empty_vector() {
        let digest = sha256_bytes(b"");
        assert_eq!(
            encode_lower_hex(&digest),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
    }
}
