//! Encrypted Blob Store v2 wire envelope header serialization and parsing
//! matching `packages/client-sdk/src/data/blobs/encryptedBlobEnvelope.ts`.

use std::borrow::Cow;

use serde_json::Value;
use tearleads_core::canonical::{CanonicalJson, CanonicalNumber, CanonicalObject};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};

pub use super::stream::{
    BlobDecryptContext, chunk_additional_data, decrypt_blob_range, derive_chunk_iv,
    encrypt_blob_bytes,
};
use super::{BlobByteSource, BlobError};

/// Format identifier stored in the v2 JSON header.
pub const ENCRYPTED_BLOB_STORE_FORMAT: &str = "tearleads.local-blob-store.encrypted";
/// Wire version number (`2`).
pub const ENCRYPTED_BLOB_STORE_VERSION: u32 = 2;
/// Fixed plaintext chunk size (`5 MiB`).
pub const ENCRYPTED_BLOB_CHUNK_SIZE: usize = 5 * 1024 * 1024;
/// AES-256-GCM authentication tag length in bytes (`16`).
pub const AES_GCM_TAG_BYTES: usize = 16;
/// AES-256-GCM base IV length in bytes (`12`).
pub const AES_GCM_IV_BYTES: usize = 12;
/// Default PBKDF2-HMAC-SHA256 iteration count (`310,000`).
pub const DEFAULT_BLOB_KDF_ITERATIONS: u32 = 310_000;
/// Maximum allowed JSON header byte length (`64 KiB`).
pub const MAX_BLOB_HEADER_BYTES: usize = 64 * 1024;
/// Upper bound on PBKDF2 iterations accepted from a blob envelope (matching
/// `.tbu` v19 `MAX_BACKUP_KDF_ITERATIONS`) to prevent tampered-blob CPU stalls.
pub const MAX_BLOB_KDF_ITERATIONS: u32 = 10_000_000;
/// ASCII magic prefix (`39` bytes).
pub const ENCRYPTED_BLOB_MAGIC: &[u8] = b"tearleads.local-blob-store.encrypted.v2";

const HEADER_LENGTH_BYTES: usize = 4;
const CIPHER_AES_256_GCM: &str = "aes-256-gcm";
const KDF_PBKDF2_SHA256: &str = "pbkdf2-sha256";

/// PBKDF2-SHA256 key derivation parameters carried inside an encrypted v2 header.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyDerivationEnvelope {
    /// Always `"pbkdf2-sha256"`.
    pub name: String,
    /// Positive iteration count (`>= 1`).
    pub iterations: u32,
    /// Canonical base64 salt string.
    pub salt: String,
}

impl KeyDerivationEnvelope {
    /// Builds the deterministic v2 namespace-bound KDF envelope matching
    /// `createKeyDerivationEnvelope`.
    ///
    /// # Errors
    /// Returns [`BlobError::InvalidInput`] if `namespace` is empty or
    /// `iterations == 0`.
    pub fn for_namespace(namespace: &str, iterations: u32) -> Result<Self, BlobError> {
        if namespace.is_empty() {
            return Err(BlobError::InvalidInput(
                "Encrypted blob store namespace must be non-empty.".to_owned(),
            ));
        }
        if iterations == 0 {
            return Err(BlobError::InvalidInput(
                "Encrypted blob store KDF iterations must be a positive integer.".to_owned(),
            ));
        }
        let salt_text =
            format!("tearleads.local-opfs-blob-store.v2.{CIPHER_AES_256_GCM}.{namespace}");
        Ok(Self {
            name: KDF_PBKDF2_SHA256.to_owned(),
            iterations,
            salt: encode_canonical_base64(salt_text.as_bytes()),
        })
    }

