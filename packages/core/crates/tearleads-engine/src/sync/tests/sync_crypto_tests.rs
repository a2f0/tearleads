#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::pqc::{ml_dsa87_keygen, ml_dsa87_verify};
use zeroize::Zeroizing;

use crate::blobs::PureRustBulkCrypto;
use crate::sync::crypto::{
    SealedUserKeyringWire, USER_KEYRING_SEAL_SUITE, auth_challenge_signing_bytes,
    compute_user_encryption_key_fingerprint, derive_user_encryption_key_pair,
    derive_user_keyring_seal_key, open_user_keyring, seal_user_keyring, sign_auth_challenge,
    two_factor_enable_signing_bytes, two_factor_setup_signing_bytes,
};
use crate::sync::crypto_kek::{
    CONTAINER_KEK_KEYRING_SEAL_SUITE, ContainerKekKeyringWire, compute_container_kek_material_id,
    derive_container_kek_wrapping_key_pair, open_container_kek_keyring,
    unwrap_container_kek_parent_wrap, wrap_container_kek_for_parent,
};
use crate::sync::crypto_records::{
    DocumentUpdateRecordMeta, decrypt_document_loro_update, derive_document_content_key_commitment,
    document_content_record_aad, encrypt_document_loro_update_with_iv,
};
use crate::sync::hex_lower;
use crate::test_support::TestRng;

// Ground-truth TypeScript KAT vectors captured from `@tearleads/crypto`
// (`authChallengeSigningBytes`, `sealUserKeyring`, `sealContainerKekKeyring`,
// `computeContainerKekMaterialId`, `deriveDocumentContentKeyCommitment`,
// `encodeBlobEnvelopeV2Header`) and `@tearleads/client-sdk`
// (`contentRecordKeys.ts`, `contentRecordAdditionalData.ts`, `blobRecordCrypto.ts`).
const TS_AUTH_MSG: &str = r#"{"domain":"tearleads.auth.challenge.v2","payload":{"apiOrigin":"https://api.tearleads.test:8443","challenge":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","fingerprint":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}"#;
const TS_TF_SETUP_MSG: &str = r#"{"domain":"tearleads.auth.two-factor-setup.v1","payload":{"apiOrigin":"https://api.tearleads.test","challenge":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","fingerprint":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}"#;
const TS_TF_ENABLE_MSG: &str = r#"{"domain":"tearleads.auth.two-factor-enable.v1","payload":{"apiOrigin":"https://api.tearleads.test","fingerprint":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","setupChallenge":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}}"#;
const TS_USER_FP_1: &str = "cf2a10b11dae62cfd74df24c89c8be3eb4d404652b93a969c3397a1cc432cd35";
const TS_USER_SEAL_KEY_2: &str = "d4c86d284b3adc7aa80be85df7f19e12e6b103357c6ba7bf4c3f6f3cae9fd569";
const TS_USER_KR_FP_2: &str = "6be12afc66ab4dbf7268a09ece7cdf280901358f005f7b7d8d9d60bf2fe79d19";
const TS_USER_KR_IV: &str = "poIVNDvzEqhI/AKn";
const TS_USER_KR_SEALED: &str = "yEjpQeCaI+FMpB01zypfFwf1rXwwr7WXziJM5GBk58nJkoFGl4yIm+MnK9h3CjRI0SWgJuvbf0jMxa1VQFo5mqhIsXJUjKGaplECT6B+GpC9qeFzHF27Dw==";
const TS_KEK_EPOCH_ID_1: &str = "tearleads.container-kek.v2.sha256:bcf9a8460c9567185ed0690f9884235d192c06f83436143c719932ac3327af04";
const TS_KEK_EPOCH_ID_2: &str = "tearleads.container-kek.v2.sha256:a03fb67604f91350d05d6a34ac6f46317744c31f83bc70a44deba28a53dc5096";
const TS_KEK_KR_IV: &str = "1x+3BFO2Anr+Vxqw";
const TS_KEK_KR_SEALED: &str = "wcQDGZsTduC5r1uTxkNGHuhGR093XjtS7zqDyoiv0belHhx0F5P91QTwQYa3k5uOm7zahxK3DAi2CWob331l1KBHfzEfPc67lK2KSDFjojEvgf5791TDyw==";
const TS_DOC_COMMITMENT: &str = "064f67e1884df1e16b762df4d75181effdf03a61fe37a1d8d7b97827b7c94f34";
const TS_DOC_AAD: &str = r#"{"domain":"tearleads.document.content-record-aad","payload":{"contentKeyEpoch":3,"contentRecordId":"upd-kat-1","encryptionSuite":"aes-256-gcm-hkdf-sha256-record-key","metadataHash":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc","nonceDomainHash":"dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd","objectId":"doc-kat-1","objectKind":"document","organizationId":"org-kat-1","version":1}}"#;

