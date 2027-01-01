//! Cryptographic key-file parsing, composite key derivation, AES-KDF,
//! Argon2d/Argon2id KDF, and AES-256-CBC / `ChaCha20` outer payload ciphers.

use aes::Aes256;
use argon2::{Algorithm, Argon2, AssociatedData, ParamsBuilder, Version};
use chacha20::ChaCha20;
use cipher::block_padding::Pkcs7;
use cipher::{
    BlockCipherEncrypt, BlockModeDecrypt, BlockModeEncrypt, KeyInit, KeyIvInit, StreamCipher,
};
use sha2::{Digest, Sha256, Sha512};
use subtle::ConstantTimeEq;
use tearleads_core::keying::base64::decode_canonical_base64;
use zeroize::{Zeroize, Zeroizing};

use crate::keepass::xml::parse_xml;
use crate::keepass::{KeepassError, KeepassErrorKind};

type Aes256CbcEnc = cbc::Encryptor<Aes256>;
type Aes256CbcDec = cbc::Decryptor<Aes256>;

/// Safety cap on AES-KDF rounds (`100_000_000`) to prevent `DoS` from malicious files.
const MAX_AES_KDF_ROUNDS: u64 = 100_000_000;
/// Safety cap on Argon2 memory (`1 GiB`, covering `KeePassXC`'s 1 GiB slider option).
const MAX_ARGON2_MEMORY_BYTES: u64 = 1024 * 1024 * 1024;
/// Safety cap on Argon2 iterations (`1_000`).
const MAX_ARGON2_ITERATIONS: u64 = 1_000;
/// Safety cap on combined Argon2 work (`memory_bytes * iterations <= 32 GiB`).
const MAX_ARGON2_WORK_BYTES_ITERS: u64 = 32 * 1024 * 1024 * 1024;
/// Safety cap on Argon2 parallelism (`64`).
const MAX_ARGON2_PARALLELISM: u32 = 64;

/// Supported outer payload ciphers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum OuterCipher {
    /// AES-256-CBC with PKCS7 padding (`31c1f2e6-bf71-4350-be58-05216afc5aff`).
    Aes256Cbc,
    /// RFC 8439 `ChaCha20` (`d6038a2b-8b6f-4cb5-a524-339a31dbb59a`).
    ChaCha20,
}

/// Builds the 32-byte KDBX composite key from optional password and key file.
pub(crate) fn build_composite_key(
    password: Option<&str>,
    key_file: Option<&[u8]>,
) -> Result<Zeroizing<[u8; 32]>, KeepassError> {
    let mut hasher = Sha256::new();
    let mut any = false;
    if let Some(pw) = password {
        let mut pw_hash = Sha256::digest(pw.as_bytes());
        hasher.update(pw_hash.as_slice());
        pw_hash.as_mut_slice().zeroize();
        any = true;
    }
    if let Some(kf) = key_file {
        let kf_hash = parse_key_file(kf)?;
        hasher.update(kf_hash);
        any = true;
    }
    if !any {
        return Err(KeepassError::new(
            KeepassErrorKind::NoCredentials,
            "A master password or key file is required.",
        ));
    }
    let digest = hasher.finalize();
    let mut out = Zeroizing::new([0_u8; 32]);
    out.copy_from_slice(&digest);
    Ok(out)
}

/// Parses a `KeePass` key file (XML v1.0, XML v2.0 with hash check, 32-byte raw,
/// 64-char ASCII hex, or arbitrary file fallback via SHA-256).
pub(crate) fn parse_key_file(raw: &[u8]) -> Result<Zeroizing<[u8; 32]>, KeepassError> {
    if let Ok(text) = std::str::from_utf8(raw) {
        let trimmed = text.trim_start_matches('\u{FEFF}').trim_start();
        if trimmed.starts_with('<')
            && let Some(parsed) = try_parse_xml_key_file(trimmed)?
        {
            return Ok(parsed);
        }
    }
    if raw.len() == 32 {
        let mut out = Zeroizing::new([0_u8; 32]);
        out.copy_from_slice(raw);
        return Ok(out);
    }
    if raw.len() == 64
        && let Some(decoded) = decode_hex_32(raw)
    {
        return Ok(decoded);
    }
    let digest = Sha256::digest(raw);
    let mut out = Zeroizing::new([0_u8; 32]);
    out.copy_from_slice(&digest);
    Ok(out)
}

