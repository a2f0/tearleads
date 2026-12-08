//! Fixed-width `.tbu` v19 file and chunk header encoding/parsing, per-chunk
//! AES-GCM IV derivation, and AAD assembly.

use super::BackupError;

/// Supported `.tbu` container format version.
pub const BACKUP_FORMAT_VERSION: u16 = 19;
/// ASCII magic prefix `"TEARLEADSBAK"`.
pub const BACKUP_MAGIC_BYTES: [u8; 12] = *b"TEARLEADSBAK";
/// Fixed `.tbu` file header length in bytes.
pub const BACKUP_HEADER_SIZE: usize = 56;
/// Fixed salt length in bytes.
pub const BACKUP_SALT_BYTES: usize = 16;
/// Fixed AES-GCM base IV length in bytes.
pub const BACKUP_IV_BYTES: usize = 12;
/// Fixed reserved tail length in file header.
pub const BACKUP_HEADER_RESERVED_BYTES: usize = 8;
/// Fixed per-chunk header length in bytes.
pub const BACKUP_CHUNK_HEADER_SIZE: usize = 12;

/// Header flag selecting PBKDF2-SHA-256 + AES-256-GCM encryption.
pub const BACKUP_FLAG_ENCRYPTED: u16 = 0x0001;
/// Chunk flag indicating gzip-compressed payload plaintext.
pub const BACKUP_CHUNK_FLAG_COMPRESSED: u8 = 0x01;

/// Minimum allowed PBKDF2 iteration count.
pub const BACKUP_KDF_MIN_ITERATIONS: u32 = 1_000;
/// Maximum allowed PBKDF2 iteration count.
pub const BACKUP_KDF_MAX_ITERATIONS: u32 = 2_000_000;

/// Maximum on-disk chunk payload length (33 MiB).
pub const MAX_BACKUP_CHUNK_PAYLOAD_BYTES: u32 = 33 * 1024 * 1024;

/// Maximum valid `.tbu` chunk type tag (`END = 4`).
const MAX_KNOWN_CHUNK_TYPE: u8 = 4;

const VERSION_OFFSET: usize = 12;
const FLAGS_OFFSET: usize = 14;
const ITERATIONS_OFFSET: usize = 16;
const SALT_OFFSET: usize = 20;
const BASE_IV_OFFSET: usize = 36;
const RESERVED_OFFSET: usize = 48;

/// Decoded `.tbu` v19 binary file header.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedBackupFileHeader {
    /// Format version (always `19`).
    pub version: u16,
    /// Raw header flags bitmask.
    pub flags: u16,
    /// Whether the backup chunks are AES-256-GCM encrypted.
    pub encrypted: bool,
    /// PBKDF2-SHA-256 iteration count (`0` when unencrypted).
    pub kdf_iterations: u32,
    /// 16-byte KDF salt (all zeros when unencrypted).
    pub salt: [u8; BACKUP_SALT_BYTES],
    /// 12-byte base IV (all zeros when unencrypted).
    pub base_iv: [u8; BACKUP_IV_BYTES],
    /// Exact 56-byte wire header used as AES-GCM AAD prefix.
    pub raw_header_bytes: [u8; BACKUP_HEADER_SIZE],
}

/// Decoded 12-byte `.tbu` chunk header.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedBackupChunkHeader {
    /// On-disk payload byte length.
    pub payload_length: u32,
    /// Chunk type tag (`0..=4`).
    pub chunk_type: u8,
    /// Raw chunk flags bitmask.
    pub chunk_flags: u8,
    /// Whether the chunk plaintext is gzip-compressed.
    pub compressed: bool,
    /// Zero-based sequential chunk index.
    pub chunk_index: u32,
    /// Exact 12-byte wire chunk header used as AES-GCM AAD suffix.
    pub raw_chunk_header_bytes: [u8; BACKUP_CHUNK_HEADER_SIZE],
}

fn is_all_zero(bytes: &[u8]) -> bool {
    bytes.iter().all(|&byte| byte == 0)
}

