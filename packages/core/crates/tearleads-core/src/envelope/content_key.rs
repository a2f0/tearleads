//! ML-KEM-1024 content-key wraps sealed to a container's public key.
//!
//! The wrapping key is HKDF-SHA-256 of the encapsulated shared secret, with a
//! fixed salt and the caller's associated data as the info. The salt keeps
//! these wraps apart from recipient DEK wraps, which use the shared secret
//! directly, when both are sealed to the same key pair. The associated data
//! binds a wrap to its object, key epoch, and container, and is authenticated
//! by AES-256-GCM as well.

use hkdf::Hkdf;
use sha2::Sha256;
use zeroize::Zeroizing;

use super::aead::{AES_256_KEY_BYTES, AES_GCM_TAG_BYTES, aes_256_gcm_open, aes_256_gcm_seal};
use super::kem_wrap_iv;
use crate::CoreError;
use crate::pqc::{ml_kem1024_decapsulate, ml_kem1024_encapsulate};

/// Content key size in bytes.
pub const CONTENT_KEY_BYTES: usize = AES_256_KEY_BYTES;
/// Size in bytes of a wrapped content key: the key and its AES-GCM tag.
pub const WRAPPED_CONTENT_KEY_BYTES: usize = CONTENT_KEY_BYTES + AES_GCM_TAG_BYTES;

const CONTENT_KEY_WRAP_HKDF_SALT: &[u8] = b"tearleads.content-key-kem-wrap.hkdf-salt.v1";

/// A content key sealed to an ML-KEM-1024 public key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContentKeyWrap {
    /// The ML-KEM-1024 ciphertext.
    pub kem_ciphertext: Vec<u8>,
    /// The content key sealed under the derived wrapping key.
    pub wrapped_key: Vec<u8>,
}

fn derive_wrapping_key(
    shared_secret: &[u8],
    associated_data: &[u8],
) -> Result<Zeroizing<[u8; AES_256_KEY_BYTES]>, CoreError> {
    let mut key = Zeroizing::new([0u8; AES_256_KEY_BYTES]);
    Hkdf::<Sha256>::new(Some(CONTENT_KEY_WRAP_HKDF_SALT), shared_secret)
        .expand(associated_data, key.as_mut_slice())
        .map_err(|_| {
            CoreError::InvalidArgument("content-key wrapping key derivation failed".to_owned())
        })?;
    Ok(key)
}

/// Seals `content_key` to `public_key`, bound to `associated_data`.
///
/// # Errors
///
/// Returns [`CoreError::InvalidArgument`] if `content_key` is not 32 bytes,
/// or if `public_key` or `encapsulation_seed` fails ML-KEM-1024 validation.
pub fn wrap_content_key(
    public_key: &[u8],
    encapsulation_seed: &[u8],
    content_key: &[u8],
    associated_data: &[u8],
) -> Result<ContentKeyWrap, CoreError> {
    if content_key.len() != CONTENT_KEY_BYTES {
        return Err(CoreError::InvalidArgument(format!(
            "content key must be {CONTENT_KEY_BYTES} bytes"
        )));
    }
    let (kem_ciphertext, shared_secret) = ml_kem1024_encapsulate(public_key, encapsulation_seed)?;
    let shared_secret = Zeroizing::new(shared_secret);
    let wrapping_key = derive_wrapping_key(&shared_secret, associated_data)?;
    let wrapped_key = aes_256_gcm_seal(
        wrapping_key.as_slice(),
        kem_wrap_iv(&kem_ciphertext)?,
        content_key,
        associated_data,
    )?;
    Ok(ContentKeyWrap {
        kem_ciphertext,
        wrapped_key,
    })
}

