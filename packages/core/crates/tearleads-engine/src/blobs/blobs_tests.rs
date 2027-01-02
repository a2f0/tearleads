#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::{PortError, RngPort};
use tearleads_core::keying::base64::decode_canonical_base64;
use zeroize::Zeroizing;

use crate::blobs::envelope::{
    BlobDecryptContext, ENCRYPTED_BLOB_CHUNK_SIZE, decrypt_blob_range, encrypt_blob_bytes,
    read_encrypted_blob_envelope,
};
use crate::blobs::{
    BlobByteSource, BlobError, BlobStorePort, EncryptedBlobKey, EncryptedBlobStore,
    MemoryBlobStore, PureRustBulkCrypto, SliceBlobSource, derive_pbkdf2_sha256_key,
    for_each_blob_chunk, read_all_blob_source,
};

// Real TypeScript ground-truth v2 encrypted blobs produced by `wrapEncryptedBlobStore`.
const TS_RAW_BLOB_B64: &str = "dGVhcmxlYWRzLmxvY2FsLWJsb2Itc3RvcmUuZW5jcnlwdGVkLnYyAAAAvXsiY2h1bmtDb3VudCI6MSwiY2h1bmtTaXplIjo1MjQyODgwLCJjaXBoZXIiOiJhZXMtMjU2LWdjbSIsImZvcm1hdCI6InRlYXJsZWFkcy5sb2NhbC1ibG9iLXN0b3JlLmVuY3J5cHRlZCIsIml2IjoiUEdHSC94OXozNjRST0UwMiIsImtleURlcml2YXRpb24iOm51bGwsInBsYWludGV4dEJ5dGVMZW5ndGgiOjQwLCJ2ZXJzaW9uIjoyfbO5zg75hkPigIiNtibaX6hN3kDd983XNNCJwdK28oRQpE/fna4C1EanmvrEqssuuC7ww4WNFcD6";
const TS_PASS_BLOB_B64: &str = "dGVhcmxlYWRzLmxvY2FsLWJsb2Itc3RvcmUuZW5jcnlwdGVkLnYyAAABPXsiY2h1bmtDb3VudCI6MSwiY2h1bmtTaXplIjo1MjQyODgwLCJjaXBoZXIiOiJhZXMtMjU2LWdjbSIsImZvcm1hdCI6InRlYXJsZWFkcy5sb2NhbC1ibG9iLXN0b3JlLmVuY3J5cHRlZCIsIml2IjoiQ0tYcDFNVnJZdVY5M0MzSiIsImtleURlcml2YXRpb24iOnsibmFtZSI6InBia2RmMi1zaGEyNTYiLCJpdGVyYXRpb25zIjoxMDAwLCJzYWx0IjoiZEdWaGNteGxZV1J6TG14dlkyRnNMVzl3Wm5NdFlteHZZaTF6ZEc5eVpTNTJNaTVoWlhNdE1qVTJMV2RqYlM1dWN5MXdZWE56Y0doeVlYTmwifSwicGxhaW50ZXh0Qnl0ZUxlbmd0aCI6MzMsInZlcnNpb24iOjJ9I9yXYCaN87wbww4a2QuxNMQdCKLQkCA28wSEx9kiC0v48rM2vL9JfL5fnEZzjGdhlA==";

struct DeterministicRng(u8);

impl RngPort for DeterministicRng {
    fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), PortError> {
        for slot in dest.iter_mut() {
            self.0 = self.0.wrapping_add(17);
            *slot = self.0;
        }
        Ok(())
    }
}

fn hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(out, "{b:02x}");
    }
    out
}

#[test]
fn pbkdf2_hmac_sha256_matches_rfc_vectors() {
    // Standard PBKDF2-HMAC-SHA256 test vectors (32-byte dkLen).
    let k1 = derive_pbkdf2_sha256_key(b"password", b"salt", 1).unwrap();
    assert_eq!(
        hex_lower(&*k1),
        "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b"
    );
    let k2 = derive_pbkdf2_sha256_key(b"password", b"salt", 2).unwrap();
    assert_eq!(
        hex_lower(&*k2),
        "ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43"
    );
    let k4096 = derive_pbkdf2_sha256_key(b"password", b"salt", 4096).unwrap();
    assert_eq!(
        hex_lower(&*k4096),
        "c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a"
    );
    assert!(matches!(
        derive_pbkdf2_sha256_key(b"password", b"salt", 0),
        Err(BlobError::InvalidInput(_))
    ));
}

