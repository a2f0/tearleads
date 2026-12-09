//! Attachment blob v2 envelope framing, chunk IV/AAD/key derivation, and
//! pure-Rust RFC 1321 MD5 (`Content-MD5` header for multipart part uploads).

use tearleads_core::canonical::CanonicalJson;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use zeroize::Zeroizing;

use super::crypto::{canonical_domain_bytes, canonical_obj, canonical_u64, hkdf_32};
use super::crypto_records::CONTENT_RECORD_ENCRYPTION_SUITE;
use super::{SyncError, is_sha256_hex};

/// Blob encrypted bytes format tag.
pub const BLOB_ENCRYPTED_BYTES_FORMAT: &str = "tearleads.blob.bytes";
/// Blob encrypted bytes v2 magic prefix (`23` bytes).
pub const BLOB_ENVELOPE_V2_MAGIC: &[u8] = b"tearleads.blob.bytes.v2";
/// Fixed attachment blob chunk size (`5 MiB`).
pub const BLOB_CHUNK_SIZE_BYTES: usize = 5 * 1024 * 1024;
/// Maximum chunks in a multipart attachment upload (`10,000`).
pub const MAX_BLOB_CHUNK_COUNT: usize = 10_000;

const BLOB_CONTENT_RECORD_HKDF_SALT: &[u8] = b"tearleads.blob.content-record-hkdf-salt";

/// Derives the 12-byte base IV for a blob v2 content record (`deriveBlobBaseIv`).
///
/// # Errors
/// Returns [`SyncError::Crypto`] if `plaintext_sha256` is not 64 lowercase hex or `chunk_size == 0`.
pub fn derive_blob_base_iv(
    chunk_size: usize,
    nonce_seed: &[u8; 12],
    plaintext_sha256: &str,
) -> Result<[u8; 12], SyncError> {
    if chunk_size == 0 || !is_sha256_hex(plaintext_sha256) {
        return Err(SyncError::Crypto(
            "Blob base IV requires positive chunkSize and 64-hex plaintextSha256".to_owned(),
        ));
    }
    let chunk_size_u64 = u64::try_from(chunk_size)
        .map_err(|_| SyncError::Crypto("chunkSize exceeds u64".to_owned()))?;
    let seed_b64 = encode_canonical_base64(nonce_seed);
    let payload = canonical_obj(vec![
        ("chunkSize", canonical_u64(chunk_size_u64)?),
        ("nonceSeed", CanonicalJson::from(seed_b64.as_str())),
        ("plaintextSha256", CanonicalJson::from(plaintext_sha256)),
    ])?;
    let frame = canonical_domain_bytes("tearleads.blob.content-record-nonce", payload)?;
    let digest = sha256_bytes(&frame);
    let mut out = [0_u8; 12];
    out.copy_from_slice(digest.get(..12).unwrap_or(&[0_u8; 12]));
    Ok(out)
}

/// XORs `chunk_index` (big-endian `u32`) into bytes `8..12` of `base_iv` (`deriveBlobChunkIv`).
#[must_use]
pub fn derive_blob_chunk_iv(base_iv: &[u8; 12], chunk_index: u32) -> [u8; 12] {
    let mut iv = *base_iv;
    let be = chunk_index.to_be_bytes();
    iv[8] ^= be[0];
    iv[9] ^= be[1];
    iv[10] ^= be[2];
    iv[11] ^= be[3];
    iv
}

/// Metadata header of an encrypted attachment blob v2 stream (`BlobEnvelopeV2Header`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlobEnvelopeV2Header {
    /// Blob ID.
    pub blob_id: String,
    /// Plaintext byte length.
    pub byte_length: u64,
    /// Number of encrypted chunks (`>= 1`).
    pub chunk_count: u32,
    /// Fixed chunk size (`5 MiB`).
    pub chunk_size: usize,
    /// Content key epoch.
    pub content_key_epoch: u32,
    /// Unique record ID.
    pub content_record_id: String,
    /// Encryption suite (`aes-256-gcm` or `aes-256-gcm-hkdf-sha256-record-key`).
    pub encryption_suite: String,
    /// Canonical base64 12-byte base IV.
    pub iv: String,
    /// Metadata hash.
    pub metadata_hash: String,
    /// Nonce domain hash.
    pub nonce_domain_hash: String,
}

