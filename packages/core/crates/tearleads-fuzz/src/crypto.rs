//! Property, tamper-rejection, and port-contract parity fuzz harnesses for
//! AES-256-GCM, native `.tbu` chunk AEAD, BIP-39 identity seed phrases, and
//! ML-KEM envelopes.

use tearleads_client::backup::header::{
    BACKUP_IV_BYTES, BACKUP_SALT_BYTES, build_backup_chunk_aad, derive_backup_chunk_iv,
    encode_backup_chunk_header, encode_backup_file_header,
};
use tearleads_client::ports::BulkCryptoPort as _;
use tearleads_core::envelope::aead::{aes_256_gcm_open, aes_256_gcm_seal};
use tearleads_core::envelope::content_key::unwrap_content_key;
use tearleads_core::envelope::dek::{WrappedDekRef, unwrap_dek};
use tearleads_core::identity::{
    SEED_PHRASE_ENTROPY_BYTES, normalize_seed_phrase, read_seed_phrase, seed_phrase_from_entropy,
    user_identity_bundle_fingerprint,
};
use tearleads_ffi::native_crypto::NativeBulkCrypto;

#[test]
fn fuzz_aead_roundtrip_tamper_and_port_contract_parity() {
    let native = NativeBulkCrypto::new();

    bolero::check!()
        .with_type::<([u8; 32], [u8; 12], Vec<u8>, Vec<u8>, usize, u8)>()
        .for_each(|(key, iv, aad, plaintext, raw_pos, raw_mask)| {
            let mask = if *raw_mask == 0 { 1 } else { *raw_mask };
            let core_sealed = aes_256_gcm_seal(key, iv, plaintext, aad)
                .expect("32-byte key and 12-byte IV must seal");
            let native_sealed = native
                .aes_256_gcm_seal(key, iv, aad, plaintext)
                .expect("native AEAD seal must succeed");

            // Port-contract check: verifies `BulkCryptoPort`'s `(aad, plaintext)`
            // argument order maps identically onto `tearleads-core`'s `(plaintext, aad)`.
            assert_eq!(core_sealed, native_sealed);

            let core_opened = aes_256_gcm_open(key, iv, &core_sealed, aad)
                .expect("valid ciphertext length must not return argument error")
                .expect("authentic ciphertext must open");
            let native_opened = native
                .aes_256_gcm_open(key, iv, aad, &native_sealed)
                .expect("native open must authenticate");
            assert_eq!(core_opened.as_slice(), plaintext.as_slice());
            assert_eq!(native_opened.as_slice(), plaintext.as_slice());

            // Flipping any bit in ciphertext/tag must fail authentication.
            let mut tampered_ct = core_sealed;
            let idx = *raw_pos % tampered_ct.len();
            tampered_ct[idx] ^= mask;
            assert!(
                aes_256_gcm_open(key, iv, &tampered_ct, aad)
                    .unwrap()
                    .is_none()
            );
            assert!(native.aes_256_gcm_open(key, iv, aad, &tampered_ct).is_err());

            // Flipping any bit in IV must fail authentication.
            let mut bad_iv = *iv;
            bad_iv[*raw_pos % bad_iv.len()] ^= mask;
            assert!(
                aes_256_gcm_open(key, &bad_iv, &native_sealed, aad)
                    .unwrap()
                    .is_none()
            );

            // Flipping any bit in non-empty AAD must fail authentication.
            if !aad.is_empty() {
                let mut bad_aad = aad.clone();
                let aad_idx = *raw_pos % bad_aad.len();
                bad_aad[aad_idx] ^= mask;
                assert!(
                    aes_256_gcm_open(key, iv, &native_sealed, &bad_aad)
                        .unwrap()
                        .is_none()
                );
            }
        });
}