fn write_slice(dest: &mut [u8], offset: usize, src: &[u8]) -> Result<(), BackupError> {
    let end = offset
        .checked_add(src.len())
        .ok_or_else(|| BackupError::invalid("Backup header slice out of bounds."))?;
    let slot = dest
        .get_mut(offset..end)
        .ok_or_else(|| BackupError::invalid("Backup header slice out of bounds."))?;
    slot.copy_from_slice(src);
    Ok(())
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn checked_js_u32(value: f64, max: u32, err_msg: &str) -> Result<u32, BackupError> {
    if !value.is_finite() || value.fract() != 0.0 || value < 0.0 || value > f64::from(max) {
        return Err(BackupError::invalid(err_msg));
    }
    Ok(value as u32)
}

fn read_be_u16(bytes: &[u8], offset: usize) -> Result<u16, BackupError> {
    let slice = bytes
        .get(offset..offset + 2)
        .ok_or_else(|| BackupError::invalid("Backup file format is not supported."))?;
    let array: [u8; 2] = slice
        .try_into()
        .map_err(|_| BackupError::invalid("Backup file format is not supported."))?;
    Ok(u16::from_be_bytes(array))
}

fn read_be_u32(bytes: &[u8], offset: usize) -> Result<u32, BackupError> {
    let slice = bytes
        .get(offset..offset + 4)
        .ok_or_else(|| BackupError::invalid("Backup file format is not supported."))?;
    let array: [u8; 4] = slice
        .try_into()
        .map_err(|_| BackupError::invalid("Backup file format is not supported."))?;
    Ok(u32::from_be_bytes(array))
}

/// Encodes a 56-byte `.tbu` v19 binary file header.
///
/// # Errors
///
/// Returns [`BackupError::Invalid`] when `encrypted` is `true` and the KDF
/// iterations, salt, or base IV are out of bounds.
pub fn encode_backup_file_header(
    encrypted: bool,
    kdf_iterations: Option<f64>,
    salt: &[u8],
    base_iv: &[u8],
) -> Result<[u8; BACKUP_HEADER_SIZE], BackupError> {
    let mut header = [0_u8; BACKUP_HEADER_SIZE];
    write_slice(&mut header, 0, &BACKUP_MAGIC_BYTES)?;
    write_slice(
        &mut header,
        VERSION_OFFSET,
        &BACKUP_FORMAT_VERSION.to_be_bytes(),
    )?;
    let flags = if encrypted { BACKUP_FLAG_ENCRYPTED } else { 0 };
    write_slice(&mut header, FLAGS_OFFSET, &flags.to_be_bytes())?;

    if encrypted {
        let iterations = match kdf_iterations {
            Some(value) => {
                let parsed = checked_js_u32(
                    value,
                    BACKUP_KDF_MAX_ITERATIONS,
                    "Backup KDF iterations count is out of safe bounds.",
                )?;
                if parsed < BACKUP_KDF_MIN_ITERATIONS {
                    return Err(BackupError::invalid(
                        "Backup KDF iterations count is out of safe bounds.",
                    ));
                }
                parsed
            }
            None => {
                return Err(BackupError::invalid(
                    "Backup KDF iterations count is out of safe bounds.",
                ));
            }
        };
        if salt.len() != BACKUP_SALT_BYTES {
            return Err(BackupError::invalid("Backup salt must be 16 bytes."));
        }
        if base_iv.len() != BACKUP_IV_BYTES {
            return Err(BackupError::invalid("Backup base IV must be 12 bytes."));
        }
        write_slice(&mut header, ITERATIONS_OFFSET, &iterations.to_be_bytes())?;
        write_slice(&mut header, SALT_OFFSET, salt)?;
        write_slice(&mut header, BASE_IV_OFFSET, base_iv)?;
    }

    Ok(header)
}

/// Validates and parses the first 56 bytes of a `.tbu` v19 backup stream.
///
/// # Errors
///
/// Returns [`BackupError::Invalid`] if the magic prefix, version, flags,
/// reserved bytes, KDF iterations, or unencrypted key fields are invalid.
pub fn parse_backup_file_header(bytes: &[u8]) -> Result<ParsedBackupFileHeader, BackupError> {
    let raw_slice = bytes
        .get(..BACKUP_HEADER_SIZE)
        .ok_or_else(|| BackupError::invalid("Backup file format is not supported."))?;
    let mut raw_header_bytes = [0_u8; BACKUP_HEADER_SIZE];
    raw_header_bytes.copy_from_slice(raw_slice);

    if raw_header_bytes.get(..12) != Some(BACKUP_MAGIC_BYTES.as_slice()) {
        return Err(BackupError::invalid("Backup file format is not supported."));
    }
    let version = read_be_u16(&raw_header_bytes, VERSION_OFFSET)?;
    if version != BACKUP_FORMAT_VERSION {
        return Err(BackupError::invalid(
            "Backup file version is not supported.",
        ));
    }
    let flags = read_be_u16(&raw_header_bytes, FLAGS_OFFSET)?;
    if (flags & !BACKUP_FLAG_ENCRYPTED) != 0 {
        return Err(BackupError::invalid("Backup file flags are not supported."));
    }
    let encrypted = (flags & BACKUP_FLAG_ENCRYPTED) != 0;
    let kdf_iterations = read_be_u32(&raw_header_bytes, ITERATIONS_OFFSET)?;

    let mut salt = [0_u8; BACKUP_SALT_BYTES];
    salt.copy_from_slice(
        raw_header_bytes
            .get(SALT_OFFSET..SALT_OFFSET + BACKUP_SALT_BYTES)
            .ok_or_else(|| BackupError::invalid("Backup file format is not supported."))?,
    );
    let mut base_iv = [0_u8; BACKUP_IV_BYTES];
    base_iv.copy_from_slice(
        raw_header_bytes
            .get(BASE_IV_OFFSET..BASE_IV_OFFSET + BACKUP_IV_BYTES)
            .ok_or_else(|| BackupError::invalid("Backup file format is not supported."))?,
    );
    let reserved = raw_header_bytes
        .get(RESERVED_OFFSET..RESERVED_OFFSET + BACKUP_HEADER_RESERVED_BYTES)
        .ok_or_else(|| BackupError::invalid("Backup file format is not supported."))?;
    if !is_all_zero(reserved) {
        return Err(BackupError::invalid(
            "Backup file header reserved bytes are invalid.",
        ));
    }

    if encrypted {
        if !(BACKUP_KDF_MIN_ITERATIONS..=BACKUP_KDF_MAX_ITERATIONS).contains(&kdf_iterations) {
            return Err(BackupError::invalid(
                "Backup KDF iterations count is out of safe bounds.",
            ));
        }
    } else if kdf_iterations != 0 || !is_all_zero(&salt) || !is_all_zero(&base_iv) {
        return Err(BackupError::invalid(
            "Unencrypted backup header contains unexpected key data.",
        ));
    }

    Ok(ParsedBackupFileHeader {
        version,
        flags,
        encrypted,
        kdf_iterations,
        salt,
        base_iv,
        raw_header_bytes,
    })
}

/// Encodes a 12-byte `.tbu` chunk header.
///
/// # Errors
///
/// Returns [`BackupError::Invalid`] if `payload_length`, `chunk_index`, or
/// `chunk_type` is out of bounds.
pub fn encode_backup_chunk_header(
    chunk_index: f64,
    chunk_type: u32,
    compressed: bool,
    payload_length: f64,
) -> Result<[u8; BACKUP_CHUNK_HEADER_SIZE], BackupError> {
    let payload_len = checked_js_u32(
        payload_length,
        MAX_BACKUP_CHUNK_PAYLOAD_BYTES,
        "Backup chunk payload length is out of bounds.",
    )?;
    let index = checked_js_u32(
        chunk_index,
        u32::MAX,
        "Backup chunk index is out of bounds.",
    )?;
    let chunk_type_byte = u8::try_from(chunk_type)
        .ok()
        .filter(|&tag| tag <= MAX_KNOWN_CHUNK_TYPE)
        .ok_or_else(|| BackupError::invalid("Backup chunk type is not supported."))?;

    let mut header = [0_u8; BACKUP_CHUNK_HEADER_SIZE];
    write_slice(&mut header, 0, &payload_len.to_be_bytes())?;
    write_slice(
        &mut header,
        4,
        &[
            chunk_type_byte,
            if compressed {
                BACKUP_CHUNK_FLAG_COMPRESSED
            } else {
                0
            },
        ],
    )?;
    write_slice(&mut header, 8, &index.to_be_bytes())?;
    Ok(header)
}

/// Validates and parses a 12-byte `.tbu` chunk header against `expected_chunk_index`.
///
/// # Errors
///
/// Returns [`BackupError::Invalid`] if the header is truncated, exceeds the
/// payload ceiling, carries unsupported type/flags/reserved bytes, or has an
/// unexpected chunk index.
pub fn parse_backup_chunk_header(
    bytes: &[u8],
    expected_chunk_index: f64,
) -> Result<ParsedBackupChunkHeader, BackupError> {
    let Ok(raw) = <[u8; BACKUP_CHUNK_HEADER_SIZE]>::try_from(bytes) else {
        return Err(BackupError::invalid("Backup chunk header is truncated."));
    };
    let [
        _,
        _,
        _,
        _,
        chunk_type,
        chunk_flags,
        reserved_a,
        reserved_b,
        _,
        _,
        _,
        _,
    ] = raw;

    let payload_length = read_be_u32(&raw, 0)?;
    if payload_length > MAX_BACKUP_CHUNK_PAYLOAD_BYTES {
        return Err(BackupError::invalid(
            "Backup chunk payload length exceeds maximum.",
        ));
    }
    if chunk_type > MAX_KNOWN_CHUNK_TYPE {
        return Err(BackupError::invalid("Backup chunk type is not supported."));
    }
    if (chunk_flags & !BACKUP_CHUNK_FLAG_COMPRESSED) != 0 {
        return Err(BackupError::invalid(
            "Backup chunk flags are not supported.",
        ));
    }
    if reserved_a != 0 || reserved_b != 0 {
        return Err(BackupError::invalid(
            "Backup chunk header reserved bytes are invalid.",
        ));
    }
    let chunk_index = read_be_u32(&raw, 8)?;
    let expected = checked_js_u32(
        expected_chunk_index,
        u32::MAX,
        "Backup chunk sequence is invalid.",
    )?;
    if chunk_index != expected {
        return Err(BackupError::invalid("Backup chunk sequence is invalid."));
    }

    Ok(ParsedBackupChunkHeader {
        payload_length,
        chunk_type,
        chunk_flags,
        compressed: (chunk_flags & BACKUP_CHUNK_FLAG_COMPRESSED) != 0,
        chunk_index,
        raw_chunk_header_bytes: raw,
    })
}

/// Derives a per-chunk 12-byte AES-GCM IV by bitwise-XOR of the trailing
/// big-endian 32-bit word of `base_iv` with `chunk_index`.
///
/// # Errors
///
/// Returns [`BackupError::Invalid`] if `base_iv` is not 12 bytes or
/// `chunk_index` exceeds the 32-bit nonce counter space.
pub fn derive_backup_chunk_iv(
    base_iv: &[u8],
    chunk_index: f64,
) -> Result<[u8; BACKUP_IV_BYTES], BackupError> {
    let Ok(mut iv) = <[u8; BACKUP_IV_BYTES]>::try_from(base_iv) else {
        return Err(BackupError::invalid("Backup base IV must be 12 bytes."));
    };
    let index = checked_js_u32(
        chunk_index,
        u32::MAX,
        "Backup chunk index exceeds the AES-GCM nonce space.",
    )?;
    let tail = read_be_u32(&iv, 8)?;
    write_slice(&mut iv, 8, &(tail ^ index).to_be_bytes())?;
    Ok(iv)
}

/// Builds the 68-byte AES-GCM AAD (`file_header_bytes || chunk_header_bytes`).
///
/// # Errors
///
/// Returns [`BackupError::Invalid`] if either header has the wrong length.
pub fn build_backup_chunk_aad(
    file_header_bytes: &[u8],
    chunk_header_bytes: &[u8],
) -> Result<[u8; BACKUP_HEADER_SIZE + BACKUP_CHUNK_HEADER_SIZE], BackupError> {
    if file_header_bytes.len() != BACKUP_HEADER_SIZE {
        return Err(BackupError::invalid(
            "Backup file header length is invalid.",
        ));
    }
    if chunk_header_bytes.len() != BACKUP_CHUNK_HEADER_SIZE {
        return Err(BackupError::invalid(
            "Backup chunk header length is invalid.",
        ));
    }
    let mut aad = [0_u8; BACKUP_HEADER_SIZE + BACKUP_CHUNK_HEADER_SIZE];
    write_slice(&mut aad, 0, file_header_bytes)?;
    write_slice(&mut aad, BACKUP_HEADER_SIZE, chunk_header_bytes)?;
    Ok(aad)
}
