//! ML-KEM-1024 recipient wraps of a data-encryption key.
//!
//! Each recipient entry holds the ML-KEM-1024 ciphertext for that recipient
//! and the key sealed with AES-256-GCM under the encapsulated shared secret.
//! The IV is the first 12 bytes of the KEM ciphertext, which is fresh for
//! every encapsulation, and there is no additional data.

use zeroize::Zeroizing;

use super::aead::{AES_GCM_TAG_BYTES, aes_256_gcm_open, aes_256_gcm_seal};
use super::kem_wrap_iv;
use crate::hash::sha256_bytes;
use crate::pqc::{
    ML_KEM1024_CIPHERTEXT_BYTES, ML_KEM1024_PUBLIC_KEY_BYTES, ML_KEM1024_SECRET_KEY_BYTES,
    ml_kem1024_decapsulate, ml_kem1024_encapsulate,
};
use crate::{CoreError, encode_lower_hex};

/// Offset of the encapsulation key inside an ML-KEM-1024 decapsulation key:
/// `dk_pke (1536 bytes) || ek (1568 bytes) || H(ek) || z`.
const ML_KEM1024_PUBLIC_KEY_OFFSET: usize = 1536;

/// One recipient of a wrapped key.
#[derive(Clone, Copy)]
pub struct DekRecipient<'a> {
    /// The recipient's ML-KEM-1024 public key.
    pub public_key: &'a [u8],
    /// The 32-byte seed for this recipient's encapsulation.
    pub encapsulation_seed: &'a [u8],
}

crate::debug_fields! { DekRecipient<'_> { public_key, encapsulation_seed: "[REDACTED]" } }

/// A key wrapped for one recipient.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WrappedDek {
    /// Lowercase hex SHA-256 of the recipient's public key.
    pub key_fingerprint: String,
    /// The ML-KEM-1024 ciphertext for the recipient.
    pub kem_ciphertext: Vec<u8>,
    /// The key sealed under the encapsulated shared secret.
    pub wrapped_key: Vec<u8>,
}

/// A borrowed recipient entry to unwrap from.
#[derive(Debug, Clone, Copy)]
pub struct WrappedDekRef<'a> {
    /// Lowercase hex SHA-256 of the recipient's public key.
    pub key_fingerprint: &'a str,
    /// The ML-KEM-1024 ciphertext for the recipient.
    pub kem_ciphertext: &'a [u8],
    /// The key sealed under the encapsulated shared secret.
    pub wrapped_key: &'a [u8],
}

/// Why a key was not wrapped.
#[derive(Debug, PartialEq, Eq)]
pub enum WrapDekError {
    /// The key to wrap is empty.
    EmptyKey,
    /// No recipient was given.
    NoRecipients,
    /// The recipient at `index` has a public key of the wrong length.
    PublicKeyLength {
        /// Position of the recipient in the request.
        index: usize,
    },
    /// Two recipients share a public key.
    DuplicateRecipient,
    /// A public key or encapsulation seed failed ML-KEM-1024 validation.
    Core(CoreError),
}

impl std::fmt::Display for WrapDekError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::EmptyKey => f.write_str("empty key"),
            Self::NoRecipients => f.write_str("no recipients"),
            Self::PublicKeyLength { index } => write!(f, "recipient {index} public key length"),
            Self::DuplicateRecipient => f.write_str("duplicate recipient"),
            Self::Core(err) => std::fmt::Display::fmt(err, f),
        }
    }
}

impl From<CoreError> for WrapDekError {
    fn from(error: CoreError) -> Self {
        Self::Core(error)
    }
}

/// Why a key was not unwrapped.
#[derive(Debug, PartialEq, Eq)]
pub enum UnwrapDekError {
    /// The secret key is not an ML-KEM-1024 decapsulation key in length.
    SecretKeyLength,
    /// No entry carries the fingerprint of the secret key's public key.
    NoMatchingRecipient,
    /// The matching entry's KEM ciphertext has the wrong length.
    KemCiphertextLength,
    /// The matching entry's wrapped key is shorter than an AES-GCM tag.
    WrappedKeyTooShort,
    /// AES-256-GCM did not authenticate the wrapped key.
    AuthenticationFailed,
    /// The secret key or KEM ciphertext failed ML-KEM-1024 validation.
    Core(CoreError),
}