    /// Decodes the base64 salt bytes.
    ///
    /// # Errors
    /// Returns [`BlobError::Integrity`] if `salt` is invalid or empty.
    pub fn salt_bytes(&self) -> Result<Vec<u8>, BlobError> {
        let bytes = decode_canonical_base64(&self.salt).ok_or_else(|| {
            BlobError::Integrity(
                "Encrypted blob store keyDerivation.salt must be base64.".to_owned(),
            )
        })?;
        if bytes.is_empty() {
            return Err(BlobError::Integrity(
                "Encrypted blob store key derivation salt is empty.".to_owned(),
            ));
        }
        Ok(bytes)
    }
}

/// Decoded JSON header of an encrypted v2 blob.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EncryptedBlobEnvelope {
    /// Total AES-GCM chunks (`max(1, ceil(plaintext_byte_length / chunk_size))`).
    pub chunk_count: u32,
    /// Fixed chunk plaintext ceiling (`5 MiB`).
    pub chunk_size: usize,
    /// Always `"aes-256-gcm"`.
    pub cipher: String,
    /// Always `"tearleads.local-blob-store.encrypted"`.
    pub format: String,
    /// Canonical base64 12-byte base IV.
    pub iv: String,
    /// Present when encrypted with a PBKDF2 passphrase; `None` for raw 32-byte keys.
    pub key_derivation: Option<KeyDerivationEnvelope>,
    /// Total unencrypted payload length in bytes.
    pub plaintext_byte_length: u64,
    /// Always `2`.
    pub version: u32,
}

/// Parsed v2 envelope prefix and exact wire offsets.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedEncryptedBlobEnvelope {
    /// Total expected encrypted byte length (prefix + plaintext + tags).
    pub encrypted_byte_length: u64,
    /// Validated envelope metadata.
    pub envelope: EncryptedBlobEnvelope,
    /// Raw JSON header bytes bound into every chunk's AAD.
    pub header_bytes: Vec<u8>,
    /// Decoded 12-byte base IV.
    pub iv: [u8; AES_GCM_IV_BYTES],
    /// Byte offset where chunk `0` ciphertext begins (`39 + 4 + header_bytes.len()`).
    pub prefix_byte_length: u64,
}

/// Computes `max(1, ceil(plaintext_byte_length / 5 MiB))`, matching `getChunkCount`.
///
/// # Errors
/// Returns [`BlobError::InvalidInput`] if the chunk count exceeds `u32::MAX`.
pub fn get_chunk_count(plaintext_byte_length: u64) -> Result<u32, BlobError> {
    let chunk_size = u64::try_from(ENCRYPTED_BLOB_CHUNK_SIZE).unwrap_or(1);
    let count = plaintext_byte_length.div_ceil(chunk_size).max(1);
    u32::try_from(count).map_err(|_| {
        BlobError::InvalidInput("Encrypted blob store chunk count exceeds u32::MAX.".to_owned())
    })
}

/// Computes the exact plaintext byte length of chunk `chunk_index`.
///
/// # Errors
/// Returns [`BlobError::InvalidInput`] if `chunk_index >= chunk_count`.
pub fn get_chunk_plaintext_byte_length(
    plaintext_byte_length: u64,
    chunk_index: u32,
) -> Result<usize, BlobError> {
    let chunk_count = get_chunk_count(plaintext_byte_length)?;
    if chunk_index >= chunk_count {
        return Err(BlobError::InvalidInput(
            "Encrypted blob store chunk index is invalid.".to_owned(),
        ));
    }
    if chunk_index + 1 < chunk_count {
        return Ok(ENCRYPTED_BLOB_CHUNK_SIZE);
    }
    let chunk_size = u64::try_from(ENCRYPTED_BLOB_CHUNK_SIZE).unwrap_or(1);
    let rem = plaintext_byte_length.saturating_sub(u64::from(chunk_index) * chunk_size);
    usize::try_from(rem).map_err(|_| {
        BlobError::InvalidInput("Encrypted blob store chunk length overflow.".to_owned())
    })
}

#[allow(clippy::cast_precision_loss)]
fn canonical_u64(v: u64) -> Result<CanonicalJson<'static>, BlobError> {
    CanonicalNumber::new(v as f64)
        .map(CanonicalJson::Number)
        .map_err(|_| BlobError::InvalidInput("non-finite JSON number".to_owned()))
}

