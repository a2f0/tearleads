#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::BulkCryptoPort;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};

use crate::blobs::PureRustBulkCrypto;
use crate::sync::crypto_blobs::{
    BLOB_CHUNK_SIZE_BYTES, BlobChunkAadInput, BlobEnvelopeV2Header, blob_content_record_chunk_aad,
    derive_blob_base_iv, derive_blob_chunk_iv, derive_blob_content_record_key,
    encode_blob_envelope_v2_header, md5_base64, md5_bytes,
};
use crate::sync::crypto_dek::{
    DocumentDekPredecessorBridgeInput, open_document_dek_keyring,
    open_document_dek_predecessor_bridge,
};
use crate::sync::crypto_kek::{
    ContainerKekPredecessorBridgeInput, open_container_kek_predecessor_bridge,
};
use crate::sync::{MAX_SAFE_JS_INTEGER, hex_lower};

const TS_BLOB_BASE_IV_HEX: &str = "d67cb207518601951718673f";
const TS_BLOB_CHUNK_IV_5_HEX: &str = "d67cb207518601951718673a";
const TS_BLOB_HEADER_B64: &str = "dGVhcmxlYWRzLmJsb2IuYnl0ZXMudjIAAAGJeyJibG9iSWQiOiJibG9iLWthdC0xIiwiYnl0ZUxlbmd0aCI6MTAyNCwiY2h1bmtDb3VudCI6MSwiY2h1bmtTaXplIjo1MjQyODgwLCJjb250ZW50S2V5RXBvY2giOjEsImNvbnRlbnRSZWNvcmRJZCI6InJlYy1rYXQtMSIsImVuY3J5cHRpb25TdWl0ZSI6ImFlcy0yNTYtZ2NtIiwiZm9ybWF0IjoidGVhcmxlYWRzLmJsb2IuYnl0ZXMiLCJpdiI6IjFueXlCMUdHQVpVWEdHYy8iLCJtZXRhZGF0YUhhc2giOiJmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmIiwibm9uY2VEb21haW5IYXNoIjoiMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMSIsInZlcnNpb24iOjJ9";
const TS_BLOB_AAD: &str = r#"{"domain":"tearleads.blob.content-record-aad","payload":{"blobFormat":"tearleads.blob.bytes","blobFormatVersion":2,"chunkCount":1,"chunkIndex":0,"chunkPlaintextByteLength":1024,"chunkSize":5242880,"contentKeyEpoch":1,"contentRecordId":"rec-kat-1","encryptionSuite":"aes-256-gcm-hkdf-sha256-record-key","metadataHash":"ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff","nonceDomainHash":"1111111111111111111111111111111111111111111111111111111111111111","objectId":"blob-kat-1","objectKind":"blob","organizationId":"org-kat-1","plaintextByteLength":1024,"version":2}}"#;

const TS_KEK_EPOCH_ID_1: &str = "tearleads.container-kek.v2.sha256:bcf9a8460c9567185ed0690f9884235d192c06f83436143c719932ac3327af04";
const TS_KEK_EPOCH_ID_2: &str = "tearleads.container-kek.v2.sha256:a03fb67604f91350d05d6a34ac6f46317744c31f83bc70a44deba28a53dc5096";