impl std::fmt::Display for UnwrapDekError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::SecretKeyLength => "secret key length",
            Self::NoMatchingRecipient => "no matching recipient",
            Self::KemCiphertextLength => "kem ciphertext length",
            Self::WrappedKeyTooShort => "wrapped key too short",
            Self::AuthenticationFailed => "authentication failed",
            Self::Core(err) => return std::fmt::Display::fmt(err, f),
        })
    }
}

impl From<CoreError> for UnwrapDekError {
    fn from(error: CoreError) -> Self {
        Self::Core(error)
    }
}

/// Wraps `dek` for every recipient, in order.
///
/// # Errors
///
/// Returns the first [`WrapDekError`] in this order: an empty key, no
/// recipients, the first public key of the wrong length, a repeated public
/// key, then the first recipient whose public key or seed ML-KEM-1024 refuses.
pub fn wrap_dek(
    dek: &[u8],
    recipients: &[DekRecipient<'_>],
) -> Result<Vec<WrappedDek>, WrapDekError> {
    if dek.is_empty() {
        return Err(WrapDekError::EmptyKey);
    }
    if recipients.is_empty() {
        return Err(WrapDekError::NoRecipients);
    }
    let mut fingerprints = Vec::with_capacity(recipients.len());
    for (index, recipient) in recipients.iter().enumerate() {
        if recipient.public_key.len() != ML_KEM1024_PUBLIC_KEY_BYTES {
            return Err(WrapDekError::PublicKeyLength { index });
        }
        fingerprints.push(sha256_bytes(recipient.public_key));
    }
    let mut sorted_fingerprints = fingerprints.clone();
    crate::canonical::sort_stable(&mut sorted_fingerprints);
    if sorted_fingerprints
        .windows(2)
        .any(|pair| matches!(pair, [left, right] if left == right))
    {
        return Err(WrapDekError::DuplicateRecipient);
    }

    let mut wrapped = Vec::with_capacity(recipients.len());
    for (recipient, fingerprint) in recipients.iter().zip(&fingerprints) {
        let (kem_ciphertext, shared_secret) =
            ml_kem1024_encapsulate(recipient.public_key, recipient.encapsulation_seed)?;
        let shared_secret = Zeroizing::new(shared_secret);
        let wrapped_key =
            aes_256_gcm_seal(&shared_secret, kem_wrap_iv(&kem_ciphertext)?, dek, &[])?;
        wrapped.push(WrappedDek {
            key_fingerprint: encode_lower_hex(fingerprint),
            kem_ciphertext,
            wrapped_key,
        });
    }
    Ok(wrapped)
}

/// Unwraps the first entry whose fingerprint matches the public key held
/// inside `secret_key`.
///
/// # Errors
///
/// Returns the first [`UnwrapDekError`] that applies, in declaration order.
pub fn unwrap_dek<'a>(
    recipients: impl IntoIterator<Item = WrappedDekRef<'a>>,
    secret_key: &[u8],
) -> Result<Zeroizing<Vec<u8>>, UnwrapDekError> {
    if secret_key.len() != ML_KEM1024_SECRET_KEY_BYTES {
        return Err(UnwrapDekError::SecretKeyLength);
    }
    let public_key = secret_key
        .get(ML_KEM1024_PUBLIC_KEY_OFFSET..)
        .and_then(|tail| tail.get(..ML_KEM1024_PUBLIC_KEY_BYTES))
        .ok_or(UnwrapDekError::SecretKeyLength)?;
    let key_fingerprint = encode_lower_hex(&sha256_bytes(public_key));
    let recipient = recipients
        .into_iter()
        .find(|recipient| recipient.key_fingerprint == key_fingerprint)
        .ok_or(UnwrapDekError::NoMatchingRecipient)?;
    if recipient.kem_ciphertext.len() != ML_KEM1024_CIPHERTEXT_BYTES {
        return Err(UnwrapDekError::KemCiphertextLength);
    }
    if recipient.wrapped_key.len() < AES_GCM_TAG_BYTES {
        return Err(UnwrapDekError::WrappedKeyTooShort);
    }
    let shared_secret = Zeroizing::new(ml_kem1024_decapsulate(
        recipient.kem_ciphertext,
        secret_key,
    )?);
    aes_256_gcm_open(
        &shared_secret,
        kem_wrap_iv(recipient.kem_ciphertext)?,
        recipient.wrapped_key,
        &[],
    )?
    .ok_or(UnwrapDekError::AuthenticationFailed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::envelope::testing::{pattern, unhex};
    use crate::pqc::ml_kem1024_keygen;

    struct Fixture {
        public_key: Vec<u8>,
        secret_key: Vec<u8>,
        dek: Vec<u8>,
        wrapped: WrappedDek,
    }

    fn key_pair(offset: usize) -> (Vec<u8>, Vec<u8>) {
        ml_kem1024_keygen(&pattern(64, 1, offset)).unwrap()
    }

    fn fixture() -> Fixture {
        let (public_key, secret_key) = key_pair(0);
        let dek = pattern(32, 17, 5);
        let seed = pattern(32, 1, 100);
        let mut wrapped = wrap_dek(
            &dek,
            &[DekRecipient {
                public_key: &public_key,
                encapsulation_seed: &seed,
            }],
        )
        .unwrap();
        Fixture {
            public_key,
            secret_key,
            dek,
            wrapped: wrapped.remove(0),
        }
    }

    fn entry(wrapped: &WrappedDek) -> WrappedDekRef<'_> {
        WrappedDekRef {
            key_fingerprint: &wrapped.key_fingerprint,
            kem_ciphertext: &wrapped.kem_ciphertext,
            wrapped_key: &wrapped.wrapped_key,
        }
    }

    #[test]
    fn wrap_matches_the_webcrypto_wrap_it_replaced() {
        // The same key pair, DEK, and encapsulation seed wrapped by the
        // previous TypeScript: `mlKem1024Encapsulate`, then WebCrypto AES-GCM
        // under the shared secret with the ciphertext's first 12 bytes as IV.
        let fx = fixture();
        assert_eq!(
            fx.wrapped.key_fingerprint,
            "c7b8fa0aa471d5ae18922d6ccad5b31e1d84f92ae723abfd13747018740a8530"
        );
        assert_eq!(
            encode_lower_hex(&sha256_bytes(&fx.wrapped.kem_ciphertext)),
            "1fe22ad629280fa1dc35fb4e640ab7cef0eae704976517f163d599966f231e9d"
        );
        assert_eq!(
            fx.wrapped.wrapped_key,
            unhex(
                "dc666467e4bc3c7028b450b89ce1e19cb3e262d78175aeddd423d82e35b4ae6a\
                 25bd553aa8f7a8ed4fe43182d1a3c774"
            )
        );
        let opened = unwrap_dek([entry(&fx.wrapped)], &fx.secret_key).unwrap();
        assert_eq!(opened.as_slice(), fx.dek.as_slice());
    }

    #[test]
    fn each_recipient_unwraps_only_its_own_entry() {
        let pairs = [key_pair(1), key_pair(2), key_pair(3)];
        let seeds = [pattern(32, 3, 1), pattern(32, 3, 2), pattern(32, 3, 3)];
        let recipients: Vec<_> = pairs
            .iter()
            .zip(&seeds)
            .map(|((public_key, _), seed)| DekRecipient {
                public_key,
                encapsulation_seed: seed,
            })
            .collect();
        let dek = pattern(48, 5, 9);
        let wrapped = wrap_dek(&dek, &recipients).unwrap();
        assert_eq!(wrapped.len(), 3);
        for (_, secret_key) in &pairs {
            let opened = unwrap_dek(wrapped.iter().map(entry), secret_key).unwrap();
            assert_eq!(opened.as_slice(), dek.as_slice());
        }
        let (_, outsider) = key_pair(4);
        assert_eq!(
            unwrap_dek(wrapped.iter().map(entry), &outsider).err(),
            Some(UnwrapDekError::NoMatchingRecipient)
        );
    }

    #[test]
    fn wrap_refuses_in_the_documented_order() {
        let fx = fixture();
        let seed = pattern(32, 1, 100);
        let good = DekRecipient {
            public_key: &fx.public_key,
            encapsulation_seed: &seed,
        };
        let short = DekRecipient {
            public_key: &fx.public_key[1..],
            encapsulation_seed: &seed,
        };
        let refused =
            |dek: &[u8], recipients: &[DekRecipient<'_>]| wrap_dek(dek, recipients).err().unwrap();
        assert_eq!(refused(&[], &[]), WrapDekError::EmptyKey);
        assert_eq!(refused(&fx.dek, &[]), WrapDekError::NoRecipients);
        // A wrong length is reported before a duplicate, at its own index.
        assert_eq!(
            refused(&fx.dek, &[good, good, short]),
            WrapDekError::PublicKeyLength { index: 2 }
        );
        assert_eq!(
            refused(&fx.dek, &[good, good]),
            WrapDekError::DuplicateRecipient
        );
        // Right length, but coefficients outside the field.
        let invalid_key = vec![0xff; ML_KEM1024_PUBLIC_KEY_BYTES];
        let invalid = DekRecipient {
            public_key: &invalid_key,
            encapsulation_seed: &seed,
        };
        assert!(matches!(
            refused(&fx.dek, &[good, invalid]),
            WrapDekError::Core(CoreError::InvalidArgument(message))
                if message.starts_with("invalid ML-KEM-1024 public key")
        ));
        let no_seed = DekRecipient {
            public_key: &fx.public_key,
            encapsulation_seed: &[],
        };
        assert_eq!(
            refused(&fx.dek, &[no_seed]),
            WrapDekError::Core(CoreError::InvalidArgument(
                "ML-KEM-1024 encapsulation seed must be 32 bytes".to_owned()
            ))
        );
    }

    #[test]
    fn unwrap_refuses_malformed_and_tampered_entries() {
        let fx = fixture();
        let refused = |wrapped: &WrappedDek, secret_key: &[u8]| {
            unwrap_dek([entry(wrapped)], secret_key).err().unwrap()
        };
        assert_eq!(
            refused(&fx.wrapped, &fx.secret_key[1..]),
            UnwrapDekError::SecretKeyLength
        );

        let mut other_fingerprint = fx.wrapped.clone();
        other_fingerprint.key_fingerprint = "00".repeat(32);
        assert_eq!(
            refused(&other_fingerprint, &fx.secret_key),
            UnwrapDekError::NoMatchingRecipient
        );

        let mut short_ciphertext = fx.wrapped.clone();
        short_ciphertext.kem_ciphertext.pop();
        assert_eq!(
            refused(&short_ciphertext, &fx.secret_key),
            UnwrapDekError::KemCiphertextLength
        );

        let mut short_wrap = fx.wrapped.clone();
        short_wrap.wrapped_key.truncate(AES_GCM_TAG_BYTES - 1);
        assert_eq!(
            refused(&short_wrap, &fx.secret_key),
            UnwrapDekError::WrappedKeyTooShort
        );

        // A flipped bit in the wrapped key, its tag, or the KEM ciphertext
        // (which changes both the shared secret and the IV).
        for index in [0, fx.wrapped.wrapped_key.len() - 1] {
            let mut tampered = fx.wrapped.clone();
            tampered.wrapped_key[index] ^= 0x01;
            assert_eq!(
                refused(&tampered, &fx.secret_key),
                UnwrapDekError::AuthenticationFailed
            );
        }
        for index in [0, ML_KEM1024_CIPHERTEXT_BYTES - 1] {
            let mut tampered = fx.wrapped.clone();
            tampered.kem_ciphertext[index] ^= 0x01;
            assert_eq!(
                refused(&tampered, &fx.secret_key),
                UnwrapDekError::AuthenticationFailed
            );
        }
    }

    #[test]
    fn unwrap_uses_the_first_entry_with_a_matching_fingerprint() {
        let fx = fixture();
        let mut decoy = fx.wrapped.clone();
        decoy.wrapped_key[0] ^= 0x01;
        assert_eq!(
            unwrap_dek([entry(&decoy), entry(&fx.wrapped)], &fx.secret_key).err(),
            Some(UnwrapDekError::AuthenticationFailed)
        );
        let opened = unwrap_dek([entry(&fx.wrapped), entry(&decoy)], &fx.secret_key).unwrap();
        assert_eq!(opened.as_slice(), fx.dek.as_slice());
    }

    #[test]
    fn an_authenticated_empty_key_unwraps_to_empty() {
        // `wrap_dek` never produces one, but a sender holding the public key
        // can; the caller decides what an empty key means.
        let fx = fixture();
        let seed = pattern(32, 1, 100);
        let (kem_ciphertext, shared_secret) =
            ml_kem1024_encapsulate(&fx.public_key, &seed).unwrap();
        let wrapped = WrappedDek {
            key_fingerprint: fx.wrapped.key_fingerprint.clone(),
            wrapped_key: aes_256_gcm_seal(&shared_secret, &kem_ciphertext[..12], &[], &[]).unwrap(),
            kem_ciphertext,
        };
        assert!(
            unwrap_dek([entry(&wrapped)], &fx.secret_key)
                .unwrap()
                .is_empty()
        );
    }
}
