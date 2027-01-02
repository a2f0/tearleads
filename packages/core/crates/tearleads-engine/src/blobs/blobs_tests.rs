#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::{PortError, RngPort};
use tearleads_core::keying::base64::decode_canonical_base64;
use zeroize::Zeroizing;

use crate::blobs::envelope::{ENCRYPTED_BLOB_CHUNK_SIZE, read_encrypted_blob_envelope};
use crate::blobs::{
    BlobByteSource, BlobError, BlobStorePort, DecryptedBlobByteSource, EncryptedBlobKey,
    EncryptedBlobStore, MemoryBlobStore, OwnedBlobSource, PureRustBulkCrypto, SliceBlobSource,
    derive_pbkdf2_sha256_key, encrypt_blob_from_source, for_each_blob_chunk, read_all_blob_source,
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

const RANGE_KEY: [u8; 32] = [0x91; 32];

/// The bytes that the store writes for `plain`.
fn sealed(namespace: &str, storage_key: &str, plain: &[u8]) -> Vec<u8> {
    let plain = SliceBlobSource(plain);
    let base_iv = [0x33_u8; 12];
    let sealed = encrypt_blob_from_source(
        &PureRustBulkCrypto,
        &RANGE_KEY,
        &base_iv,
        namespace,
        storage_key,
        None,
        &plain,
    )
    .unwrap();
    read_all_blob_source(&sealed).unwrap()
}

/// Reads stored bytes as the store does.
fn opened(
    namespace: &str,
    storage_key: &str,
    stored: Vec<u8>,
) -> DecryptedBlobByteSource<PureRustBulkCrypto> {
    let stored = OwnedBlobSource(stored);
    let parsed = read_encrypted_blob_envelope(&stored).unwrap();
    DecryptedBlobByteSource::new(
        Box::new(stored),
        parsed,
        PureRustBulkCrypto,
        Zeroizing::new(RANGE_KEY),
        namespace.to_owned(),
        storage_key.to_owned(),
    )
}

#[test]
fn an_empty_blob_still_authenticates_its_chunk() {
    let stored = sealed("ns-1", "k-empty", b"");
    let chunks = read_encrypted_blob_envelope(&SliceBlobSource(&stored))
        .unwrap()
        .envelope
        .chunk_count;
    assert_eq!(chunks, 1);

    let mut tampered = stored.clone();
    *tampered.last_mut().unwrap() ^= 0x01;
    assert_eq!(
        opened("ns-1", "k-empty", stored).read_range(0, 0).unwrap(),
        b""
    );
    assert!(matches!(
        opened("ns-1", "k-empty", tampered).read_range(0, 0),
        Err(BlobError::Integrity(_))
    ));
}

#[test]
fn a_range_across_two_chunks_is_read_and_a_changed_blob_is_refused() {
    let mut plain = vec![0_u8; ENCRYPTED_BLOB_CHUNK_SIZE + 4096];
    for (idx, b) in plain.iter_mut().enumerate() {
        *b = u8::try_from((idx * 31 + 7) % 251).unwrap_or(0);
    }
    let stored = sealed("ns-big", "k-big", &plain);
    assert_eq!(
        read_encrypted_blob_envelope(&SliceBlobSource(&stored))
            .unwrap()
            .envelope
            .chunk_count,
        2
    );

    // Truncated ciphertext, another namespace and another storage key are refused.
    assert!(matches!(
        read_encrypted_blob_envelope(&SliceBlobSource(&stored[..stored.len() - 1])),
        Err(BlobError::Integrity(_))
    ));
    for (namespace, storage_key) in [("ns-other", "k-big"), ("ns-big", "k-other")] {
        assert!(matches!(
            opened(namespace, storage_key, stored.clone()).read_range(0, 16),
            Err(BlobError::Integrity(_))
        ));
    }

    let source = opened("ns-big", "k-big", stored);
    let start = ENCRYPTED_BLOB_CHUNK_SIZE - 512;
    assert_eq!(
        source
            .read_range(u64::try_from(start).unwrap(), 1024)
            .unwrap(),
        &plain[start..start + 1024]
    );
    assert!(matches!(
        source.read_range(source.byte_length() - 1, 2),
        Err(BlobError::InvalidInput(_))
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
