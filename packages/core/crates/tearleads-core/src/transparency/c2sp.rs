//! C2SP `signed-note`, `tlog-checkpoint`, and `tlog-cosignature` wire codecs
//! and strict Ed25519 verification for external witness interoperability.
//!
//! Ed25519 here is strictly scoped to C2SP external witness interoperability
//! (`c2sp.org/signed-note` `0x01` log note signatures and `0x04` witness
//! `cosignature/v1`). Tearleads clients never accept an Ed25519 note signature
//! in place of the authoritative post-quantum ML-DSA-87 log signature.

use ed25519_dalek::{Signature, Signer as _, SigningKey, VerifyingKey};
use zeroize::Zeroizing;

use super::frame::{digest_from_hex, rfc6962_empty_tree_hash};
use super::leaf::MAX_TRANSPARENCY_SAFE_INT;
use super::{DIGEST_LEN, Digest};
use crate::encode_lower_hex;
use crate::hash::sha256_bytes;
use crate::keying::base64::{decode_canonical_base64_of_length, encode_canonical_base64};
use crate::keying::{KeyingRefusal, KeyingResult, KeyingVerificationCode, refuse};

/// C2SP `signed-note` Ed25519 signature type byte (`0x01`).
pub const C2SP_ED25519_SIG_TYPE: u8 = 0x01;

/// C2SP `tlog-cosignature` timestamped Ed25519 cosignature type byte (`0x04`).
pub const C2SP_COSIGNATURE_V1_SIG_TYPE: u8 = 0x04;

/// Ed25519 public key length in bytes.
pub const ED25519_PUBLIC_KEY_BYTES: usize = 32;

/// Ed25519 secret seed length in bytes.
pub const ED25519_SECRET_KEY_BYTES: usize = 32;

/// Ed25519 signature length in bytes.
pub const ED25519_SIGNATURE_BYTES: usize = 64;

/// C2SP `signed-note` truncated SHA-256 key ID length in bytes.
pub const C2SP_KEY_ID_BYTES: usize = 4;

const C2SP_NOTE_SIG_PREFIX: &str = "\u{2014} ";
const C2SP_MAP_ROOT_PREFIX: &str = "map-root ";
const C2SP_COSIGNATURE_HEADER: &str = "cosignature/v1\n";

fn copy_fixed<const N: usize>(slice: &[u8], label: &str) -> KeyingResult<[u8; N]> {
    slice.try_into().map_err(|_| {
        KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            format!("{label} byte length mismatch"),
        )
    })
}

/// Validates a C2SP `signed-note` key name (non-empty printable ASCII without
/// whitespace or `+`, which delimits vkey fields).
///
/// # Errors
///
/// Refuses with `invalid_shape` if `name` is empty or contains invalid bytes.
pub fn validate_c2sp_key_name(name: &str, label: &str) -> KeyingResult<()> {
    if name.is_empty()
        || !name
            .bytes()
            .all(|byte| matches!(byte, 0x21..=0x7e) && byte != b'+')
    {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{label} must be a non-empty C2SP key name without whitespace or '+'"),
        );
    }
    Ok(())
}

/// Validates a schema-less C2SP `tlog-checkpoint` origin (e.g.
/// `transparency.tearleads.com/v1/prod`).
///
/// # Errors
///
/// Refuses with `invalid_shape` if `origin` is malformed.
pub fn validate_c2sp_origin(origin: &str) -> KeyingResult<()> {
    validate_c2sp_key_name(origin, "transparency checkpoint origin")?;
    if origin.starts_with('/')
        || origin.ends_with('/')
        || origin.contains("://")
        || origin.contains("//")
        || origin.split('/').any(|seg| seg == "." || seg == "..")
    {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "transparency checkpoint origin must be a schema-less canonical path",
        );
    }
    Ok(())
}

