//! AES-256-GCM with a 96-bit IV and the 128-bit tag appended to the ciphertext.

use aes_gcm::aead::AeadInOut as _;
use aes_gcm::{Aes256Gcm, KeyInit as _, Nonce, Tag};
use zeroize::Zeroizing;

use crate::CoreError;

/// AES-256 key size in bytes.
pub const AES_256_KEY_BYTES: usize = 32;
/// AES-GCM IV size in bytes.
pub const AES_GCM_IV_BYTES: usize = 12;
/// AES-GCM authentication tag size in bytes.
pub const AES_GCM_TAG_BYTES: usize = 16;

type Iv = Nonce<aes_gcm::aead::consts::U12>;

fn cipher_for(key: &[u8]) -> Result<Aes256Gcm, CoreError> {
    Aes256Gcm::new_from_slice(key).map_err(|_| {
        CoreError::InvalidArgument(format!(
            "AES-256-GCM requires a {AES_256_KEY_BYTES}-byte key"
        ))
    })
}

fn iv_for(iv: &[u8]) -> Result<&Iv, CoreError> {
    <&Iv>::try_from(iv).map_err(|_| {
        CoreError::InvalidArgument(format!("AES-GCM IV must be {AES_GCM_IV_BYTES} bytes"))
    })
}

/// Encrypts `plaintext` and returns the ciphertext followed by its tag.
///
/// # Errors
///
/// Returns [`CoreError::InvalidArgument`] if `key` is not 32 bytes, `iv` is
/// not 12 bytes, or an input exceeds the AES-GCM length limits.
pub fn aes_256_gcm_seal(
    key: &[u8],
    iv: &[u8],
    plaintext: &[u8],
    additional_data: &[u8],
) -> Result<Vec<u8>, CoreError> {
    let cipher = cipher_for(key)?;
    let iv = iv_for(iv)?;
    let mut sealed = Zeroizing::new(Vec::with_capacity(
        plaintext.len().saturating_add(AES_GCM_TAG_BYTES),
    ));
    sealed.extend_from_slice(plaintext);
    let tag = cipher
        .encrypt_inout_detached(iv, additional_data, sealed.as_mut_slice().into())
        .map_err(|_| CoreError::InvalidArgument("AES-GCM input is too long".to_owned()))?;
    sealed.extend_from_slice(&tag);
    Ok(core::mem::take(&mut *sealed))
}

