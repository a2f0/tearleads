#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::pqc::{ml_dsa87_keygen, ml_dsa87_verify};

use crate::blobs::PureRustBulkCrypto;
use crate::sync::crypto::{
    SealedUserKeyringWire, USER_KEYRING_SEAL_SUITE, auth_challenge_signing_bytes,
    compute_user_encryption_key_fingerprint, derive_user_encryption_key_pair,
    derive_user_keyring_seal_key, open_user_keyring, seal_user_keyring, sign_auth_challenge,
    two_factor_enable_signing_bytes, two_factor_setup_signing_bytes,
};
use crate::sync::crypto_blobs::{
    BLOB_CHUNK_SIZE_BYTES, BlobChunkAadInput, BlobEnvelopeV2Header, blob_content_record_chunk_aad,
    derive_blob_base_iv, derive_blob_chunk_iv, encode_blob_envelope_v2_header, md5_base64,
    md5_bytes,
};
use crate::sync::crypto_dek::{
    DocumentDekPredecessorBridgeInput, open_document_dek_keyring,
    open_document_dek_predecessor_bridge,
};
use crate::sync::crypto_kek::{
    CONTAINER_KEK_KEYRING_SEAL_SUITE, ContainerKekKeyringWire, ContainerKekPredecessorBridgeInput,
    compute_container_kek_material_id, derive_container_kek_wrapping_key_pair,
    open_container_kek_keyring, open_container_kek_predecessor_bridge,
    unwrap_container_kek_parent_wrap, wrap_container_kek_for_parent,
};
use crate::sync::crypto_records::{
    DocumentUpdateRecordMeta, decrypt_document_loro_update, derive_document_content_key_commitment,
    document_content_record_aad, encrypt_document_loro_update_with_iv,
};
use crate::sync::{MAX_SAFE_JS_INTEGER, hex_lower};
use crate::test_support::TestRng;

// Ground-truth TypeScript KAT vectors generated directly by `@tearleads/crypto`
// and `@tearleads/client-sdk` (see gen_sync_crypto_vectors.ts).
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
const TS_DOC_PLAINTEXT_HMAC: &str =
    "0a0954fbb2ae54904d6cdbc0442064eee0d74473b4f7f6ceda27ab5429e670b2";
const TS_BLOB_BASE_IV_HEX: &str = "d67cb207518601951718673f";
const TS_BLOB_CHUNK_IV_5_HEX: &str = "d67cb207518601951718673a";
const TS_BLOB_HEADER_B64: &str = "dGVhcmxlYWRzLmJsb2IuYnl0ZXMudjIAAAGJeyJibG9iSWQiOiJibG9iLWthdC0xIiwiYnl0ZUxlbmd0aCI6MTAyNCwiY2h1bmtDb3VudCI6MSwiY2h1bmtTaXplIjo1MjQyODgwLCJjb250ZW50S2V5RXBvY2giOjEsImNvbnRlbnRSZWNvcmRJZCI6InJlYy1rYXQtMSIsImVuY3J5cHRpb25TdWl0ZSI6ImFlcy0yNTYtZ2NtIiwiZm9ybWF0IjoidGVhcmxlYWRzLmJsb2IuYnl0ZXMiLCJpdiI6IjFueXlCMUdHQVpVWEdHYy8iLCJtZXRhZGF0YUhhc2giOiJmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmIiwibm9uY2VEb21haW5IYXNoIjoiMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMSIsInZlcnNpb24iOjJ9";
const TS_BLOB_AAD: &str = r#"{"domain":"tearleads.blob.content-record-aad","payload":{"blobFormat":"tearleads.blob.bytes","blobFormatVersion":2,"chunkCount":1,"chunkIndex":0,"chunkPlaintextByteLength":1024,"chunkSize":5242880,"contentKeyEpoch":1,"contentRecordId":"rec-kat-1","encryptionSuite":"aes-256-gcm-hkdf-sha256-record-key","metadataHash":"ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff","nonceDomainHash":"1111111111111111111111111111111111111111111111111111111111111111","objectId":"blob-kat-1","objectKind":"blob","organizationId":"org-kat-1","plaintextByteLength":1024,"version":2}}"#;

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
        &[secret1, secret2],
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
            &[secret2],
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
    assert_eq!(opened[0].key_epoch, 1);
    assert_eq!(opened[0].container_key_epoch_id, TS_KEK_EPOCH_ID_1);
    assert_eq!(*opened[0].key_material, kek1);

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
    let meta = DocumentUpdateRecordMeta {
        organization_id: "org-kat-1",
        document_id: "doc-kat-1",
        content_key_epoch: 3,
        update_id: "upd-kat-1",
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
    assert_eq!(encrypted.plaintext_hash, TS_DOC_PLAINTEXT_HMAC);
    let decrypted = decrypt_document_loro_update(
        &crypto,
        &dek,
        &meta,
        &encrypted.plaintext_hash,
        &encrypted.encrypted_data,
    )
    .unwrap();
    assert_eq!(decrypted, b"loro-update-kat-payload");

    // Wrong DEK / wrong plaintextHash must refuse.
    assert!(
        decrypt_document_loro_update(
            &crypto,
            &[0x56_u8; 32],
            &meta,
            &encrypted.plaintext_hash,
            &encrypted.encrypted_data,
        )
        .is_err()
    );
    assert!(
        decrypt_document_loro_update(
            &crypto,
            &dek,
            &meta,
            &"0".repeat(64),
            &encrypted.encrypted_data,
        )
        .is_err()
    );
}