/// Canonical body of a C2SP `tlog-checkpoint` note.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct C2spCheckpointNote {
    /// Schema-less URL origin (`logId`), e.g. `transparency.tearleads.com/v1/prod`.
    pub origin: String,
    /// Number of leaves committed by `log_root`.
    pub tree_size: u64,
    /// 32-byte RFC 6962 / RFC 9162 binary Merkle tree root.
    pub log_root: Digest,
    /// Optional Option A+/B verifiable map root extension (`map-root <64-hex>`).
    pub map_root: Option<Digest>,
}

impl C2spCheckpointNote {
    /// Validates note invariants, including `tree_size == 0 => log_root == SHA-256("")`.
    ///
    /// # Errors
    ///
    /// Refuses with `invalid_shape` or `hash_mismatch`.
    pub fn validate(&self) -> KeyingResult<()> {
        validate_c2sp_origin(&self.origin)?;
        if self.tree_size > MAX_TRANSPARENCY_SAFE_INT {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "transparency checkpoint treeSize exceeds safe integer bound",
            );
        }
        if self.tree_size == 0 && self.log_root != rfc6962_empty_tree_hash() {
            return refuse(
                KeyingVerificationCode::HashMismatch,
                "empty transparency checkpoint logRoot must equal RFC 6962 empty tree hash",
            );
        }
        Ok(())
    }

    /// Formats the canonical trailing-newline C2SP `tlog-checkpoint` note body.
    ///
    /// # Errors
    ///
    /// Refuses if the note fails validation.
    pub fn to_note_body(&self) -> KeyingResult<String> {
        self.validate()?;
        let root_b64 = encode_canonical_base64(&self.log_root);
        let mut out = format!("{}\n{}\n{}\n", self.origin, self.tree_size, root_b64);
        if let Some(map_root) = &self.map_root {
            out.push_str(C2SP_MAP_ROOT_PREFIX);
            out.push_str(&encode_lower_hex(map_root));
            out.push('\n');
        }
        Ok(out)
    }

    /// Parses a strict canonical C2SP `tlog-checkpoint` note body.
    ///
    /// # Errors
    ///
    /// Refuses with `invalid_shape` or `hash_mismatch` on malformed lines,
    /// non-canonical numbers/base64, unexpected extensions, or empty-tree root
    /// mismatch.
    pub fn parse(note_body: &str) -> KeyingResult<Self> {
        let Some(trimmed) = note_body.strip_suffix('\n') else {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "C2SP checkpoint note must end with a trailing newline",
            );
        };
        if trimmed.contains('\r') || trimmed.contains("\n\n") {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "C2SP checkpoint note must use LF newlines without blank lines",
            );
        }
        let lines: Vec<&str> = trimmed.split('\n').collect();
        if lines.len() != 3 && lines.len() != 4 {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "C2SP checkpoint note must have 3 core lines and at most 1 map-root line",
            );
        }
        let origin = *lines.first().unwrap_or(&"");
        let size_text = *lines.get(1).unwrap_or(&"");
        let root_b64 = *lines.get(2).unwrap_or(&"");
        let tree_size = parse_canonical_u64(size_text, "C2SP checkpoint treeSize")?;
        let root_bytes =
            decode_canonical_base64_of_length(root_b64, DIGEST_LEN).ok_or_else(|| {
                KeyingRefusal::verification(
                    KeyingVerificationCode::HashMismatch,
                    "C2SP checkpoint root hash must be canonical base64 of 32 bytes",
                )
            })?;
        let log_root: Digest = copy_fixed(&root_bytes, "C2SP checkpoint root hash")?;
        let map_root = if let Some(&ext_line) = lines.get(3) {
            let Some(hex_digest) = ext_line.strip_prefix(C2SP_MAP_ROOT_PREFIX) else {
                return refuse(
                    KeyingVerificationCode::InvalidShape,
                    "C2SP checkpoint note contains an unsupported extension line",
                );
            };
            Some(digest_from_hex(hex_digest).ok_or_else(|| {
                KeyingRefusal::verification(
                    KeyingVerificationCode::HashMismatch,
                    "C2SP checkpoint map-root must be a 64-character lowercase hex hash",
                )
            })?)
        } else {
            None
        };
        let note = Self {
            origin: origin.to_owned(),
            tree_size,
            log_root,
            map_root,
        };
        note.validate()?;
        Ok(note)
    }
}