/// Decrypts a ciphertext that ends with its tag.
///
/// Returns `Ok(None)` when the tag does not authenticate the ciphertext and
/// additional data under `key` and `iv`.
///
/// # Errors
///
/// Returns [`CoreError::InvalidArgument`] if `key` is not 32 bytes, `iv` is
/// not 12 bytes, or `ciphertext` is shorter than a tag.
pub fn aes_256_gcm_open(
    key: &[u8],
    iv: &[u8],
    ciphertext: &[u8],
    additional_data: &[u8],
) -> Result<Option<Zeroizing<Vec<u8>>>, CoreError> {
    let cipher = cipher_for(key)?;
    let iv = iv_for(iv)?;
    let Some((body, tag)) = ciphertext
        .len()
        .checked_sub(AES_GCM_TAG_BYTES)
        .and_then(|body_len| ciphertext.split_at_checked(body_len))
    else {
        return Err(CoreError::InvalidArgument(
            "AES-GCM ciphertext is too short".to_owned(),
        ));
    };
    let Ok(tag) = <&Tag>::try_from(tag) else {
        return Err(CoreError::InvalidArgument(
            "AES-GCM ciphertext is too short".to_owned(),
        ));
    };
    let mut opened = Zeroizing::new(body.to_vec());
    Ok(cipher
        .decrypt_inout_detached(iv, additional_data, opened.as_mut_slice().into(), tag)
        .is_ok()
        .then_some(opened))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::encode_lower_hex;
    use crate::envelope::testing::{pattern, unhex};

    const KEY: &str = "feffe9928665731c6d6a8f9467308308feffe9928665731c6d6a8f9467308308";
    const IV: &str = "cafebabefacedbaddecaf888";
    const PLAINTEXT: &str = "d9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a72\
                             1c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b391aafd255";
    const AAD: &str = "feedfacedeadbeeffeedfacedeadbeefabaddad2";

    /// AES-256 test cases 13 to 16 (the 96-bit IV cases) of "The Galois/Counter
    /// Mode of Operation (GCM)" by D. `McGrew` and J. Viega: key, IV, plaintext,
    /// additional data, then ciphertext followed by tag.
    const GCM_SPEC_VECTORS: [[&str; 5]; 4] = [
        [
            "0000000000000000000000000000000000000000000000000000000000000000",
            "000000000000000000000000",
            "",
            "",
            "530f8afbc74536b9a963b4f1c4cb738b",
        ],
        [
            "0000000000000000000000000000000000000000000000000000000000000000",
            "000000000000000000000000",
            "00000000000000000000000000000000",
            "",
            "cea7403d4d606b6e074ec5d3baf39d18d0d1c8a799996bf0265b98b5d48ab919",
        ],
        [
            KEY,
            IV,
            PLAINTEXT,
            "",
            "522dc1f099567d07f47f37a32a84427d643a8cdcbfe5c0c97598a2bd2555d1aa\
             8cb08e48590dbb3da7b08b1056828838c5f61e6393ba7a0abcc9f662898015ad\
             b094dac5d93471bdec1a502270e3cc6c",
        ],
        [
            KEY,
            IV,
            "d9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a72\
             1c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b39",
            AAD,
            "522dc1f099567d07f47f37a32a84427d643a8cdcbfe5c0c97598a2bd2555d1aa\
             8cb08e48590dbb3da7b08b1056828838c5f61e6393ba7a0abcc9f662\
             76fc6ece0f4e1768cddf8853bb2d551b",
        ],
    ];

    #[test]
    fn seals_and_opens_the_gcm_specification_vectors() {
        for [key, iv, plaintext, aad, sealed] in GCM_SPEC_VECTORS {
            let (key, iv, plaintext, aad) = (unhex(key), unhex(iv), unhex(plaintext), unhex(aad));
            let ciphertext = aes_256_gcm_seal(&key, &iv, &plaintext, &aad).unwrap();
            assert_eq!(encode_lower_hex(&ciphertext), sealed);
            let opened = aes_256_gcm_open(&key, &iv, &ciphertext, &aad).unwrap();
            assert_eq!(opened.unwrap().as_slice(), plaintext.as_slice());
        }
    }

    #[test]
    fn opens_a_ciphertext_sealed_by_webcrypto() {
        // Sealed by the WebCrypto implementation this module replaced.
        let key = pattern(32, 13, 1);
        let iv = pattern(12, 7, 3);
        let sealed = unhex(
            "09a6c7aca973f4724101af88e6996b0ba59a33800714a9002996d852579534449755f5bde37a2f147bd7",
        );
        let opened = aes_256_gcm_open(&key, &iv, &sealed, b"aad").unwrap();
        assert_eq!(opened.unwrap().as_slice(), b"tearleads symmetric vector");
        assert_eq!(
            aes_256_gcm_seal(&key, &iv, b"tearleads symmetric vector", b"aad").unwrap(),
            sealed
        );
    }

    #[test]
    fn refuses_a_tampered_tag_iv_additional_data_ciphertext_or_key() {
        let (key, iv, aad) = (unhex(KEY), unhex(IV), unhex(AAD));
        let sealed = aes_256_gcm_seal(&key, &iv, &unhex(PLAINTEXT), &aad).unwrap();
        let open = |key: &[u8], iv: &[u8], sealed: &[u8], aad: &[u8]| {
            aes_256_gcm_open(key, iv, sealed, aad).unwrap()
        };
        assert!(open(&key, &iv, &sealed, &aad).is_some());

        let flip = |bytes: &[u8], index: usize| {
            let mut flipped = bytes.to_vec();
            flipped[index] ^= 0x01;
            flipped
        };
        // Every tag byte and the first and last ciphertext bytes.
        for index in (sealed.len() - AES_GCM_TAG_BYTES..sealed.len()).chain([0, 63]) {
            assert!(open(&key, &iv, &flip(&sealed, index), &aad).is_none());
        }
        assert!(open(&key, &flip(&iv, 11), &sealed, &aad).is_none());
        assert!(open(&key, &iv, &sealed, &flip(&aad, 0)).is_none());
        assert!(open(&key, &iv, &sealed, &[]).is_none());
        assert!(open(&flip(&key, 31), &iv, &sealed, &aad).is_none());
        // Dropping a ciphertext byte or a tag byte leaves 16 trailing bytes
        // that are no longer the tag.
        assert!(open(&key, &iv, &sealed[1..], &aad).is_none());
        assert!(open(&key, &iv, &sealed[..sealed.len() - 1], &aad).is_none());
    }

    #[test]
    fn rejects_malformed_keys_ivs_and_truncated_ciphertexts() {
        let (key, iv) = (unhex(KEY), unhex(IV));
        let invalid = |result: Result<_, CoreError>, message: &str| {
            assert_eq!(
                result.err(),
                Some(CoreError::InvalidArgument(message.to_owned()))
            );
        };
        for bad_key in [&key[..31], &[key.as_slice(), &[0]].concat(), &[]] {
            invalid(
                aes_256_gcm_seal(bad_key, &iv, b"x", &[]).map(|_| ()),
                "AES-256-GCM requires a 32-byte key",
            );
            invalid(
                aes_256_gcm_open(bad_key, &iv, &[0; 16], &[]).map(|_| ()),
                "AES-256-GCM requires a 32-byte key",
            );
        }
        for bad_iv in [&iv[..11], &[iv.as_slice(), &[0]].concat(), &[]] {
            invalid(
                aes_256_gcm_seal(&key, bad_iv, b"x", &[]).map(|_| ()),
                "AES-GCM IV must be 12 bytes",
            );
            invalid(
                aes_256_gcm_open(&key, bad_iv, &[0; 16], &[]).map(|_| ()),
                "AES-GCM IV must be 12 bytes",
            );
        }
        for length in [0, 1, AES_GCM_TAG_BYTES - 1] {
            invalid(
                aes_256_gcm_open(&key, &iv, &vec![0; length], &[]).map(|_| ()),
                "AES-GCM ciphertext is too short",
            );
        }
    }
}
