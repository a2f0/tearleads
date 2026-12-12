//! The field readers of the user device verifiers: `userDeviceStateFields.ts`
//! and `sealedDeviceField.ts` of `@tearleads/crypto`, message for message.

use crate::encode_lower_hex;
use crate::hash::sha256_bytes;
use crate::keying::base64::{decode_canonical_base64, decode_canonical_base64_of_length};
use crate::keying::limits::{
    ML_DSA87_PUBLIC_KEY_BYTES, ML_KEM1024_PUBLIC_KEY_BYTES,
    SEALED_USER_DEVICE_FIELD_OVERHEAD_BYTES as SEALED_OVERHEAD_BYTES,
};
use crate::keying::reader::read_string;
use crate::keying::{JsRecord, JsValue, KeyingRefusal, KeyingResult, KeyingVerificationCode};
use crate::pqc::ml_kem1024_is_valid_public_key;

fn invalid_shape(message: String) -> KeyingRefusal {
    KeyingRefusal::verification(KeyingVerificationCode::InvalidShape, message)
}

/// `toFingerprint`: the SHA-256 of `bytes` in lowercase hex, which is how a
/// signed state names a public key.
#[must_use]
pub fn fingerprint(bytes: &[u8]) -> String {
    encode_lower_hex(&sha256_bytes(bytes))
}

/// Whether `text` is a version 4 UUID in lowercase, as `isUuidV4String` of
/// `@tearleads/validators` accepts one.
#[must_use]
pub fn is_uuid_v4(text: &str) -> bool {
    text.len() == 36
        && text.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            14 => byte == b'4',
            19 => matches!(byte, b'8' | b'9' | b'a' | b'b'),
            _ => matches!(byte, b'0'..=b'9' | b'a'..=b'f'),
        })
}

/// `readUuid`: a lowercase version 4 UUID.
///
/// # Errors
///
/// `invalid_shape` unless the property is a string that is not empty, then
/// unless it is such an id.
pub fn read_uuid<'t>(record: JsRecord<'t>, key: &str, label: &str) -> KeyingResult<&'t str> {
    match read_string(record, key, label)?.well_formed() {
        Some(text) if is_uuid_v4(text) => Ok(text),
        _ => Err(invalid_shape(format!(
            "{label}.{key} must be a lowercase UUIDv4"
        ))),
    }
}

/// Whether `text` is canonical base64 of exactly `bytes` bytes, decided
/// without decoding it: an envelope's ciphertext and a keyring's sealed
/// entries are long, and only their spelling is judged here.
#[must_use]
pub fn is_canonical_base64_of_length(text: &str, bytes: usize) -> bool {
    let spelled = text.as_bytes();
    if bytes.div_ceil(3).checked_mul(4) != Some(spelled.len()) {
        return false;
    }
    let padding = (3 - bytes % 3) % 3;
    let (data, pad) = spelled.split_at(spelled.len() - padding);
    // The last character before padding carries spare bits, which the
    // canonical spelling leaves zero: two of them for one byte of padding,
    // four for two.
    let spare_bits_are_zero = match (padding, data.last().and_then(|last| sextet(*last))) {
        (0, _) => true,
        (1, Some(last)) => last.trailing_zeros() >= 2,
        (_, Some(last)) => last.trailing_zeros() >= 4,
        (_, None) => false,
    };
    spare_bits_are_zero
        && pad.iter().all(|byte| *byte == b'=')
        && data.iter().all(|byte| sextet(*byte).is_some())
}

/// `readFixedBase64` and `readSizedBase64`: canonical base64 of exactly
/// `bytes` bytes, returned as the string read.
///
/// # Errors
///
/// `invalid_shape` for anything else.
pub fn read_base64_of_length<'t>(
    record: JsRecord<'t>,
    key: &str,
    label: &str,
    bytes: usize,
) -> KeyingResult<&'t str> {
    let text = record.get(key).well_formed_str();
    match text.filter(|text| is_canonical_base64_of_length(text, bytes)) {
        Some(text) => Ok(text),
        None => Err(invalid_shape(format!(
            "{label}.{key} must be canonical base64 of {bytes} bytes"
        ))),
    }
}

/// The suite of a public key a state names by fingerprint.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeySuite {
    /// A signing key.
    MlDsa87,
    /// An encapsulation key.
    MlKem1024,
}

/// A public key read from a link and proven against its signed fingerprint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FingerprintedKey<'t> {
    /// The key in canonical base64, as the link spells it.
    pub base64: &'t str,
    /// The key's bytes.
    pub bytes: Vec<u8>,
}

/// Why `readFingerprintedKey` refused, and whether it had hashed the key by
/// then. The TypeScript reads a link's added keys concurrently and reports
/// the refusal that settles first: one reached before a key is hashed settles
/// ahead of one reached after.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyRefusal {
    /// Whether the refusal followed the key's digest.
    pub after_digest: bool,
    /// The refusal.
    pub refusal: KeyingRefusal,
}