#[test]
fn container_kek_predecessor_bridge_matches_ts_kat_and_verifies_material_id() {
    let crypto = PureRustBulkCrypto;
    let kek1 = [0x33_u8; 32];
    let kek2 = [0x44_u8; 32];
    let input = ContainerKekPredecessorBridgeInput {
        container_id: "ctr-kat-1",
        predecessor_key_epoch: 1,
        predecessor_epoch_id: TS_KEK_EPOCH_ID_1,
        successor_key_epoch: 2,
        successor_epoch_id: TS_KEK_EPOCH_ID_2,
        iv_b64: "ZIVLtujIFitIO6t+",
        wrapped_key_b64: "42Xbah0iX4ivjrKECa9N7T80YENMcTMpuxNnzmXV6NRp/i7vE1qk01T3dO4BxgN3",
    };
    let opened = open_container_kek_predecessor_bridge(&crypto, &input, &kek2).unwrap();
    assert_eq!(*opened, kek1);

    // Wrong successor KEK must refuse successor material-ID check / AEAD open.
    assert!(open_container_kek_predecessor_bridge(&crypto, &input, &[0x99_u8; 32]).is_err());

    // Non-consecutive epochs must refuse.
    let bad_gap = ContainerKekPredecessorBridgeInput {
        successor_key_epoch: 3,
        ..input
    };
    assert!(open_container_kek_predecessor_bridge(&crypto, &bad_gap, &kek2).is_err());

    // Wrong predecessor_key_epoch (with shifted successor_key_epoch) fails material-ID check.
    let bad_epoch = ContainerKekPredecessorBridgeInput {
        predecessor_key_epoch: 2,
        successor_key_epoch: 3,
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

#[test]
fn blob_v2_crypto_and_record_key_match_typescript_kat() {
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

    // Real TS KAT for derive_blob_content_record_key: decrypt a chunk encrypted by
    // TypeScript's deriveBlobContentRecordKey + contentRecordAdditionalDataBytes!
    let blob_rec_key =
        derive_blob_content_record_key(&[0x99_u8; 32], "org-kat-1", "blob-kat-1", 1, "rec-kat-1")
            .unwrap();
    let blob_chunk_aad = blob_content_record_chunk_aad(&BlobChunkAadInput {
        organization_id: "org-kat-1",
        blob_id: "blob-kat-1",
        content_key_epoch: 1,
        content_record_id: "rec-kat-1",
        chunk_count: 1,
        chunk_index: 0,
        chunk_plaintext_byte_length: 17,
        chunk_size: BLOB_CHUNK_SIZE_BYTES,
        metadata_hash: &"f".repeat(64),
        nonce_domain_hash: &"1".repeat(64),
        plaintext_byte_length: 17,
    })
    .unwrap();
    let ts_blob_ct =
        decode_canonical_base64("WeNOfpdqT3BV97+scgF6yWCNxdOUSowrFGDCo3zoQQAY").unwrap();
    let opened_chunk = PureRustBulkCrypto
        .aes_256_gcm_open(&*blob_rec_key, &base_iv, &blob_chunk_aad, &ts_blob_ct)
        .unwrap();
    assert_eq!(opened_chunk, b"blob-chunk-secret");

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
}

#[test]
fn md5_matches_rfc1321_and_padding_boundaries() {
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
    assert_eq!(
        hex_lower(&md5_bytes(&[b'a'; 55])),
        "ef1772b6dff9a122358552954ad0df65"
    );
    assert_eq!(
        hex_lower(&md5_bytes(&[b'a'; 56])),
        "3b0c8ac703f828b04c6c197006d17218"
    );
    assert_eq!(
        hex_lower(&md5_bytes(&[b'a'; 64])),
        "014842d480b571495a4a0363793f7367"
    );
    assert_eq!(
        hex_lower(&md5_bytes(&[b'a'; 128])),
        "e510683b3f5ffe4093d021808bc6ff70"
    );
    assert_eq!(
        hex_lower(&md5_bytes(&[b'a'; 200])),
        "887f30b43b2867f4a9accceee7d16e6c"
    );
    assert_eq!(
        hex_lower(&md5_bytes(
            b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
        )),
        "d174ab98d277d9f5a5611c2c9f419d9f"
    );
    assert_eq!(
        hex_lower(&md5_bytes(
            b"12345678901234567890123456789012345678901234567890123456789012345678901234567890"
        )),
        "57edf4a22be3c955ac49da2e2107b67a"
    );
    assert_eq!(md5_base64(b"abc"), "kAFQmDzST7DWlj99KOF/cg==");
}