fn try_parse_xml_key_file(text: &str) -> Result<Option<Zeroizing<[u8; 32]>>, KeepassError> {
    let Ok(root) = parse_xml(text) else {
        return Ok(None);
    };
    if root.name != "KeyFile" {
        return Ok(None);
    }
    let version = root
        .child("Meta")
        .and_then(|m| m.child_text("Version"))
        .map_or("1.0", str::trim);
    let Some(data_el) = root.child("Key").and_then(|k| k.child("Data")) else {
        return Err(KeepassError::new(
            KeepassErrorKind::Corrupt,
            "The key file XML is missing <Key><Data>.",
        ));
    };
    let compact: String = data_el
        .text
        .chars()
        .filter(|ch| !ch.is_whitespace())
        .collect();
    if version.starts_with("2.") {
        let key_bytes = decode_hex_32(compact.as_bytes()).ok_or_else(|| {
            KeepassError::new(
                KeepassErrorKind::Corrupt,
                "The XML v2 key file does not contain a 64-character hex key.",
            )
        })?;
        if let Some(expected_hex) = data_el.attr("Hash") {
            let expected = decode_hex_4(expected_hex.trim().as_bytes()).ok_or_else(|| {
                KeepassError::new(
                    KeepassErrorKind::Corrupt,
                    "The XML v2 key file carries an invalid Hash attribute.",
                )
            })?;
            let actual = Sha256::digest(key_bytes.as_slice());
            let actual_prefix = actual.get(..4).unwrap_or(&[]);
            if !bool::from(actual_prefix.ct_eq(&expected)) {
                return Err(KeepassError::new(
                    KeepassErrorKind::Corrupt,
                    "The XML v2 key file hash check failed.",
                ));
            }
        }
        return Ok(Some(key_bytes));
    }
    let decoded = decode_canonical_base64(&compact).ok_or_else(|| {
        KeepassError::new(
            KeepassErrorKind::Corrupt,
            "The XML v1 key file does not contain valid base64.",
        )
    })?;
    if decoded.len() != 32 {
        return Err(KeepassError::new(
            KeepassErrorKind::Corrupt,
            "The XML v1 key file must decode to 32 bytes.",
        ));
    }
    let mut out = Zeroizing::new([0_u8; 32]);
    out.copy_from_slice(&decoded);
    Ok(Some(out))
}

/// Decodes one ASCII hexadecimal nibble (`0-9`, `a-f`, `A-F`).
#[must_use]
pub(crate) fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn decode_hex_exact<const N: usize>(hex: &[u8]) -> Option<[u8; N]> {
    if hex.len() != N * 2 {
        return None;
    }
    let mut out = [0_u8; N];
    for (idx, slot) in out.iter_mut().enumerate() {
        let hi = hex_nibble(*hex.get(idx * 2)?)?;
        let lo = hex_nibble(*hex.get(idx * 2 + 1)?)?;
        *slot = (hi << 4) | lo;
    }
    Some(out)
}

fn decode_hex_32(hex: &[u8]) -> Option<Zeroizing<[u8; 32]>> {
    decode_hex_exact::<32>(hex).map(Zeroizing::new)
}

fn decode_hex_4(hex: &[u8]) -> Option<[u8; 4]> {
    decode_hex_exact::<4>(hex)
}

/// Runs `KeePass` AES-KDF (`rounds` iterations of AES-256-ECB on both 16-byte halves).
pub(crate) fn derive_aes_kdf(
    composite_key: &[u8; 32],
    seed: &[u8],
    rounds: u64,
) -> Result<Zeroizing<[u8; 32]>, KeepassError> {
    if seed.len() != 32 {
        return Err(KeepassError::new(
            KeepassErrorKind::Corrupt,
            "The database could not be read: AES-KDF seed must be 32 bytes.",
        ));
    }
    if rounds > MAX_AES_KDF_ROUNDS {
        return Err(KeepassError::new(
            KeepassErrorKind::Unsupported,
            "This database uses more AES-KDF rounds than the safety limit allows.",
        ));
    }
    let mut seed_arr = Zeroizing::new([0_u8; 32]);
    seed_arr.copy_from_slice(seed);
    let cipher = Aes256::new((&*seed_arr).into());
    let mut left = Zeroizing::new([0_u8; 16]);
    let mut right = Zeroizing::new([0_u8; 16]);
    if let (Some(l), Some(r)) = (composite_key.get(..16), composite_key.get(16..32)) {
        left.copy_from_slice(l);
        right.copy_from_slice(r);
    }
    let mut b_left = aes::Block::from(*left);
    let mut b_right = aes::Block::from(*right);
    for _ in 0..rounds {
        cipher.encrypt_block(&mut b_left);
        cipher.encrypt_block(&mut b_right);
    }
    let mut hasher = Sha256::new();
    hasher.update(b_left.as_slice());
    hasher.update(b_right.as_slice());
    b_left.as_mut_slice().zeroize();
    b_right.as_mut_slice().zeroize();
    let digest = hasher.finalize();
    let mut out = Zeroizing::new([0_u8; 32]);
    out.copy_from_slice(&digest);
    Ok(out)
}