/// Computes the 4-byte C2SP `signed-note` key ID:
/// `SHA-256(key_name || "\n" || sig_type || public_key)[..4]`.
#[must_use]
pub fn c2sp_key_id(
    key_name: &str,
    sig_type: u8,
    public_key: &[u8; ED25519_PUBLIC_KEY_BYTES],
) -> [u8; C2SP_KEY_ID_BYTES] {
    let mut preimage = Vec::with_capacity(key_name.len() + 2 + ED25519_PUBLIC_KEY_BYTES);
    preimage.extend_from_slice(key_name.as_bytes());
    preimage.push(b'\n');
    preimage.push(sig_type);
    preimage.extend_from_slice(public_key);
    let digest = sha256_bytes(&preimage);
    [
        *digest.first().unwrap_or(&0),
        *digest.get(1).unwrap_or(&0),
        *digest.get(2).unwrap_or(&0),
        *digest.get(3).unwrap_or(&0),
    ]
}

/// Formats a C2SP `signed-note` verifier key (`<name>+<8-hex>+<base64(type||pk)>`).
///
/// # Errors
///
/// Refuses with `invalid_shape` or `invalid_domain` if `key_name` or `sig_type`
/// is invalid.
pub fn format_c2sp_vkey(
    key_name: &str,
    sig_type: u8,
    public_key: &[u8; ED25519_PUBLIC_KEY_BYTES],
) -> KeyingResult<String> {
    validate_c2sp_key_name(key_name, "C2SP vkey name")?;
    if sig_type != C2SP_ED25519_SIG_TYPE && sig_type != C2SP_COSIGNATURE_V1_SIG_TYPE {
        return refuse(
            KeyingVerificationCode::InvalidDomain,
            "C2SP vkey signature type must be 0x01 (Ed25519) or 0x04 (cosignature/v1)",
        );
    }
    let key_id = c2sp_key_id(key_name, sig_type, public_key);
    let mut material = Vec::with_capacity(1 + ED25519_PUBLIC_KEY_BYTES);
    material.push(sig_type);
    material.extend_from_slice(public_key);
    Ok(format!(
        "{key_name}+{}+{}",
        encode_lower_hex(&key_id),
        encode_canonical_base64(&material)
    ))
}

/// Parses and validates a C2SP `signed-note` verifier key string.
///
/// # Errors
///
/// Refuses with `invalid_shape`, `invalid_domain`, or `hash_mismatch`.
pub fn parse_c2sp_vkey(vkey: &str) -> KeyingResult<(String, u8, [u8; ED25519_PUBLIC_KEY_BYTES])> {
    // Use `split_once` twice (not `split('+')`): neither `key_name` nor the
    // 8-hex key ID may contain `+`, while the trailing standard base64 payload
    // legitimately contains `+` characters.
    let Some((key_name, key_id_hex, material_b64)) = vkey
        .split_once('+')
        .and_then(|(name, rest)| rest.split_once('+').map(|(id, mat)| (name, id, mat)))
    else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "C2SP vkey must have '+'-separated name, key ID, and key material",
        );
    };
    validate_c2sp_key_name(key_name, "C2SP vkey name")?;
    if key_id_hex.len() != C2SP_KEY_ID_BYTES * 2
        || !key_id_hex
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "C2SP vkey key ID must be 8 lowercase hex characters",
        );
    }
    let material = decode_canonical_base64_of_length(material_b64, 1 + ED25519_PUBLIC_KEY_BYTES)
        .ok_or_else(|| {
            KeyingRefusal::verification(
                KeyingVerificationCode::InvalidShape,
                "C2SP vkey public key material must be canonical base64 of 33 bytes",
            )
        })?;
    let sig_type = *material.first().unwrap_or(&0);
    if sig_type != C2SP_ED25519_SIG_TYPE && sig_type != C2SP_COSIGNATURE_V1_SIG_TYPE {
        return refuse(
            KeyingVerificationCode::InvalidDomain,
            "C2SP vkey signature type must be 0x01 or 0x04",
        );
    }
    let public_key: [u8; ED25519_PUBLIC_KEY_BYTES] =
        copy_fixed(material.get(1..).unwrap_or(&[]), "C2SP vkey public key")?;
    if key_id_hex != encode_lower_hex(&c2sp_key_id(key_name, sig_type, &public_key)) {
        return refuse(
            KeyingVerificationCode::HashMismatch,
            "C2SP vkey key ID does not match public key hash",
        );
    }
    Ok((key_name.to_owned(), sig_type, public_key))
}