#[test]
fn auth_challenge_and_two_factor_signing_bytes_match_typescript_and_verify_ml_dsa_87() {
    let fp = "a".repeat(64);
    let ch = "b".repeat(64);
    assert_eq!(
        String::from_utf8(
            auth_challenge_signing_bytes("https://api.tearleads.test:8443", &ch, &fp).unwrap()
        )
        .unwrap(),
        TS_AUTH_MSG
    );
    assert_eq!(
        String::from_utf8(
            two_factor_setup_signing_bytes("https://api.tearleads.test", &ch, &fp).unwrap()
        )
        .unwrap(),
        TS_TF_SETUP_MSG
    );
    assert_eq!(
        String::from_utf8(
            two_factor_enable_signing_bytes("https://api.tearleads.test", &fp, &ch).unwrap()
        )
        .unwrap(),
        TS_TF_ENABLE_MSG
    );

    let (pk, sk) = ml_dsa87_keygen(&[0x19_u8; 32]).unwrap();
    let mut rng = TestRng(7);
    let sig_b64 =
        sign_auth_challenge("https://api.tearleads.test:8443", &ch, &fp, &sk, &mut rng).unwrap();
    let sig = decode_canonical_base64(&sig_b64).unwrap();
    assert!(ml_dsa87_verify(&sig, TS_AUTH_MSG.as_bytes(), &pk, &[]));
    // Wrong origin must fail signature verification.
    let wrong_origin =
        auth_challenge_signing_bytes("https://evil.tearleads.test", &ch, &fp).unwrap();
    assert!(!ml_dsa87_verify(&sig, &wrong_origin, &pk, &[]));
}

#[test]
fn user_key_epoch_and_sealed_user_keyring_match_typescript_kat() {
    let secret1 = [0x11_u8; 32];
    let secret2 = [0x22_u8; 32];
    let pair1 = derive_user_encryption_key_pair(&secret1).unwrap();
    assert_eq!(pair1.public_key.len(), 1568);
    assert_eq!(
        compute_user_encryption_key_fingerprint(&secret1).unwrap(),
        TS_USER_FP_1
    );
    assert_eq!(
        hex_lower(&*derive_user_keyring_seal_key(&secret2).unwrap()),
        TS_USER_SEAL_KEY_2
    );
    assert_eq!(
        compute_user_encryption_key_fingerprint(&secret2).unwrap(),
        TS_USER_KR_FP_2
    );

    // Decrypt the REAL TypeScript-sealed user keyring.
    let crypto = PureRustBulkCrypto;
    let ts_kr = SealedUserKeyringWire {
        version: 1,
        sealing_suite: USER_KEYRING_SEAL_SUITE.to_owned(),
        user_id: "11111111-1111-4111-8111-111111111111".to_owned(),
        key_epoch: 2,
        user_encryption_key_fingerprint: TS_USER_KR_FP_2.to_owned(),
        iv: TS_USER_KR_IV.to_owned(),
        sealed: TS_USER_KR_SEALED.to_owned(),
    };
    let opened = open_user_keyring(&crypto, &ts_kr, &secret2).unwrap();
    assert_eq!(opened.len(), 1);
    assert_eq!(opened[0].key_epoch, 1);
    assert_eq!(opened[0].user_encryption_key_fingerprint, TS_USER_FP_1);
    assert_eq!(*opened[0].secret, secret1);

    // Seal & reopen in Rust with 2 predecessors, and refuse secret reuse.
    let secret3 = [0x23_u8; 32];
    let mut rng = TestRng(3);
    let sealed = seal_user_keyring(
        &crypto,
        &mut rng,
        "11111111-1111-4111-8111-111111111111",
        &secret3,
        &[secret1, secret2].map(Zeroizing::new),
    )
    .unwrap();
    let reopened = open_user_keyring(&crypto, &sealed, &secret3).unwrap();
    assert_eq!(reopened.len(), 2);
    assert_eq!(*reopened[0].secret, secret1);
    assert_eq!(*reopened[1].secret, secret2);
    assert!(
        seal_user_keyring(
            &crypto,
            &mut rng,
            "11111111-1111-4111-8111-111111111111",
            &secret2,
            &[Zeroizing::new(secret2)],
        )
        .is_err()
    );
}