/// Argon2d / Argon2id parameters parsed from KDBX 4 KDF `VariantDictionary`.
#[derive(Clone)]
pub(crate) struct Argon2KdfInput<'a> {
    /// `Algorithm::Argon2d` or `Algorithm::Argon2id`.
    pub(crate) algorithm: Algorithm,
    /// Argon2 version (`0x10` or `0x13`).
    pub(crate) version: u32,
    /// Salt bytes.
    pub(crate) salt: &'a [u8],
    /// Memory in bytes (must be divisible by 1024).
    pub(crate) memory_bytes: u64,
    /// Iterations (`t_cost`).
    pub(crate) iterations: u64,
    /// Parallelism (`p_cost`).
    pub(crate) parallelism: u32,
    /// Optional KDF secret key (`K`).
    pub(crate) secret_key: Option<&'a [u8]>,
    /// Optional KDF associated data (`A`).
    pub(crate) assoc_data: Option<&'a [u8]>,
}

tearleads_core::debug_fields! { |it| Argon2KdfInput<'_> {
    algorithm, version, salt, memory_bytes, iterations, parallelism,
    secret_key = it.secret_key.map(|_| "[REDACTED]"), assoc_data
} }

/// Runs Argon2d or Argon2id KDF to produce the 32-byte transformed key.
pub(crate) fn derive_argon2_kdf(
    composite_key: &[u8; 32],
    input: &Argon2KdfInput<'_>,
) -> Result<Zeroizing<[u8; 32]>, KeepassError> {
    if input.memory_bytes == 0
        || !input.memory_bytes.is_multiple_of(1024)
        || input.memory_bytes > MAX_ARGON2_MEMORY_BYTES
    {
        return Err(KeepassError::new(
            KeepassErrorKind::Unsupported,
            "This database uses unsupported Argon2 memory parameters.",
        ));
    }
    if input.iterations == 0
        || input.iterations > MAX_ARGON2_ITERATIONS
        || input.memory_bytes.saturating_mul(input.iterations) > MAX_ARGON2_WORK_BYTES_ITERS
    {
        return Err(KeepassError::new(
            KeepassErrorKind::Unsupported,
            "This database uses unsupported Argon2 iteration parameters.",
        ));
    }
    if input.parallelism == 0 || input.parallelism > MAX_ARGON2_PARALLELISM {
        return Err(KeepassError::new(
            KeepassErrorKind::Unsupported,
            "This database uses unsupported Argon2 parallelism parameters.",
        ));
    }
    let version = match input.version {
        0x10 => Version::V0x10,
        0x13 => Version::V0x13,
        other => {
            return Err(KeepassError::new(
                KeepassErrorKind::Unsupported,
                format!("This database uses unsupported Argon2 version 0x{other:x}."),
            ));
        }
    };
    let m_kib = u32::try_from(input.memory_bytes / 1024).map_err(|_| {
        KeepassError::new(
            KeepassErrorKind::Unsupported,
            "Argon2 memory exceeds 32-bit KiB range.",
        )
    })?;
    let t_cost = u32::try_from(input.iterations).map_err(|_| {
        KeepassError::new(
            KeepassErrorKind::Unsupported,
            "Argon2 iterations exceed u32.",
        )
    })?;

    let mut builder = ParamsBuilder::new();
    let _ = builder
        .m_cost(m_kib)
        .t_cost(t_cost)
        .p_cost(input.parallelism)
        .output_len(32);
    if let Some(ad) = input.assoc_data
        && !ad.is_empty()
    {
        let assoc = AssociatedData::new(ad).map_err(|_| {
            KeepassError::new(
                KeepassErrorKind::Corrupt,
                "The database Argon2 associated data exceeds maximum length.",
            )
        })?;
        let _ = builder.data(assoc);
    }
    let params = builder.build().map_err(|err| {
        KeepassError::new(
            KeepassErrorKind::Corrupt,
            format!("Invalid Argon2 parameters: {err}."),
        )
    })?;
    let argon2 = if let Some(secret) = input.secret_key.filter(|s| !s.is_empty()) {
        Argon2::new_with_secret(secret, input.algorithm, version, params).map_err(|err| {
            KeepassError::new(
                KeepassErrorKind::Corrupt,
                format!("Invalid Argon2 secret key: {err}."),
            )
        })?
    } else {
        Argon2::new(input.algorithm, version, params)
    };
    let mut out = Zeroizing::new([0_u8; 32]);
    argon2
        .hash_password_into(composite_key, input.salt, &mut *out)
        .map_err(|err| {
            KeepassError::new(
                KeepassErrorKind::Corrupt,
                format!("Argon2 key derivation failed: {err}."),
            )
        })?;
    Ok(out)
}