/// Encodes `BLOB_ENVELOPE_V2_MAGIC || u32_be(len) || canonical_json(header)`
/// matching `encodeBlobEnvelopeV2Header`.
///
/// # Errors
/// Returns [`SyncError::Crypto`] on canonical encoding failure.
pub fn encode_blob_envelope_v2_header(header: &BlobEnvelopeV2Header) -> Result<Vec<u8>, SyncError> {
    let chunk_size_u64 = u64::try_from(header.chunk_size)
        .map_err(|_| SyncError::Crypto("chunkSize exceeds u64".to_owned()))?;
    let obj = canonical_obj(vec![
        ("blobId", CanonicalJson::from(header.blob_id.as_str())),
        ("byteLength", canonical_u64(header.byte_length)?),
        ("chunkCount", canonical_u64(u64::from(header.chunk_count))?),
        ("chunkSize", canonical_u64(chunk_size_u64)?),
        (
            "contentKeyEpoch",
            canonical_u64(u64::from(header.content_key_epoch))?,
        ),
        (
            "contentRecordId",
            CanonicalJson::from(header.content_record_id.as_str()),
        ),
        (
            "encryptionSuite",
            CanonicalJson::from(header.encryption_suite.as_str()),
        ),
        ("format", CanonicalJson::from(BLOB_ENCRYPTED_BYTES_FORMAT)),
        ("iv", CanonicalJson::from(header.iv.as_str())),
        (
            "metadataHash",
            CanonicalJson::from(header.metadata_hash.as_str()),
        ),
        (
            "nonceDomainHash",
            CanonicalJson::from(header.nonce_domain_hash.as_str()),
        ),
        ("version", canonical_u64(2)?),
    ])?;
    let json_bytes = CanonicalJson::Object(obj)
        .to_canonical_string()
        .into_bytes();
    let len_u32 = u32::try_from(json_bytes.len())
        .map_err(|_| SyncError::Crypto("Blob envelope header exceeds u32::MAX".to_owned()))?;
    let mut out = Vec::with_capacity(BLOB_ENVELOPE_V2_MAGIC.len() + 4 + json_bytes.len());
    out.extend_from_slice(BLOB_ENVELOPE_V2_MAGIC);
    out.extend_from_slice(&len_u32.to_be_bytes());
    out.extend_from_slice(&json_bytes);
    Ok(out)
}

/// Derives the 32-byte AES-256-GCM record key for an attachment blob v2 record.
///
/// # Errors
/// Returns [`SyncError::Crypto`] on HKDF failure.
pub fn derive_blob_content_record_key(
    blob_dek: &[u8; 32],
    organization_id: &str,
    blob_id: &str,
    content_key_epoch: u32,
    content_record_id: &str,
) -> Result<Zeroizing<[u8; 32]>, SyncError> {
    let payload = canonical_obj(vec![
        ("version", canonical_u64(2)?),
        ("organizationId", CanonicalJson::from(organization_id)),
        ("objectKind", CanonicalJson::from("blob")),
        ("objectId", CanonicalJson::from(blob_id)),
        (
            "contentKeyEpoch",
            canonical_u64(u64::from(content_key_epoch))?,
        ),
        (
            "encryptionSuite",
            CanonicalJson::from(CONTENT_RECORD_ENCRYPTION_SUITE),
        ),
        ("contentRecordId", CanonicalJson::from(content_record_id)),
    ])?;
    let info = canonical_domain_bytes("tearleads.blob.content-record-key-info", payload)?;
    hkdf_32(blob_dek, BLOB_CONTENT_RECORD_HKDF_SALT, &info)
}

/// Parameters for building per-chunk canonical AAD bytes of a blob v2 attachment.
#[derive(Debug, Clone, Copy)]
pub struct BlobChunkAadInput<'a> {
    /// Owning organization identifier.
    pub organization_id: &'a str,
    /// Blob identifier.
    pub blob_id: &'a str,
    /// Content key epoch (`>= 1`).
    pub content_key_epoch: u32,
    /// Unique content record identifier.
    pub content_record_id: &'a str,
    /// Total chunk count (`>= 1`).
    pub chunk_count: u32,
    /// Zero-based chunk index.
    pub chunk_index: u32,
    /// Plaintext byte length of this chunk.
    pub chunk_plaintext_byte_length: u64,
    /// Fixed chunk size (`5 MiB`).
    pub chunk_size: usize,
    /// 64-hex metadata hash.
    pub metadata_hash: &'a str,
    /// 64-hex nonce domain hash.
    pub nonce_domain_hash: &'a str,
    /// Total plaintext byte length of the blob.
    pub plaintext_byte_length: u64,
}