#[test]
fn fuzz_backup_chunk_aead_roundtrip_tamper_and_aad_binding() {
    let native = NativeBulkCrypto::new();

    bolero::check!()
        .with_type::<(
            [u8; 32],
            [u8; BACKUP_SALT_BYTES],
            [u8; BACKUP_IV_BYTES],
            u32,
            Vec<u8>,
            usize,
            u8,
        )>()
        .for_each(
            |(key, salt, base_iv, chunk_index, plaintext, raw_pos, raw_mask)| {
                let mask = if *raw_mask == 0 { 1 } else { *raw_mask };
                let file_header =
                    encode_backup_file_header(true, Some(100_000.0), salt, base_iv).unwrap();
                let chunk_header = encode_backup_chunk_header(
                    f64::from(*chunk_index),
                    1,
                    false,
                    f64::from(u32::try_from(plaintext.len()).unwrap_or(0)),
                )
                .unwrap();

                let sealed = native
                    .seal_backup_chunk(
                        key,
                        base_iv,
                        *chunk_index,
                        &file_header,
                        &chunk_header,
                        plaintext,
                    )
                    .expect("valid backup chunk must seal");

                let opened = native
                    .open_backup_chunk(
                        key,
                        base_iv,
                        *chunk_index,
                        &file_header,
                        &chunk_header,
                        &sealed,
                    )
                    .expect("authentic backup chunk must open");
                assert_eq!(opened.as_slice(), plaintext.as_slice());

                // Cross-check against explicit IV derivation + 68-byte AAD assembly + core AEAD.
                let expected_iv = derive_backup_chunk_iv(base_iv, f64::from(*chunk_index)).unwrap();
                let expected_aad = build_backup_chunk_aad(&file_header, &chunk_header).unwrap();
                let core_opened = aes_256_gcm_open(key, &expected_iv, &sealed, &expected_aad)
                    .unwrap()
                    .expect("core AEAD must open native backup chunk");
                assert_eq!(core_opened.as_slice(), plaintext.as_slice());

                // Tampering chunk index, file header AAD, or chunk header AAD must fail.
                assert!(
                    native
                        .open_backup_chunk(
                            key,
                            base_iv,
                            chunk_index.wrapping_add(1),
                            &file_header,
                            &chunk_header,
                            &sealed,
                        )
                        .is_err()
                );

                let mut bad_file_header = file_header;
                bad_file_header[*raw_pos % bad_file_header.len()] ^= mask;
                assert!(
                    native
                        .open_backup_chunk(
                            key,
                            base_iv,
                            *chunk_index,
                            &bad_file_header,
                            &chunk_header,
                            &sealed,
                        )
                        .is_err()
                );

                let mut bad_chunk_header = chunk_header;
                bad_chunk_header[*raw_pos % bad_chunk_header.len()] ^= mask;
                assert!(
                    native
                        .open_backup_chunk(
                            key,
                            base_iv,
                            *chunk_index,
                            &file_header,
                            &bad_chunk_header,
                            &sealed,
                        )
                        .is_err()
                );
            },
        );
}

#[test]
fn fuzz_bip39_seed_phrase_entropy_roundtrip() {
    bolero::check!()
        .with_type::<[u8; SEED_PHRASE_ENTROPY_BYTES]>()
        .for_each(|entropy| {
            let phrase = seed_phrase_from_entropy(entropy)
                .expect("32-byte entropy must encode to a 24-word BIP-39 phrase");
            let decoded = read_seed_phrase(&phrase).expect("encoded phrase must decode cleanly");
            assert_eq!(&*decoded.entropy, entropy);
            assert_eq!(&*decoded.normalized, &*phrase);

            // Uppercasing and extra whitespace must normalize back to the exact entropy.
            let noisy = format!("  {}  ", phrase.to_uppercase().replace(' ', "   \t"));
            let decoded_noisy = read_seed_phrase(&noisy).expect("noisy phrase must still decode");
            assert_eq!(&*decoded_noisy.entropy, entropy);
            assert_eq!(&*decoded_noisy.normalized, &*phrase);
        });
}

pub(crate) fn check_untrusted_seed_phrase_and_envelope(
    input: &(String, Vec<u8>, Vec<u8>, Vec<u8>, Vec<u8>),
) {
    let (text, a, b, c, d) = input;
    let _ = normalize_seed_phrase(text);
    let _ = read_seed_phrase(text);
    let _ = unwrap_content_key(a, b, c, d);
    let _ = unwrap_dek(
        [WrappedDekRef {
            key_fingerprint: text,
            kem_ciphertext: b,
            wrapped_key: c,
        }],
        a,
    );
    let _ = user_identity_bundle_fingerprint(text, text, a, b);
}

#[test]
fn fuzz_untrusted_seed_phrase_and_envelope_inputs() {
    bolero::check!()
        .with_type::<(String, Vec<u8>, Vec<u8>, Vec<u8>, Vec<u8>)>()
        .for_each(check_untrusted_seed_phrase_and_envelope);
}