/// Serializes `envelope` into `(header_bytes, prefix_bytes)` matching
/// `serializeEncryptedBlobEnvelope`.
///
/// # Errors
/// Returns [`BlobError::InvalidInput`] if the serialized JSON exceeds `64 KiB`.
pub fn serialize_encrypted_blob_envelope(
    envelope: &EncryptedBlobEnvelope,
) -> Result<(Vec<u8>, Vec<u8>), BlobError> {
    let kdf_val = match &envelope.key_derivation {
        None => CanonicalJson::Null,
        Some(kdf) => {
            let obj = CanonicalObject::from_entries(vec![
                (
                    Cow::Borrowed("iterations"),
                    canonical_u64(u64::from(kdf.iterations))?,
                ),
                (
                    Cow::Borrowed("name"),
                    CanonicalJson::from(kdf.name.as_str()),
                ),
                (
                    Cow::Borrowed("salt"),
                    CanonicalJson::from(kdf.salt.as_str()),
                ),
            ])
            .map_err(|e| BlobError::InvalidInput(e.to_string()))?;
            CanonicalJson::Object(obj)
        }
    };
    let obj = CanonicalObject::from_entries(vec![
        (
            Cow::Borrowed("chunkCount"),
            canonical_u64(u64::from(envelope.chunk_count))?,
        ),
        (
            Cow::Borrowed("chunkSize"),
            canonical_u64(u64::try_from(envelope.chunk_size).unwrap_or(0))?,
        ),
        (
            Cow::Borrowed("cipher"),
            CanonicalJson::from(envelope.cipher.as_str()),
        ),
        (
            Cow::Borrowed("format"),
            CanonicalJson::from(envelope.format.as_str()),
        ),
        (
            Cow::Borrowed("iv"),
            CanonicalJson::from(envelope.iv.as_str()),
        ),
        (Cow::Borrowed("keyDerivation"), kdf_val),
        (
            Cow::Borrowed("plaintextByteLength"),
            canonical_u64(envelope.plaintext_byte_length)?,
        ),
        (
            Cow::Borrowed("version"),
            canonical_u64(u64::from(envelope.version))?,
        ),
    ])
    .map_err(|e| BlobError::InvalidInput(e.to_string()))?;
    let header_bytes = CanonicalJson::Object(obj)
        .to_canonical_string()
        .into_bytes();
    if header_bytes.len() > MAX_BLOB_HEADER_BYTES {
        return Err(BlobError::InvalidInput(
            "Encrypted blob store header is too large.".to_owned(),
        ));
    }
    let header_len = u32::try_from(header_bytes.len()).map_err(|_| {
        BlobError::InvalidInput("Encrypted blob store header is too large.".to_owned())
    })?;
    let mut prefix_bytes =
        Vec::with_capacity(ENCRYPTED_BLOB_MAGIC.len() + HEADER_LENGTH_BYTES + header_bytes.len());
    prefix_bytes.extend_from_slice(ENCRYPTED_BLOB_MAGIC);
    prefix_bytes.extend_from_slice(&header_len.to_be_bytes());
    prefix_bytes.extend_from_slice(&header_bytes);
    Ok((header_bytes, prefix_bytes))
}

fn read_json_str<'a>(
    obj: &'a serde_json::Map<String, Value>,
    key: &str,
) -> Result<&'a str, BlobError> {
    obj.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| BlobError::Integrity(format!("Encrypted blob header missing string {key}.")))
}

fn read_json_u64(obj: &serde_json::Map<String, Value>, key: &str) -> Result<u64, BlobError> {
    obj.get(key).and_then(Value::as_u64).ok_or_else(|| {
        BlobError::Integrity(format!("Encrypted blob header invalid integer {key}."))
    })
}

