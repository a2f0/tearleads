//! Tests of the wrapped keys that the server hands out.

#![allow(clippy::unwrap_used)]

use tearleads_core::envelope::dek::{DekRecipient, wrap_dek};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::ml_kem1024_keygen;

use super::unwrap_base64_dek;
use crate::sync::{SyncError, hex_lower};

#[test]
fn a_wrapped_secret_opens_only_with_its_key_and_a_refusal_names_the_reason() {
    let (public_key, secret_key) = ml_kem1024_keygen(&[1; 64]).unwrap();
    let (_, other_key) = ml_kem1024_keygen(&[2; 64]).unwrap();
    let recipient = DekRecipient {
        public_key: &public_key,
        encapsulation_seed: &[3; 32],
    };
    let wrapped = wrap_dek(&[4; 32], &[recipient]).unwrap().remove(0);
    let fingerprint = hex_lower(&sha256_bytes(&public_key));
    let kem = encode_canonical_base64(&wrapped.kem_ciphertext);
    let key = encode_canonical_base64(&wrapped.wrapped_key);
    let not_base64 = "*".to_owned();
    let open = |kem: &String, key: &String, secret_key: &[u8]| {
        let envelopes = [(&fingerprint, kem, key)].into_iter();
        unwrap_base64_dek(envelopes, secret_key, "unreadable", "unopened")
    };

    assert_eq!(**open(&kem, &key, &secret_key).unwrap(), [4; 32]);
    for (refused, reason) in [
        (
            open(&not_base64, &key, &secret_key),
            "unreadable kemCipherText",
        ),
        (
            open(&kem, &not_base64, &secret_key),
            "unreadable wrappedKey",
        ),
        (open(&kem, &key, &other_key), "unopened: "),
    ] {
        let Err(SyncError::Crypto(text)) = refused else {
            unreachable!("the secret was opened");
        };
        assert!(text.starts_with(reason), "{text}");
    }
}