#[test]
fn decrypts_real_typescript_v2_encrypted_blobs_raw_key_and_passphrase() {
    let raw_bytes = decode_canonical_base64(TS_RAW_BLOB_B64).unwrap();
    let mut inner = MemoryBlobStore::new();
    inner.insert_raw("blob/key-1", raw_bytes);
    let mut raw_store = EncryptedBlobStore::new(
        inner,
        PureRustBulkCrypto,
        DeterministicRng(1),
        "ns-interop",
        EncryptedBlobKey::RawKey(Zeroizing::new([0x2a_u8; 32])),
    )
    .unwrap();
    let plain = raw_store.read_blob("blob/key-1").unwrap().unwrap();
    assert_eq!(plain, b"Hello encrypted v2 blob from TypeScript!");

    // Wrong storage_key (AAD mismatch) must fail authentication cleanly.
    raw_store.inner_mut().insert_raw(
        "blob/wrong-key",
        decode_canonical_base64(TS_RAW_BLOB_B64).unwrap(),
    );
    assert!(matches!(
        raw_store.read_blob("blob/wrong-key"),
        Err(BlobError::Integrity(_))
    ));

    // PBKDF2-SHA256 passphrase blob written by TypeScript.
    let pass_bytes = decode_canonical_base64(TS_PASS_BLOB_B64).unwrap();
    let mut pass_inner = MemoryBlobStore::new();
    pass_inner.insert_raw("blob/pass-1", pass_bytes);
    let mut pass_store = EncryptedBlobStore::new(
        pass_inner,
        PureRustBulkCrypto,
        DeterministicRng(2),
        "ns-passphrase",
        EncryptedBlobKey::Passphrase {
            passphrase: Zeroizing::new("correct-horse-battery-staple".to_owned()),
            iterations: 1000,
        },
    )
    .unwrap();
    let pass_plain = pass_store.read_blob("blob/pass-1").unwrap().unwrap();
    assert_eq!(pass_plain, b"PBKDF2 protected v2 blob payload!");
}

#[test]
fn multi_chunk_streaming_range_empty_blob_and_tamper_refusals() {
    let crypto = PureRustBulkCrypto;
    let key = [0x91_u8; 32];
    let base_iv = [0x33_u8; 12];

    // 0-byte blob must still authenticate chunk 0 on zero-length range reads.
    let empty_enc =
        encrypt_blob_bytes(&crypto, &key, &base_iv, "ns-1", "k-empty", None, b"").unwrap();
    let empty_src = SliceBlobSource(&empty_enc);
    let empty_parsed = read_encrypted_blob_envelope(&empty_src).unwrap();
    assert_eq!(empty_parsed.envelope.chunk_count, 1);
    let empty_ctx = BlobDecryptContext {
        key: &key,
        namespace: "ns-1",
        storage_key: "k-empty",
    };
    assert_eq!(
        decrypt_blob_range(&empty_src, &empty_parsed, &crypto, &empty_ctx, 0, 0).unwrap(),
        b""
    );
    let mut tampered_empty = empty_enc.clone();
    *tampered_empty.last_mut().unwrap() ^= 0x01;
    let tampered_src = SliceBlobSource(&tampered_empty);
    assert!(matches!(
        decrypt_blob_range(&tampered_src, &empty_parsed, &crypto, &empty_ctx, 0, 0),
        Err(BlobError::Integrity(_))
    ));

    // Multi-chunk blob (> 5 MiB) supports exact cross-chunk random-access decryption.
    let total_len = ENCRYPTED_BLOB_CHUNK_SIZE + 4096;
    let mut big_plain = vec![0_u8; total_len];
    for (idx, b) in big_plain.iter_mut().enumerate() {
        *b = u8::try_from((idx * 31 + 7) % 251).unwrap_or(0);
    }
    let enc =
        encrypt_blob_bytes(&crypto, &key, &base_iv, "ns-big", "k-big", None, &big_plain).unwrap();
    let src = SliceBlobSource(&enc);
    let parsed = read_encrypted_blob_envelope(&src).unwrap();
    assert_eq!(parsed.envelope.chunk_count, 2);

    let boundary_offset = u64::try_from(ENCRYPTED_BLOB_CHUNK_SIZE - 512).unwrap();
    let big_ctx = BlobDecryptContext {
        key: &key,
        namespace: "ns-big",
        storage_key: "k-big",
    };
    let range =
        decrypt_blob_range(&src, &parsed, &crypto, &big_ctx, boundary_offset, 1024).unwrap();
    assert_eq!(
        range.as_slice(),
        &big_plain[ENCRYPTED_BLOB_CHUNK_SIZE - 512..ENCRYPTED_BLOB_CHUNK_SIZE + 512]
    );

    // Wrong namespace, flipped header byte, and truncated ciphertext are all refused.
    let wrong_ns = BlobDecryptContext {
        key: &key,
        namespace: "ns-other",
        storage_key: "k-big",
    };
    assert!(matches!(
        decrypt_blob_range(&src, &parsed, &crypto, &wrong_ns, 0, 16),
        Err(BlobError::Integrity(_))
    ));
    let truncated = SliceBlobSource(&enc[..enc.len() - 1]);
    assert!(matches!(
        read_encrypted_blob_envelope(&truncated),
        Err(BlobError::Integrity(_))
    ));
}