/// `readFingerprintedKey`: a canonical base64 public key that `fingerprint`
/// names. An ML-KEM key must also be one encapsulation accepts.
///
/// # Errors
///
/// `invalid_shape` for a value that is not canonical base64 of the suite's key
/// length, or an ML-KEM key with a coefficient out of range; `hash_mismatch`
/// for a key `fingerprint` does not name.
pub fn read_fingerprinted_key<'t>(
    suite: KeySuite,
    fingerprint_hex: &str,
    label: &str,
    value: JsValue<'t>,
) -> Result<FingerprintedKey<'t>, KeyRefusal> {
    let length = match suite {
        KeySuite::MlDsa87 => ML_DSA87_PUBLIC_KEY_BYTES,
        KeySuite::MlKem1024 => ML_KEM1024_PUBLIC_KEY_BYTES,
    };
    let before = |message: String| KeyRefusal {
        after_digest: false,
        refusal: invalid_shape(message),
    };
    let read = value
        .well_formed_str()
        .and_then(|text| Some((text, decode_canonical_base64_of_length(text, length)?)));
    let Some((base64, bytes)) = read else {
        return Err(before(format!(
            "{label} must be canonical base64 of {length} bytes"
        )));
    };
    if suite == KeySuite::MlKem1024 && !ml_kem1024_is_valid_public_key(&bytes) {
        return Err(before(format!("{label} has invalid ML-KEM coefficients")));
    }
    if fingerprint(&bytes) != fingerprint_hex {
        return Err(KeyRefusal {
            after_digest: true,
            refusal: KeyingRefusal::verification(
                KeyingVerificationCode::HashMismatch,
                format!("{label} does not match its signed fingerprint"),
            ),
        });
    }
    Ok(FingerprintedKey { base64, bytes })
}

fn sextet(byte: u8) -> Option<u8> {
    match byte {
        b'A'..=b'Z' => Some(byte - b'A'),
        b'a'..=b'z' => Some(byte - b'a' + 26),
        b'0'..=b'9' => Some(byte - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

/// Whether `atob(text)` returns: the forgiving base64 decode of the HTML
/// standard, which skips ASCII whitespace, takes padding or leaves it, and
/// ignores the spare bits of the last character.
#[must_use]
pub fn atob_accepts(text: &str) -> bool {
    let mut data: Vec<u8> = text
        .bytes()
        .filter(|byte| !matches!(byte, b'\t' | b'\n' | 0x0c | b'\r' | b' '))
        .collect();
    if data.len().is_multiple_of(4) {
        for _ in 0..2 {
            if data.last() == Some(&b'=') {
                data.pop();
            }
        }
    }
    data.len() % 4 != 1 && data.iter().all(|byte| sextet(*byte).is_some())
}

/// `readSealedDeviceField`: a sealed label or descriptor, which is canonical
/// base64 of an IV, 1 to `max_plaintext_bytes` bytes, and a tag. Returned as
/// the string read.
///
/// # Errors
///
/// `invalid_shape`, in the TypeScript's three wordings: for a value that is
/// no string or is longer than a sealed value can be, for one `atob` refuses,
/// and for one that is not the canonical spelling of a value of a permitted
/// length.
pub fn read_sealed_device_field<'t>(
    value: JsValue<'t>,
    label: &str,
    max_plaintext_bytes: usize,
) -> KeyingResult<&'t str> {
    let max_sealed_bytes = SEALED_OVERHEAD_BYTES + max_plaintext_bytes;
    let within = |units: usize| units <= max_sealed_bytes.div_ceil(3) * 4;
    if !value.is_string() {
        return Err(invalid_shape(format!("{label} must be a bounded string")));
    }
    // A string with a lone surrogate has no `str`; `atob` refuses it.
    let Some(text) = value.well_formed_str() else {
        let bounded = value
            .as_string()
            .is_some_and(|ill_formed| within(ill_formed.utf16_len()));
        let problem = if bounded {
            "base64"
        } else {
            "a bounded string"
        };
        return Err(invalid_shape(format!("{label} must be {problem}")));
    };
    if !within(text.encode_utf16().count()) {
        return Err(invalid_shape(format!("{label} must be a bounded string")));
    }
    if !atob_accepts(text) {
        return Err(invalid_shape(format!("{label} must be base64")));
    }
    let canonical = decode_canonical_base64(text).is_some_and(|bytes| {
        bytes.len() > SEALED_OVERHEAD_BYTES && bytes.len() <= max_sealed_bytes
    });
    if !canonical {
        return Err(invalid_shape(format!(
            "{label} must be a canonical sealed value"
        )));
    }
    Ok(text)
}