/// Derives `master_key = SHA-256(master_seed || transformed_key)` and KDBX 4
/// `hmac_key_64 = SHA-512(master_seed || transformed_key || [0x01])`.
#[must_use]
pub(crate) fn derive_master_and_hmac_keys(
    master_seed: &[u8; 32],
    transformed_key: &[u8; 32],
) -> (Zeroizing<[u8; 32]>, Zeroizing<[u8; 64]>) {
    let mut master_hasher = Sha256::new();
    master_hasher.update(master_seed);
    master_hasher.update(transformed_key);
    let m_digest = master_hasher.finalize();
    let mut master_key = Zeroizing::new([0_u8; 32]);
    master_key.copy_from_slice(&m_digest);

    let mut hmac_hasher = Sha512::new();
    hmac_hasher.update(master_seed);
    hmac_hasher.update(transformed_key);
    hmac_hasher.update([0x01_u8]);
    let h_digest = hmac_hasher.finalize();
    let mut hmac_key = Zeroizing::new([0_u8; 64]);
    hmac_key.copy_from_slice(&h_digest);
    (master_key, hmac_key)
}

/// Decrypts the outer KDBX payload using AES-256-CBC (PKCS7) or `ChaCha20`.
pub(crate) fn decrypt_outer_payload(
    cipher: OuterCipher,
    master_key: &[u8; 32],
    iv: &[u8],
    ciphertext: &[u8],
) -> Result<Zeroizing<Vec<u8>>, KeepassError> {
    match cipher {
        OuterCipher::Aes256Cbc => {
            if iv.len() != 16 {
                return Err(KeepassError::new(
                    KeepassErrorKind::Corrupt,
                    "The database could not be read: AES-256 IV must be 16 bytes.",
                ));
            }
            let dec = Aes256CbcDec::new_from_slices(master_key, iv).map_err(|_| {
                KeepassError::new(
                    KeepassErrorKind::Corrupt,
                    "Invalid AES-256-CBC key/IV parameters.",
                )
            })?;
            let plain = dec.decrypt_padded_vec::<Pkcs7>(ciphertext).map_err(|_| {
                KeepassError::new(
                    KeepassErrorKind::WrongKey,
                    "The master password or key file is wrong.",
                )
            })?;
            Ok(Zeroizing::new(plain))
        }
        OuterCipher::ChaCha20 => {
            if iv.len() != 12 {
                return Err(KeepassError::new(
                    KeepassErrorKind::Corrupt,
                    "The database could not be read: ChaCha20 IV must be 12 bytes.",
                ));
            }
            let mut nonce = [0_u8; 12];
            nonce.copy_from_slice(iv);
            let mut stream = ChaCha20::new(master_key.into(), (&nonce).into());
            let mut plain = Zeroizing::new(ciphertext.to_vec());
            stream.apply_keystream(&mut plain);
            Ok(plain)
        }
    }
}

/// Encrypts a KDBX 4 outer payload using AES-256-CBC with PKCS7 padding.
pub(crate) fn encrypt_outer_aes256_cbc(
    master_key: &[u8; 32],
    iv: &[u8; 16],
    plaintext: &[u8],
) -> Result<Vec<u8>, KeepassError> {
    let enc = Aes256CbcEnc::new_from_slices(master_key, iv).map_err(|_| {
        KeepassError::new(
            KeepassErrorKind::Corrupt,
            "Invalid AES-256-CBC key/IV parameters.",
        )
    })?;
    Ok(enc.encrypt_padded_vec::<Pkcs7>(plaintext))
}