#[test]
fn container_kek_wrapping_and_keyring_match_typescript_kat() {
    let kek1 = [0x33_u8; 32];
    let kek2 = [0x44_u8; 32];
    let pair1 = derive_container_kek_wrapping_key_pair("ctr-kat-1", &kek1).unwrap();
    assert_eq!(pair1.public_key.len(), 1568);
    assert_eq!(
        compute_container_kek_material_id("ctr-kat-1", 1, &kek1).unwrap(),
        TS_KEK_EPOCH_ID_1
    );
    assert_eq!(
        compute_container_kek_material_id("ctr-kat-1", 2, &kek2).unwrap(),
        TS_KEK_EPOCH_ID_2
    );

    // Decrypt the REAL TypeScript-sealed container KEK keyring.
    let crypto = PureRustBulkCrypto;
    let ts_kek_kr = ContainerKekKeyringWire {
        version: 1,
        sealing_suite: CONTAINER_KEK_KEYRING_SEAL_SUITE.to_owned(),
        container_id: "ctr-kat-1".to_owned(),
        container_key_epoch_id: TS_KEK_EPOCH_ID_2.to_owned(),
        iv: TS_KEK_KR_IV.to_owned(),
        sealed: TS_KEK_KR_SEALED.to_owned(),
    };
    let opened = open_container_kek_keyring(&crypto, &ts_kek_kr, 2, &kek2).unwrap();
    assert_eq!(opened.len(), 1);
    assert_eq!(opened[0].epoch, 1);
    assert_eq!(opened[0].name, TS_KEK_EPOCH_ID_1);
    assert_eq!(*opened[0].key, kek1);

    // Tamper / wrong-key checks on container KEK keyring.
    assert!(open_container_kek_keyring(&crypto, &ts_kek_kr, 2, &[0x99_u8; 32]).is_err());
    let wrong_epoch_id = ContainerKekKeyringWire {
        container_key_epoch_id: TS_KEK_EPOCH_ID_1.to_owned(),
        ..ts_kek_kr.clone()
    };
    assert!(open_container_kek_keyring(&crypto, &wrong_epoch_id, 2, &kek2).is_err());
    let bad_sealed = ContainerKekKeyringWire {
        iv: encode_canonical_base64(&[0xaa_u8; 12]),
        ..ts_kek_kr
    };
    assert!(open_container_kek_keyring(&crypto, &bad_sealed, 2, &kek2).is_err());

    // Parent KEK wrap/unwrap round-trip.
    let child_kek = [0x66_u8; 32];
    let mut rng = TestRng(5);
    let (kem_b64, wrap_b64) =
        wrap_container_kek_for_parent(&mut rng, "ctr-kat-1", &kek2, &child_kek).unwrap();
    let unwrapped =
        unwrap_container_kek_parent_wrap("ctr-kat-1", &kek2, &kem_b64, &wrap_b64).unwrap();
    assert_eq!(*unwrapped, child_kek);
}