/// Opens a content-key wrap with the secret key it was sealed to.
///
/// Returns `Ok(None)` when the wrap does not authenticate under `secret_key`
/// and `associated_data`.
///
/// # Errors
///
/// Returns [`CoreError::InvalidArgument`] if `wrapped_key` is not 48 bytes,
/// or if `secret_key` or `kem_ciphertext` fails ML-KEM-1024 validation.
pub fn unwrap_content_key(
    secret_key: &[u8],
    kem_ciphertext: &[u8],
    wrapped_key: &[u8],
    associated_data: &[u8],
) -> Result<Option<Zeroizing<Vec<u8>>>, CoreError> {
    if wrapped_key.len() != WRAPPED_CONTENT_KEY_BYTES {
        return Err(CoreError::InvalidArgument(format!(
            "wrapped content key must be {WRAPPED_CONTENT_KEY_BYTES} bytes"
        )));
    }
    let shared_secret = Zeroizing::new(ml_kem1024_decapsulate(kem_ciphertext, secret_key)?);
    let wrapping_key = derive_wrapping_key(&shared_secret, associated_data)?;
    aes_256_gcm_open(
        wrapping_key.as_slice(),
        kem_wrap_iv(kem_ciphertext)?,
        wrapped_key,
        associated_data,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::encode_lower_hex;
    use crate::envelope::dek::{DekRecipient, UnwrapDekError, WrappedDekRef, unwrap_dek, wrap_dek};
    use crate::envelope::testing::{pattern, unhex};
    use crate::hash::sha256_bytes;
    use crate::pqc::ml_kem1024_keygen;

    /// The canonical associated data the previous TypeScript built for this
    /// vector's binding.
    const ASSOCIATED_DATA: &str = "{\"domain\":\"tearleads.content-key-kem-wrap.aad\",\
        \"payload\":{\"containerId\":\"container-vector\",\
        \"containerKeyEpochId\":\"tearleads.container-kek.v1.sha256:vector\",\
        \"containerKeyPublicKeyFingerprint\":\
        \"c4560ca0843e3ea6efa429c10fa3da24f760d0243dffa0a5db6bfb00ec7743e2\",\
        \"contentKeyEpoch\":7,\"objectId\":\"document-vector \\\"quoted\\\" \u{e9}\",\
        \"suite\":\"tearleads.document.content-key-wrap.ml-kem-1024-aes-256-gcm-container-kek\",\
        \"version\":1}}";

    struct Fixture {
        public_key: Vec<u8>,
        secret_key: Vec<u8>,
        content_key: Vec<u8>,
        wrap: ContentKeyWrap,
    }

    fn fixture() -> Fixture {
        // The ML-KEM-1024 seed the previous TypeScript derived from the
        // container KEK `(i * 11 + 8) mod 256` and "container-vector".
        let (public_key, secret_key) = ml_kem1024_keygen(&unhex(
            "f8fb1a8f69ab8b7a8e36befd8f0d148aade05033762d133aa6a7cd7d7e91ea36\
             c8e962112a8fcdbbb347f1f14883debc17a58a61eaf2a5798852647c4661db2a",
        ))
        .unwrap();
        let content_key = pattern(32, 3, 42);
        let wrap = wrap_content_key(
            &public_key,
            &pattern(32, 5, 9),
            &content_key,
            ASSOCIATED_DATA.as_bytes(),
        )
        .unwrap();
        Fixture {
            public_key,
            secret_key,
            content_key,
            wrap,
        }
    }

    fn open(fx: &Fixture, wrap: &ContentKeyWrap, aad: &[u8]) -> Option<Vec<u8>> {
        unwrap_content_key(&fx.secret_key, &wrap.kem_ciphertext, &wrap.wrapped_key, aad)
            .unwrap()
            .map(|key| key.to_vec())
    }

    #[test]
    fn wrap_matches_the_webcrypto_wrap_it_replaced() {
        // WebCrypto HKDF-SHA-256 and AES-GCM over `mlKem1024Encapsulate`, for
        // the same public key, content key, seed, and associated data.
        let fx = fixture();
        assert_eq!(
            encode_lower_hex(&sha256_bytes(&fx.public_key)),
            "c4560ca0843e3ea6efa429c10fa3da24f760d0243dffa0a5db6bfb00ec7743e2"
        );
        assert_eq!(
            encode_lower_hex(&sha256_bytes(&fx.wrap.kem_ciphertext)),
            "bb22376fbceb2010433df75c644f1f311e300872bf0cd1d879f5a1eac1fb3c71"
        );
        assert_eq!(
            fx.wrap.wrapped_key,
            unhex(
                "ab83e35d929fb790bdecb788cde9bbef0ae6035186d5ddf024db13aad6608258\
                 5df358f8e938994d33f63981777eb10c"
            )
        );
        assert_eq!(
            open(&fx, &fx.wrap, ASSOCIATED_DATA.as_bytes()),
            Some(fx.content_key.clone())
        );
    }

    #[test]
    fn unwrap_refuses_other_associated_data_and_tampered_wraps() {
        let fx = fixture();
        let aad = ASSOCIATED_DATA.as_bytes();
        // Another epoch, an empty binding, and a truncated one.
        let other_epoch = ASSOCIATED_DATA.replace("\"contentKeyEpoch\":7", "\"contentKeyEpoch\":8");
        assert_eq!(open(&fx, &fx.wrap, other_epoch.as_bytes()), None);
        assert_eq!(open(&fx, &fx.wrap, &[]), None);
        assert_eq!(open(&fx, &fx.wrap, &aad[..aad.len() - 1]), None);

        for index in [0, WRAPPED_CONTENT_KEY_BYTES - 1] {
            let mut tampered = fx.wrap.clone();
            tampered.wrapped_key[index] ^= 0x01;
            assert_eq!(open(&fx, &tampered, aad), None);
        }
        for index in [0, 12, fx.wrap.kem_ciphertext.len() - 1] {
            let mut tampered = fx.wrap.clone();
            tampered.kem_ciphertext[index] ^= 0x01;
            assert_eq!(open(&fx, &tampered, aad), None);
        }
        let (_, other_secret_key) = ml_kem1024_keygen(&pattern(64, 1, 0)).unwrap();
        assert_eq!(
            unwrap_content_key(
                &other_secret_key,
                &fx.wrap.kem_ciphertext,
                &fx.wrap.wrapped_key,
                aad
            )
            .unwrap(),
            None
        );
    }

    #[test]
    fn rejects_malformed_keys_wraps_and_seeds() {
        let fx = fixture();
        let seed = pattern(32, 5, 9);
        let invalid = |result: Result<(), CoreError>, message: &str| {
            assert!(matches!(
                result,
                Err(CoreError::InvalidArgument(found)) if found.starts_with(message)
            ));
        };
        for length in [0, 31, 33] {
            invalid(
                wrap_content_key(&fx.public_key, &seed, &vec![7; length], &[]).map(|_| ()),
                "content key must be 32 bytes",
            );
        }
        invalid(
            wrap_content_key(&fx.public_key[1..], &seed, &fx.content_key, &[]).map(|_| ()),
            "ML-KEM-1024 public key must be 1568 bytes",
        );
        invalid(
            wrap_content_key(&fx.public_key, &seed[1..], &fx.content_key, &[]).map(|_| ()),
            "ML-KEM-1024 encapsulation seed must be 32 bytes",
        );
        for length in [0, 47, 49] {
            invalid(
                unwrap_content_key(
                    &fx.secret_key,
                    &fx.wrap.kem_ciphertext,
                    &vec![0; length],
                    &[],
                )
                .map(|_| ()),
                "wrapped content key must be 48 bytes",
            );
        }
        invalid(
            unwrap_content_key(
                &fx.secret_key,
                &fx.wrap.kem_ciphertext[1..],
                &fx.wrap.wrapped_key,
                &[],
            )
            .map(|_| ()),
            "ML-KEM-1024 ciphertext must be 1568 bytes",
        );
        invalid(
            unwrap_content_key(
                &fx.secret_key[1..],
                &fx.wrap.kem_ciphertext,
                &fx.wrap.wrapped_key,
                &[],
            )
            .map(|_| ()),
            "ML-KEM-1024 secret key must be 3168 bytes",
        );
    }

    #[test]
    fn content_key_wraps_and_recipient_wraps_do_not_open_each_other() {
        // Both are sealed to the same key pair; only the HKDF step differs.
        let fx = fixture();
        let seed = pattern(32, 5, 9);
        let recipient_wrap = wrap_dek(
            &fx.content_key,
            &[DekRecipient {
                public_key: &fx.public_key,
                encapsulation_seed: &seed,
            }],
        )
        .unwrap()
        .remove(0);
        assert_eq!(recipient_wrap.kem_ciphertext, fx.wrap.kem_ciphertext);
        assert_ne!(recipient_wrap.wrapped_key, fx.wrap.wrapped_key);
        assert_eq!(
            unwrap_content_key(
                &fx.secret_key,
                &recipient_wrap.kem_ciphertext,
                &recipient_wrap.wrapped_key,
                &[]
            )
            .unwrap(),
            None
        );
        assert_eq!(
            unwrap_dek(
                [WrappedDekRef {
                    key_fingerprint: &recipient_wrap.key_fingerprint,
                    kem_ciphertext: &fx.wrap.kem_ciphertext,
                    wrapped_key: &fx.wrap.wrapped_key,
                }],
                &fx.secret_key
            )
            .err(),
            Some(UnwrapDekError::AuthenticationFailed)
        );
    }
}