/// Builds the exact byte payload signed by both `ed25519-cosignature-v1` and
/// Option B `tearleads-ml-dsa-87` witnesses:
/// `cosignature/v1\ntime <unix_seconds>\n<exact_note_body>`.
#[must_use]
pub fn c2sp_cosignature_v1_message(timestamp_unix_seconds: u64, note_body: &str) -> String {
    format!("{C2SP_COSIGNATURE_HEADER}time {timestamp_unix_seconds}\n{note_body}")
}

/// Formats a C2SP `signed-note` `0x01` signature line:
/// `— <key_name> <base64(4-byte key_id || 64-byte sig)>\n`.
///
/// # Errors
///
/// Refuses with `invalid_shape` if `key_name` is invalid.
pub fn format_c2sp_note_signature_line(
    key_name: &str,
    key_id: [u8; C2SP_KEY_ID_BYTES],
    signature: &[u8; ED25519_SIGNATURE_BYTES],
) -> KeyingResult<String> {
    validate_c2sp_key_name(key_name, "C2SP signature key name")?;
    let mut payload = Vec::with_capacity(C2SP_KEY_ID_BYTES + ED25519_SIGNATURE_BYTES);
    payload.extend_from_slice(&key_id);
    payload.extend_from_slice(signature);
    Ok(format!(
        "{C2SP_NOTE_SIG_PREFIX}{key_name} {}\n",
        encode_canonical_base64(&payload)
    ))
}

/// Formats a C2SP `cosignature/v1` (`0x04`) witness signature line:
/// `— <witness_name> <base64(4-byte key_id || 8-byte be timestamp || 64-byte sig)>\n`.
///
/// # Errors
///
/// Refuses with `invalid_shape` if `witness_name` is invalid.
pub fn format_c2sp_cosignature_line(
    witness_name: &str,
    key_id: [u8; C2SP_KEY_ID_BYTES],
    timestamp_unix_seconds: u64,
    signature: &[u8; ED25519_SIGNATURE_BYTES],
) -> KeyingResult<String> {
    validate_c2sp_key_name(witness_name, "C2SP cosignature witness name")?;
    let mut payload = Vec::with_capacity(C2SP_KEY_ID_BYTES + 8 + ED25519_SIGNATURE_BYTES);
    payload.extend_from_slice(&key_id);
    payload.extend_from_slice(&timestamp_unix_seconds.to_be_bytes());
    payload.extend_from_slice(signature);
    Ok(format!(
        "{C2SP_NOTE_SIG_PREFIX}{witness_name} {}\n",
        encode_canonical_base64(&payload)
    ))
}