#[test]
fn document_record_crypto_matches_typescript_kat() {
    let dek = [0x55_u8; 32];
    assert_eq!(
        derive_document_content_key_commitment("doc-kat-1", 3, &dek).unwrap(),
        TS_DOC_COMMITMENT
    );
    let aad = document_content_record_aad(
        "org-kat-1",
        "doc-kat-1",
        3,
        "upd-kat-1",
        &"c".repeat(64),
        &"d".repeat(64),
    )
    .unwrap();
    assert_eq!(String::from_utf8(aad).unwrap(), TS_DOC_AAD);

    let crypto = PureRustBulkCrypto;
    // Full TS KAT over UUIDv4 update_id: asserts plaintextHash, metadataHash,
    // nonceDomainHash, ciphertextHash, and canonical encryptedData envelope bit-for-bit!
    let meta = DocumentUpdateRecordMeta {
        organization_id: "org-kat-1",
        document_id: "doc-kat-1",
        content_key_epoch: 3,
        update_id: "33333333-3333-4333-8333-333333333333",
        partial_start_vv: "AA==",
        partial_end_vv: "AQ==",
        dependency_vv: "AA==",
    };
    let encrypted = encrypt_document_loro_update_with_iv(
        &crypto,
        &dek,
        &meta,
        b"loro-update-kat-payload",
        &[0x77_u8; 12],
    )
    .unwrap();
    assert_eq!(
        encrypted.plaintext_hash,
        "2041a564f4d4b99f0b88ea969971cb2c34f57c97d3de95a3565f48b69f43ab88"
    );
    assert_eq!(
        encrypted.nonce_domain_hash,
        "f1f5f4679aa68ade699e5fb3d2ee70c05da9e50ab2b459dc8f8b5c1276f2c2ed"
    );
    assert_eq!(
        encrypted.metadata_hash,
        "7168631c3939b943fed2f6d503be5475917b0984ad6dd2598944ba1a4cff37cb"
    );
    assert_eq!(
        encrypted.ciphertext_hash,
        "9ce13ca0abcd1d4653d5dc9bfa4f11ae8b09f59d5a7c45344b50bc5965be427e"
    );
    assert_eq!(
        encrypted.encrypted_data,
        r#"{"ciphertext":"4GfS8UT5nAq0Z2g+flHjMQTXtB/6JHNgdmvVWkJD3GE/3lMaZyu6","contentKeyCommitment":"064f67e1884df1e16b762df4d75181effdf03a61fe37a1d8d7b97827b7c94f34","contentKeyEpoch":3,"contentRecordId":"33333333-3333-4333-8333-333333333333","encryptionSuite":"aes-256-gcm-hkdf-sha256-record-key","format":"tearleads.document.loro-update","iv":"d3d3d3d3d3d3d3d3","metadataHash":"7168631c3939b943fed2f6d503be5475917b0984ad6dd2598944ba1a4cff37cb","nonceDomainHash":"f1f5f4679aa68ade699e5fb3d2ee70c05da9e50ab2b459dc8f8b5c1276f2c2ed","version":1}"#
    );
    let decrypted = decrypt_document_loro_update(
        &crypto,
        &dek,
        &meta,
        &encrypted.plaintext_hash,
        &encrypted.encrypted_data,
    )
    .unwrap();
    assert_eq!(decrypted.as_slice(), b"loro-update-kat-payload");
    assert_document_record_tamper_refusals(&dek, &meta, &encrypted);
}

fn assert_document_record_tamper_refusals(
    dek: &[u8; 32],
    meta: &DocumentUpdateRecordMeta<'_>,
    encrypted: &crate::sync::crypto_records::EncryptedDocumentUpdate,
) {
    let crypto = PureRustBulkCrypto;
    assert!(
        decrypt_document_loro_update(
            &crypto,
            &[0x56_u8; 32],
            meta,
            &encrypted.plaintext_hash,
            &encrypted.encrypted_data,
        )
        .is_err()
    );
    assert!(
        decrypt_document_loro_update(
            &crypto,
            dek,
            meta,
            &"0".repeat(64),
            &encrypted.encrypted_data,
        )
        .is_err()
    );
    let wrong_id_meta = DocumentUpdateRecordMeta {
        update_id: "upd-kat-other",
        ..*meta
    };
    assert!(
        decrypt_document_loro_update(
            &crypto,
            dek,
            &wrong_id_meta,
            &encrypted.plaintext_hash,
            &encrypted.encrypted_data,
        )
        .is_err()
    );
    let wrong_epoch_meta = DocumentUpdateRecordMeta {
        content_key_epoch: 4,
        ..*meta
    };
    assert!(
        decrypt_document_loro_update(
            &crypto,
            dek,
            &wrong_epoch_meta,
            &encrypted.plaintext_hash,
            &encrypted.encrypted_data,
        )
        .is_err()
    );
}