fn parse_kdf_envelope(value: Option<&Value>) -> Result<Option<KeyDerivationEnvelope>, BlobError> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Object(map)) => {
            let name = read_json_str(map, "name")?;
            if name != KDF_PBKDF2_SHA256 {
                return Err(BlobError::Integrity(
                    "Encrypted blob store key derivation is unsupported.".to_owned(),
                ));
            }
            let iterations_u64 = read_json_u64(map, "iterations")?;
            let iterations = u32::try_from(iterations_u64)
                .ok()
                .filter(|&n| (1..=MAX_BLOB_KDF_ITERATIONS).contains(&n))
                .ok_or_else(|| {
                    BlobError::Integrity(
                        "Encrypted blob store keyDerivation.iterations is invalid.".to_owned(),
                    )
                })?;
            let salt = read_json_str(map, "salt")?;
            let kdf = KeyDerivationEnvelope {
                name: name.to_owned(),
                iterations,
                salt: salt.to_owned(),
            };
            let _ = kdf.salt_bytes()?;
            Ok(Some(kdf))
        }
        Some(_) => Err(BlobError::Integrity(
            "Encrypted blob store keyDerivation must be an object.".to_owned(),
        )),
    }
}

fn parse_header_json(
    header_bytes: &[u8],
) -> Result<(EncryptedBlobEnvelope, [u8; AES_GCM_IV_BYTES]), BlobError> {
    let text = std::str::from_utf8(header_bytes).map_err(|_| {
        BlobError::Integrity("Encrypted blob store header is invalid UTF-8.".to_owned())
    })?;
    let parsed: Value = serde_json::from_str(text).map_err(|_| {
        BlobError::Integrity("Encrypted blob store header is invalid JSON.".to_owned())
    })?;
    let Some(map) = parsed.as_object() else {
        return Err(BlobError::Integrity(
            "Encrypted blob store header must be an object.".to_owned(),
        ));
    };
    if read_json_str(map, "format")? != ENCRYPTED_BLOB_STORE_FORMAT {
        return Err(BlobError::Integrity(
            "Encrypted blob store payload format is invalid.".to_owned(),
        ));
    }
    if read_json_u64(map, "version")? != u64::from(ENCRYPTED_BLOB_STORE_VERSION) {
        return Err(BlobError::Integrity(
            "Encrypted blob store payload version is invalid.".to_owned(),
        ));
    }
    let chunk_size_u64 = read_json_u64(map, "chunkSize")?;
    if chunk_size_u64 != u64::try_from(ENCRYPTED_BLOB_CHUNK_SIZE).unwrap_or(0) {
        return Err(BlobError::Integrity(
            "Encrypted blob store payload chunk size is invalid.".to_owned(),
        ));
    }
    let cipher = read_json_str(map, "cipher")?;
    if cipher != CIPHER_AES_256_GCM {
        return Err(BlobError::Integrity(format!(
            "Unsupported encrypted blob store cipher: {cipher}"
        )));
    }
    let plaintext_byte_length = read_json_u64(map, "plaintextByteLength")?;
    let expected_chunks =
        get_chunk_count(plaintext_byte_length).map_err(|e| BlobError::Integrity(e.to_string()))?;
    let chunk_count_u64 = read_json_u64(map, "chunkCount")?;
    if chunk_count_u64 != u64::from(expected_chunks) {
        return Err(BlobError::Integrity(
            "Encrypted blob store payload chunk count is invalid.".to_owned(),
        ));
    }
    let iv_str = read_json_str(map, "iv")?;
    let iv_bytes = decode_canonical_base64(iv_str).ok_or_else(|| {
        BlobError::Integrity("Encrypted blob store header.iv must be base64.".to_owned())
    })?;
    let Ok(iv) = <[u8; AES_GCM_IV_BYTES]>::try_from(iv_bytes.as_slice()) else {
        return Err(BlobError::Integrity(
            "Encrypted blob store payload IV is invalid.".to_owned(),
        ));
    };
    let key_derivation = parse_kdf_envelope(map.get("keyDerivation"))?;
    Ok((
        EncryptedBlobEnvelope {
            chunk_count: expected_chunks,
            chunk_size: ENCRYPTED_BLOB_CHUNK_SIZE,
            cipher: cipher.to_owned(),
            format: ENCRYPTED_BLOB_STORE_FORMAT.to_owned(),
            iv: iv_str.to_owned(),
            key_derivation,
            plaintext_byte_length,
            version: ENCRYPTED_BLOB_STORE_VERSION,
        },
        iv,
    ))
}