#[test]
fn blob_v2_crypto_and_md5_match_typescript_kat() {
    let base_iv =
        derive_blob_base_iv(BLOB_CHUNK_SIZE_BYTES, &[0x88_u8; 12], &"e".repeat(64)).unwrap();
    assert_eq!(hex_lower(&base_iv), TS_BLOB_BASE_IV_HEX);
    assert_eq!(
        hex_lower(&derive_blob_chunk_iv(&base_iv, 5)),
        TS_BLOB_CHUNK_IV_5_HEX
    );
    let hdr = encode_blob_envelope_v2_header(&BlobEnvelopeV2Header {
        blob_id: "blob-kat-1".to_owned(),
        byte_length: 1024,
        chunk_count: 1,
        chunk_size: BLOB_CHUNK_SIZE_BYTES,
        content_key_epoch: 1,
        content_record_id: "rec-kat-1".to_owned(),
        encryption_suite: "aes-256-gcm".to_owned(),
        iv: encode_canonical_base64(&base_iv),
        metadata_hash: "f".repeat(64),
        nonce_domain_hash: "1".repeat(64),
    })
    .unwrap();
    assert_eq!(encode_canonical_base64(&hdr), TS_BLOB_HEADER_B64);
    let b_aad = blob_content_record_chunk_aad(&BlobChunkAadInput {
        organization_id: "org-kat-1",
        blob_id: "blob-kat-1",
        content_key_epoch: 1,
        content_record_id: "rec-kat-1",
        chunk_count: 1,
        chunk_index: 0,
        chunk_plaintext_byte_length: 1024,
        chunk_size: BLOB_CHUNK_SIZE_BYTES,
        metadata_hash: &"f".repeat(64),
        nonce_domain_hash: &"1".repeat(64),
        plaintext_byte_length: 1024,
    })
    .unwrap();
    assert_eq!(String::from_utf8(b_aad).unwrap(), TS_BLOB_AAD);

    // Reject integers above JS MAX_SAFE_INTEGER (2^53 - 1) rather than losing precision.
    let overflow_hdr = BlobEnvelopeV2Header {
        blob_id: "blob-kat-1".to_owned(),
        byte_length: MAX_SAFE_JS_INTEGER + 1,
        chunk_count: 1,
        chunk_size: BLOB_CHUNK_SIZE_BYTES,
        content_key_epoch: 1,
        content_record_id: "rec-kat-1".to_owned(),
        encryption_suite: "aes-256-gcm".to_owned(),
        iv: encode_canonical_base64(&base_iv),
        metadata_hash: "f".repeat(64),
        nonce_domain_hash: "1".repeat(64),
    };
    assert!(encode_blob_envelope_v2_header(&overflow_hdr).is_err());

    // RFC 1321 MD5 test vectors.
    assert_eq!(
        hex_lower(&md5_bytes(b"")),
        "d41d8cd98f00b204e9800998ecf8427e"
    );
    assert_eq!(
        hex_lower(&md5_bytes(b"a")),
        "0cc175b9c0f1b6a831c399e269772661"
    );
    assert_eq!(
        hex_lower(&md5_bytes(b"abc")),
        "900150983cd24fb0d6963f7d28e17f72"
    );
    assert_eq!(
        hex_lower(&md5_bytes(b"message digest")),
        "f96b697d7cb7938d525a2f31aaf161d0"
    );
    assert_eq!(md5_base64(b"abc"), "kAFQmDzST7DWlj99KOF/cg==");
}