/// Parses one C2SP `cosignature/v1` signature line into
/// `(witness_name, key_id, timestamp_unix_seconds, ed25519_signature)`.
///
/// # Errors
///
/// Refuses with `invalid_shape` if the line format or base64 payload is invalid.
pub fn parse_c2sp_cosignature_line(
    line: &str,
) -> KeyingResult<(
    String,
    [u8; C2SP_KEY_ID_BYTES],
    u64,
    [u8; ED25519_SIGNATURE_BYTES],
)> {
    let trimmed = line.strip_suffix('\n').unwrap_or(line);
    let Some(rest) = trimmed.strip_prefix(C2SP_NOTE_SIG_PREFIX) else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "C2SP cosignature line must start with em-dash and space",
        );
    };
    let Some((witness_name, b64)) = rest.split_once(' ') else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "C2SP cosignature line must separate witness name and base64 payload by one space",
        );
    };
    validate_c2sp_key_name(witness_name, "C2SP cosignature witness name")?;
    let raw =
        decode_canonical_base64_of_length(b64, C2SP_KEY_ID_BYTES + 8 + ED25519_SIGNATURE_BYTES)
            .ok_or_else(|| {
                KeyingRefusal::verification(
                    KeyingVerificationCode::InvalidShape,
                    "C2SP cosignature payload must be canonical base64 of exactly 76 bytes",
                )
            })?;
    let key_id = copy_fixed(
        raw.get(..C2SP_KEY_ID_BYTES).unwrap_or(&[]),
        "C2SP cosignature key ID",
    )?;
    let ts_bytes = copy_fixed(
        raw.get(C2SP_KEY_ID_BYTES..C2SP_KEY_ID_BYTES + 8)
            .unwrap_or(&[]),
        "C2SP cosignature timestamp",
    )?;
    let sig = copy_fixed(
        raw.get(C2SP_KEY_ID_BYTES + 8..).unwrap_or(&[]),
        "C2SP cosignature signature",
    )?;
    let timestamp_unix_seconds = u64::from_be_bytes(ts_bytes);
    if timestamp_unix_seconds > MAX_TRANSPARENCY_SAFE_INT {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "C2SP cosignature timestamp exceeds safe integer bound",
        );
    }
    Ok((witness_name.to_owned(), key_id, timestamp_unix_seconds, sig))
}

/// Derives the 32-byte Ed25519 verifying public key from a 32-byte secret seed
/// (strictly for C2SP witness interoperability).
#[must_use]
pub fn ed25519_public_key_from_seed(
    seed: &[u8; ED25519_SECRET_KEY_BYTES],
) -> [u8; ED25519_PUBLIC_KEY_BYTES] {
    let seed_copy = Zeroizing::new(*seed);
    SigningKey::from_bytes(&seed_copy)
        .verifying_key()
        .to_bytes()
}

/// Signs `message` with a 32-byte Ed25519 secret seed (strictly for C2SP
/// witness interoperability).
#[must_use]
pub fn ed25519_sign(
    seed: &[u8; ED25519_SECRET_KEY_BYTES],
    message: &[u8],
) -> [u8; ED25519_SIGNATURE_BYTES] {
    let seed_copy = Zeroizing::new(*seed);
    SigningKey::from_bytes(&seed_copy).sign(message).to_bytes()
}

/// Checks whether `public_key` is a valid, non-small-order Ed25519 verifying
/// key.
#[must_use]
pub fn ed25519_is_valid_public_key(public_key: &[u8; ED25519_PUBLIC_KEY_BYTES]) -> bool {
    VerifyingKey::from_bytes(public_key).is_ok_and(|vk| !vk.is_weak())
}

/// Verifies an Ed25519 signature strictly (`verify_strict` + non-weak key check,
/// rejecting small-order keys/commitments and non-canonical `S`).
#[must_use]
pub fn ed25519_verify_strict(
    public_key: &[u8; ED25519_PUBLIC_KEY_BYTES],
    message: &[u8],
    signature: &[u8; ED25519_SIGNATURE_BYTES],
) -> bool {
    let Ok(vk) = VerifyingKey::from_bytes(public_key) else {
        return false;
    };
    !vk.is_weak()
        && vk
            .verify_strict(message, &Signature::from_bytes(signature))
            .is_ok()
}

fn parse_canonical_u64(text: &str, label: &str) -> KeyingResult<u64> {
    if text.is_empty()
        || !text.bytes().all(|b| b.is_ascii_digit())
        || (text.len() > 1 && text.starts_with('0'))
    {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{label} must be a canonical non-negative decimal integer"),
        );
    }
    text.parse::<u64>().map_err(|_| {
        KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            format!("{label} overflows u64"),
        )
    })
}