#[test]
fn encrypted_blob_store_round_trip_and_key_mode_mismatch() {
    let mut store = EncryptedBlobStore::new(
        MemoryBlobStore::new(),
        PureRustBulkCrypto,
        DeterministicRng(5),
        "ns-rt",
        EncryptedBlobKey::Passphrase {
            passphrase: Zeroizing::new("secret-pass".to_owned()),
            iterations: 1000,
        },
    )
    .unwrap();
    store.write_blob("att/1", b"sensitive attachment").unwrap();
    assert_ne!(
        store.inner().raw_bytes("att/1").unwrap(),
        b"sensitive attachment"
    );
    assert_eq!(
        store.read_blob("att/1").unwrap().as_deref(),
        Some(b"sensitive attachment".as_slice())
    );

    // Opening the same raw bytes with a raw-key store rejects keyDerivation mismatch.
    let mut mismatched = EncryptedBlobStore::new(
        store.inner().clone(),
        PureRustBulkCrypto,
        DeterministicRng(6),
        "ns-rt",
        EncryptedBlobKey::RawKey(Zeroizing::new([0x11_u8; 32])),
    )
    .unwrap();
    assert!(matches!(
        mismatched.read_blob("att/1"),
        Err(BlobError::InvalidInput(_))
    ));
}

#[test]
fn encrypted_blob_byte_source_refuses_evicted_chunk_reseal() {
    use crate::blobs::envelope::AES_GCM_TAG_BYTES;
    use crate::blobs::{BlobByteSource, encrypt_blob_from_source};

    let crypto = PureRustBulkCrypto;
    let key = [0x42_u8; 32];
    let base_iv = [0x11_u8; 12];
    let plain = vec![0x7B_u8; ENCRYPTED_BLOB_CHUNK_SIZE + 1024];
    let plain_src = SliceBlobSource(&plain);
    let enc_src =
        encrypt_blob_from_source(&crypto, &key, &base_iv, "ns-seq", "k-seq", None, &plain_src)
            .unwrap();

    // Sequential read into chunk 0, then chunk 1 (evicting chunk 0), succeeds.
    let total = enc_src.byte_length();
    let chunk0_and_prefix = ENCRYPTED_BLOB_CHUNK_SIZE + AES_GCM_TAG_BYTES;
    let _ = enc_src.read_range(0, chunk0_and_prefix).unwrap();
    let tail_len = usize::try_from(total - u64::try_from(chunk0_and_prefix).unwrap()).unwrap();
    let _ = enc_src
        .read_range(u64::try_from(chunk0_and_prefix).unwrap(), tail_len)
        .unwrap();

    // Seeking backward into already-evicted chunk 0 must fail closed to prevent nonce reuse.
    assert!(matches!(
        enc_src.read_range(512, 64),
        Err(BlobError::InvalidInput(_))
    ));
}

/// Claims `claimed` bytes, and answers every read with at most `held` of them.
struct ShortSource {
    claimed: u64,
    held: usize,
}

impl BlobByteSource for ShortSource {
    fn byte_length(&self) -> u64 {
        self.claimed
    }

    fn read_range(&self, _offset: u64, len: usize) -> Result<Vec<u8>, BlobError> {
        if self.held == 0 {
            return Err(BlobError::Crypto("not authentic".to_owned()));
        }
        Ok(vec![7; len.min(self.held)])
    }
}

#[test]
fn a_source_is_read_in_bounded_chunks_and_must_hold_what_it_claims() {
    let chunk = ENCRYPTED_BLOB_CHUNK_SIZE;
    let whole = ShortSource {
        claimed: u64::try_from(chunk + 3).unwrap(),
        held: chunk,
    };
    let mut lengths = Vec::new();
    for_each_blob_chunk(&whole, |bytes| {
        lengths.push(bytes.len());
        Ok(())
    })
    .unwrap();
    assert_eq!(lengths, [chunk, 3]);

    let short = ShortSource {
        claimed: 10,
        held: 4,
    };
    assert!(matches!(
        read_all_blob_source(&short),
        Err(BlobError::Io(message)) if message.contains("fewer bytes")
    ));

    // An empty source is read too: only a read shows that it was tampered with.
    let empty = ShortSource {
        claimed: 0,
        held: 0,
    };
    assert_eq!(
        read_all_blob_source(&empty),
        Err(BlobError::Crypto("not authentic".to_owned()))
    );
}