/// Builds per-chunk canonical AAD bytes for a blob v2 attachment chunk
/// (`contentRecordAdditionalDataBytes` in `blobRecordCrypto.ts`).
///
/// # Errors
/// Returns [`SyncError::Crypto`] on canonical encoding failure.
pub fn blob_content_record_chunk_aad(input: &BlobChunkAadInput<'_>) -> Result<Vec<u8>, SyncError> {
    let chunk_size_u64 = u64::try_from(input.chunk_size)
        .map_err(|_| SyncError::Crypto("chunkSize exceeds u64".to_owned()))?;
    let payload = canonical_obj(vec![
        ("version", canonical_u64(2)?),
        ("organizationId", CanonicalJson::from(input.organization_id)),
        ("objectKind", CanonicalJson::from("blob")),
        ("objectId", CanonicalJson::from(input.blob_id)),
        (
            "contentKeyEpoch",
            canonical_u64(u64::from(input.content_key_epoch))?,
        ),
        (
            "encryptionSuite",
            CanonicalJson::from(CONTENT_RECORD_ENCRYPTION_SUITE),
        ),
        (
            "contentRecordId",
            CanonicalJson::from(input.content_record_id),
        ),
        (
            "blobFormat",
            CanonicalJson::from(BLOB_ENCRYPTED_BYTES_FORMAT),
        ),
        ("blobFormatVersion", canonical_u64(2)?),
        ("chunkCount", canonical_u64(u64::from(input.chunk_count))?),
        ("chunkIndex", canonical_u64(u64::from(input.chunk_index))?),
        (
            "chunkPlaintextByteLength",
            canonical_u64(input.chunk_plaintext_byte_length)?,
        ),
        ("chunkSize", canonical_u64(chunk_size_u64)?),
        ("metadataHash", CanonicalJson::from(input.metadata_hash)),
        (
            "nonceDomainHash",
            CanonicalJson::from(input.nonce_domain_hash),
        ),
        (
            "plaintextByteLength",
            canonical_u64(input.plaintext_byte_length)?,
        ),
    ])?;
    canonical_domain_bytes("tearleads.blob.content-record-aad", payload)
}

const MD5_SHIFTS: [u32; 64] = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9,
    14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15,
    21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

const MD5_CONSTS: [u32; 64] = [
    0xd76a_a478,
    0xe8c7_b756,
    0x2420_70db,
    0xc1bd_ceee,
    0xf57c_0faf,
    0x4787_c62a,
    0xa830_4613,
    0xfd46_9501,
    0x6980_98d8,
    0x8b44_f7af,
    0xffff_5bb1,
    0x895c_d7be,
    0x6b90_1122,
    0xfd98_7193,
    0xa679_438e,
    0x49b4_0821,
    0xf61e_2562,
    0xc040_b340,
    0x265e_5a51,
    0xe9b6_c7aa,
    0xd62f_105d,
    0x0244_1453,
    0xd8a1_e681,
    0xe7d3_fbc8,
    0x21e1_cde6,
    0xc337_07d6,
    0xf4d5_0d87,
    0x455a_14ed,
    0xa9e3_e905,
    0xfcef_a3f8,
    0x676f_02d9,
    0x8d2a_4c8a,
    0xfffa_3942,
    0x8771_f681,
    0x6d9d_6122,
    0xfde5_380c,
    0xa4be_ea44,
    0x4bde_cfa9,
    0xf6bb_4b60,
    0xbebf_bc70,
    0x289b_7ec6,
    0xeaa1_27fa,
    0xd4ef_3085,
    0x0488_1d05,
    0xd9d4_d039,
    0xe6db_99e5,
    0x1fa2_7cf8,
    0xc4ac_5665,
    0xf429_2244,
    0x432a_ff97,
    0xab94_23a7,
    0xfc93_a039,
    0x655b_59c3,
    0x8f0c_cc92,
    0xffef_f47d,
    0x8584_5dd1,
    0x6fa8_7e4f,
    0xfe2c_e6e0,
    0xa301_4314,
    0x4e08_11a1,
    0xf753_7e82,
    0xbd3a_f235,
    0x2ad7_d2bb,
    0xeb86_d391,
];