#[test]
fn container_kek_predecessor_bridge_matches_ts_kat_and_verifies_material_id() {
    let crypto = PureRustBulkCrypto;
    let kek1 = [0x33_u8; 32];
    let kek2 = [0x44_u8; 32];
    let input = ContainerKekPredecessorBridgeInput {
        container_id: "ctr-kat-1",
        predecessor_key_epoch: 1,
        predecessor_epoch_id: TS_KEK_EPOCH_ID_1,
        successor_epoch_id: TS_KEK_EPOCH_ID_2,
        iv_b64: "ZIVLtujIFitIO6t+",
        wrapped_key_b64: "42Xbah0iX4ivjrKECa9N7T80YENMcTMpuxNnzmXV6NRp/i7vE1qk01T3dO4BxgN3",
    };
    let opened = open_container_kek_predecessor_bridge(&crypto, &input, &kek2).unwrap();
    assert_eq!(*opened, kek1);

    // Wrong successor KEK must refuse AEAD open.
    assert!(open_container_kek_predecessor_bridge(&crypto, &input, &[0x99_u8; 32]).is_err());

    // Wrong predecessor_key_epoch (causes material-ID recomputation mismatch) must refuse.
    let bad_epoch = ContainerKekPredecessorBridgeInput {
        predecessor_key_epoch: 2,
        ..input
    };
    assert!(open_container_kek_predecessor_bridge(&crypto, &bad_epoch, &kek2).is_err());

    // Identical predecessor & successor epoch IDs must refuse.
    let same_id = ContainerKekPredecessorBridgeInput {
        predecessor_epoch_id: TS_KEK_EPOCH_ID_2,
        ..input
    };
    assert!(open_container_kek_predecessor_bridge(&crypto, &same_id, &kek2).is_err());
}

#[test]
fn document_dek_keyring_and_predecessor_bridge_match_ts_kat_and_refuse_tampering() {
    const COMM1: &str = "d0f177b1cb9322a62bee45d32164b13b3bb81a73a75749e0cb69670ebcfc8777";
    const COMM2: &str = "38d47c0bba4543521700d7fe79e574cd46b3b5b532e4b3e1861ccf7cd7a139e5";
    const COMM3: &str = "4f114199efb095b785aad8e03eb4225c6311e90e19e996f358cf5c50feb1c299";
    const KR_IV: &str = "rTWqCg8p6qZ9ClR9";
    const KR_SEALED: &str = "2eWG2+wWSYWbDxCUIrBDRsvUlBig8xt3Uqh9Lkb+4uBluV77pbeqh7RDUD6WyuwbzleeQjyGQF2KSioc/5JDvjdP/Akb13QynHy8Q+z2W6arw7HMu0QUYR3JPSR8uZ5O3PDqqWk8LQnMS+c/QWa6THIsBG8LRJoCoMTbZGUceWGJFeanP0DldG5Dpe1nceneaoYvaqzJKDw=";
    const BR_IV: &str = "wuSbI2O5E06vxxrk";
    const BR_WRAPPED: &str = "VeNYpQwkzPvEZKhQ4dF8KCfvQ8jHEO+8Ljf4SuYkc62jxOomaTkm0oD/1viZlWDd";

    let crypto = PureRustBulkCrypto;
    let dek1 = [0x61_u8; 32];
    let dek2 = [0x62_u8; 32];
    let dek3 = [0x63_u8; 32];

    let opened_kr =
        open_document_dek_keyring(&crypto, "doc-kat-1", 3, COMM3, KR_IV, KR_SEALED, &dek3).unwrap();
    assert_eq!(opened_kr.len(), 2);
    assert_eq!(opened_kr[0].content_key_epoch, 1);
    assert_eq!(opened_kr[0].content_key_commitment, COMM1);
    assert_eq!(*opened_kr[0].key_material, dek1);
    assert_eq!(opened_kr[1].content_key_epoch, 2);
    assert_eq!(opened_kr[1].content_key_commitment, COMM2);
    assert_eq!(*opened_kr[1].key_material, dek2);

    assert!(
        open_document_dek_keyring(&crypto, "doc-kat-1", 3, COMM2, KR_IV, KR_SEALED, &dek3).is_err()
    );
    assert!(
        open_document_dek_keyring(&crypto, "doc-kat-1", 3, COMM3, KR_IV, KR_SEALED, &dek2).is_err()
    );
    assert!(
        open_document_dek_keyring(&crypto, "doc-kat-1", 1, COMM3, KR_IV, KR_SEALED, &dek3).is_err()
    );

    let bridge = DocumentDekPredecessorBridgeInput {
        document_id: "doc-kat-1",
        predecessor_epoch: 2,
        predecessor_commitment: COMM2,
        successor_epoch: 3,
        successor_commitment: COMM3,
        iv_b64: BR_IV,
        wrapped_key_b64: BR_WRAPPED,
    };
    let unwrapped_dek2 = open_document_dek_predecessor_bridge(&crypto, &bridge, &dek3).unwrap();
    assert_eq!(*unwrapped_dek2, dek2);

    assert!(open_document_dek_predecessor_bridge(&crypto, &bridge, &dek1).is_err());
    let bad_gap = DocumentDekPredecessorBridgeInput {
        predecessor_epoch: 1,
        ..bridge
    };
    assert!(open_document_dek_predecessor_bridge(&crypto, &bad_gap, &dek3).is_err());
    let bad_comm = DocumentDekPredecessorBridgeInput {
        predecessor_commitment: COMM1,
        ..bridge
    };
    assert!(open_document_dek_predecessor_bridge(&crypto, &bad_comm, &dek3).is_err());
}