/// Reads and validates the v2 encrypted blob header prefix from `source`,
/// checking exact total encrypted byte length before returning.
///
/// # Errors
/// Returns [`BlobError::Integrity`] on bad magic, invalid header, or length mismatch.
pub fn read_encrypted_blob_envelope<S: BlobByteSource + ?Sized>(
    source: &S,
) -> Result<ParsedEncryptedBlobEnvelope, BlobError> {
    let fixed_prefix_len = ENCRYPTED_BLOB_MAGIC.len() + HEADER_LENGTH_BYTES;
    let fixed_prefix_u64 = u64::try_from(fixed_prefix_len).unwrap_or(u64::MAX);
    if source.byte_length() < fixed_prefix_u64 {
        return Err(BlobError::Integrity(
            "Encrypted blob store payload is too short.".to_owned(),
        ));
    }
    let fixed_prefix = source.read_range(0, fixed_prefix_len)?;
    if fixed_prefix.get(..ENCRYPTED_BLOB_MAGIC.len()) != Some(ENCRYPTED_BLOB_MAGIC) {
        return Err(BlobError::Integrity(
            "Encrypted blob store payload format is invalid.".to_owned(),
        ));
    }
    let len_slice = fixed_prefix
        .get(ENCRYPTED_BLOB_MAGIC.len()..fixed_prefix_len)
        .ok_or_else(|| {
            BlobError::Integrity("Encrypted blob store payload is too short.".to_owned())
        })?;
    let Ok(len_arr) = <[u8; 4]>::try_from(len_slice) else {
        return Err(BlobError::Integrity(
            "Encrypted blob store header length is invalid.".to_owned(),
        ));
    };
    let header_len = usize::try_from(u32::from_be_bytes(len_arr)).unwrap_or(usize::MAX);
    if header_len == 0 || header_len > MAX_BLOB_HEADER_BYTES {
        return Err(BlobError::Integrity(
            "Encrypted blob store header length is invalid.".to_owned(),
        ));
    }
    let prefix_byte_length = fixed_prefix_u64
        .checked_add(u64::try_from(header_len).unwrap_or(u64::MAX))
        .ok_or_else(|| {
            BlobError::Integrity("Encrypted blob store payload is truncated.".to_owned())
        })?;
    if source.byte_length() < prefix_byte_length {
        return Err(BlobError::Integrity(
            "Encrypted blob store payload is truncated.".to_owned(),
        ));
    }
    let header_bytes = source.read_range(fixed_prefix_u64, header_len)?;
    let (envelope, iv) = parse_header_json(&header_bytes)?;
    let tags_bytes = u64::from(envelope.chunk_count)
        .checked_mul(u64::try_from(AES_GCM_TAG_BYTES).unwrap_or(16))
        .ok_or_else(|| {
            BlobError::Integrity("Encrypted blob store payload length is invalid.".to_owned())
        })?;
    let encrypted_byte_length = prefix_byte_length
        .checked_add(envelope.plaintext_byte_length)
        .and_then(|n| n.checked_add(tags_bytes))
        .ok_or_else(|| {
            BlobError::Integrity("Encrypted blob store payload length is invalid.".to_owned())
        })?;
    if source.byte_length() != encrypted_byte_length {
        return Err(BlobError::Integrity(
            "Encrypted blob store payload length is invalid.".to_owned(),
        ));
    }
    Ok(ParsedEncryptedBlobEnvelope {
        encrypted_byte_length,
        envelope,
        header_bytes,
        iv,
        prefix_byte_length,
    })
}