fn md5_compress(state: &mut [u32; 4], chunk: &[u8; 64]) {
    let mut words = [0_u32; 16];
    for (idx, word) in words.iter_mut().enumerate() {
        let off = idx * 4;
        if let Some(bytes) = chunk.get(off..off + 4)
            && let Ok(arr) = <[u8; 4]>::try_from(bytes)
        {
            *word = u32::from_le_bytes(arr);
        }
    }
    let (mut st_a, mut st_b, mut st_c, mut st_d) = (state[0], state[1], state[2], state[3]);
    for round in 0..64 {
        let (mix, word_idx) = match round {
            0..=15 => ((st_b & st_c) | ((!st_b) & st_d), round),
            16..=31 => ((st_d & st_b) | ((!st_d) & st_c), (5 * round + 1) % 16),
            32..=47 => (st_b ^ st_c ^ st_d, (3 * round + 5) % 16),
            _ => (st_c ^ (st_b | (!st_d)), (7 * round) % 16),
        };
        let k_val = MD5_CONSTS.get(round).copied().unwrap_or(0);
        let shift = MD5_SHIFTS.get(round).copied().unwrap_or(0);
        let word = words.get(word_idx).copied().unwrap_or(0);
        let tmp = st_a
            .wrapping_add(mix)
            .wrapping_add(k_val)
            .wrapping_add(word);
        st_a = st_d;
        st_d = st_c;
        st_c = st_b;
        st_b = st_b.wrapping_add(tmp.rotate_left(shift));
    }
    state[0] = state[0].wrapping_add(st_a);
    state[1] = state[1].wrapping_add(st_b);
    state[2] = state[2].wrapping_add(st_c);
    state[3] = state[3].wrapping_add(st_d);
}

/// Pure-Rust zero-allocation streaming RFC 1321 MD5 digest (used ONLY for S3/R2
/// `Content-MD5` integrity headers on already AES-256-GCM-encrypted multipart
/// blob parts — never for cryptographic security).
#[must_use]
pub fn md5_bytes(input: &[u8]) -> [u8; 16] {
    let mut state = [
        0x6745_2301_u32,
        0xefcd_ab89_u32,
        0x98ba_dcfe_u32,
        0x1032_5476_u32,
    ];
    let (full_blocks, remainder) = input.as_chunks::<64>();
    for block in full_blocks {
        md5_compress(&mut state, block);
    }

    let mut tail = [0_u8; 128];
    let rem_len = remainder.len();
    if let Some(prefix) = tail.get_mut(..rem_len) {
        prefix.copy_from_slice(remainder);
    }
    if let Some(pad_slot) = tail.get_mut(rem_len) {
        *pad_slot = 0x80;
    }
    let final_len = if rem_len < 56 { 64 } else { 128 };
    let bit_len = (input.len() as u64).wrapping_mul(8);
    if let Some(len_slot) = tail.get_mut(final_len - 8..final_len) {
        len_slot.copy_from_slice(&bit_len.to_le_bytes());
    }
    if let Some(final_slice) = tail.get(..final_len) {
        for block in final_slice.as_chunks::<64>().0 {
            md5_compress(&mut state, block);
        }
    }

    let mut out = [0_u8; 16];
    out[0..4].copy_from_slice(&state[0].to_le_bytes());
    out[4..8].copy_from_slice(&state[1].to_le_bytes());
    out[8..12].copy_from_slice(&state[2].to_le_bytes());
    out[12..16].copy_from_slice(&state[3].to_le_bytes());
    out
}

/// Computes canonical base64 RFC 1321 MD5 (`Content-MD5` header for multipart uploads).
#[must_use]
pub fn md5_base64(input: &[u8]) -> String {
    encode_canonical_base64(&md5_bytes(input))
}
