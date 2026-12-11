//! KDBX 3.1/4 outer header TLV, KDBX 4 `VariantDictionary`, KDBX 4 inner
//! header TLV, and Argon2/AES-KDF parameter dispatch.

use std::collections::BTreeMap;

use argon2::Algorithm;
use zeroize::Zeroizing;

use crate::keepass::crypto::{Argon2KdfInput, OuterCipher, derive_aes_kdf, derive_argon2_kdf};
use crate::keepass::streams::InnerStreamCipher;
use crate::keepass::{KeepassError, KeepassErrorKind, KeepassKdfConfig};

pub(crate) const KDBX_SIG1: u32 = 0x9AA2_D903;
pub(crate) const KDBX_SIG2: u32 = 0xB54B_FB67;
const KDBX_SIG2_KDB1: u32 = 0xB54B_FB65;

pub(crate) const CIPHER_AES256: [u8; 16] = [
    0x31, 0xC1, 0xF2, 0xE6, 0xBF, 0x71, 0x43, 0x50, 0xBE, 0x58, 0x05, 0x21, 0x6A, 0xFC, 0x5A, 0xFF,
];
const CIPHER_CHACHA20: [u8; 16] = [
    0xD6, 0x03, 0x8A, 0x2B, 0x8B, 0x6F, 0x4C, 0xB5, 0xA5, 0x24, 0x33, 0x9A, 0x31, 0xDB, 0xB5, 0x9A,
];

const KDF_AES: [u8; 16] = [
    0xC9, 0xD9, 0xF3, 0x9A, 0x62, 0x8A, 0x44, 0x60, 0xBF, 0x74, 0x0D, 0x08, 0xC1, 0x8A, 0x4F, 0xEA,
];
const KDF_AES_LEGACY: [u8; 16] = [
    0x7C, 0x02, 0xBB, 0x82, 0x79, 0xA7, 0x4A, 0xC0, 0x92, 0x7D, 0x11, 0x4A, 0x00, 0x64, 0x82, 0x38,
];
const KDF_ARGON2D: [u8; 16] = [
    0xEF, 0x63, 0x6D, 0xDF, 0x8C, 0x29, 0x44, 0x4B, 0x91, 0xF7, 0xA9, 0xA4, 0x03, 0xE3, 0x0A, 0x0C,
];
const KDF_ARGON2ID: [u8; 16] = [
    0x9E, 0x29, 0x8B, 0x19, 0x56, 0xDB, 0x47, 0x73, 0xB2, 0x3D, 0xFC, 0x3E, 0xC6, 0xF0, 0xA1, 0xE6,
];

/// Parsed KDBX 3.1 / 4 outer header fields.
pub(crate) struct OuterHeader {
    pub(crate) major: u16,
    pub(crate) raw_header_len: usize,
    pub(crate) cipher: OuterCipher,
    pub(crate) compressed: bool,
    pub(crate) master_seed: [u8; 32],
    pub(crate) encryption_iv: Vec<u8>,
    pub(crate) transform_seed: Option<Vec<u8>>,
    pub(crate) transform_rounds: Option<u64>,
    pub(crate) protected_stream_key: Option<Vec<u8>>,
    pub(crate) stream_start_bytes: Option<[u8; 32]>,
    pub(crate) inner_stream_id: Option<u32>,
    pub(crate) kdf_params: Option<BTreeMap<String, VarValue>>,
}

#[derive(Debug, Clone)]
pub(crate) enum VarValue {
    U32(u32),
    U64(u64),
    Bytes(Vec<u8>),
    Ignored,
}

/// Parses a KDBX 3.1 or KDBX 4 outer header preamble and TLV records.
pub(crate) fn parse_outer_header(bytes: &[u8]) -> Result<OuterHeader, KeepassError> {
    let major = validate_kdbx_preamble(bytes)?;
    let mut pos = 12_usize;
    let mut header = OuterHeaderBuilder::default();
    while let Some((field_id, data)) = read_outer_tlv(bytes, major, &mut pos)? {
        header.apply_field(field_id, data)?;
    }
    header.finish(major, pos)
}

fn validate_kdbx_preamble(bytes: &[u8]) -> Result<u16, KeepassError> {
    if bytes.len() < 12 {
        return Err(KeepassError::new(
            KeepassErrorKind::NotKdbx,
            "This is not a KeePass 2 (.kdbx) database.",
        ));
    }
    let sig1 = read_u32_le(bytes, 0);
    let sig2 = read_u32_le(bytes, 4);
    if sig1 != KDBX_SIG1 || (sig2 != KDBX_SIG2 && sig2 != KDBX_SIG2_KDB1) {
        return Err(KeepassError::new(
            KeepassErrorKind::NotKdbx,
            "This is not a KeePass 2 (.kdbx) database.",
        ));
    }
    if sig2 == KDBX_SIG2_KDB1 {
        return Err(KeepassError::new(
            KeepassErrorKind::Unsupported,
            "This database uses a format the importer does not support (KeePass 1 .kdb). KDBX 3.1 and 4 with AES or ChaCha20 are supported; Twofish is not.",
        ));
    }
    let major = read_u16_le(bytes, 10);
    if major != 3 && major != 4 {
        return Err(KeepassError::new(
            KeepassErrorKind::Unsupported,
            format!(
                "This database uses a format the importer does not support (KDBX {major}). KDBX 3.1 and 4 with AES or ChaCha20 are supported; Twofish is not."
            ),
        ));
    }
    Ok(major)
}

fn read_outer_tlv<'a>(
    bytes: &'a [u8],
    major: u16,
    pos: &mut usize,
) -> Result<Option<(u8, &'a [u8])>, KeepassError> {
    let Some(&field_id) = bytes.get(*pos) else {
        return Err(corrupt_cutoff());
    };
    *pos += 1;
    let len = if major == 3 {
        if *pos + 2 > bytes.len() {
            return Err(corrupt_cutoff());
        }
        let n = usize::from(read_u16_le(bytes, *pos));
        *pos += 2;
        n
    } else {
        if *pos + 4 > bytes.len() {
            return Err(corrupt_cutoff());
        }
        let n = usize::try_from(read_u32_le(bytes, *pos)).map_err(|_| corrupt_cutoff())?;
        *pos += 4;
        n
    };
    let Some(data) = bytes.get(*pos..pos.saturating_add(len)) else {
        return Err(corrupt_cutoff());
    };
    *pos += len;
    if field_id == 0 {
        return Ok(None);
    }
    Ok(Some((field_id, data)))
}

#[derive(Default)]
struct OuterHeaderBuilder {
    cipher: Option<OuterCipher>,
    compressed: bool,
    master_seed: Option<[u8; 32]>,
    encryption_iv: Option<Vec<u8>>,
    transform_seed: Option<Vec<u8>>,
    transform_rounds: Option<u64>,
    protected_stream_key: Option<Vec<u8>>,
    stream_start_bytes: Option<[u8; 32]>,
    inner_stream_id: Option<u32>,
    kdf_params: Option<BTreeMap<String, VarValue>>,
}

impl OuterHeaderBuilder {
    fn apply_field(&mut self, field_id: u8, data: &[u8]) -> Result<(), KeepassError> {
        match field_id {
            2 => self.cipher = Some(parse_cipher_uuid(data)?),
            3 => self.compressed = parse_compression_flags(data)?,
            4 => self.master_seed = Some(copy_32(data, "MasterSeed")?),
            5 => self.transform_seed = Some(data.to_vec()),
            6 => self.transform_rounds = Some(read_exact_u64(data, "TransformRounds")?),
            7 => self.encryption_iv = Some(data.to_vec()),
            8 => self.protected_stream_key = Some(data.to_vec()),
            9 => self.stream_start_bytes = Some(copy_32(data, "StreamStartBytes")?),
            10 => self.inner_stream_id = Some(read_exact_u32(data, "InnerRandomStreamID")?),
            11 => self.kdf_params = Some(parse_var_dict(data)?),
            _ => {}
        }
        Ok(())
    }

    fn finish(self, major: u16, raw_header_len: usize) -> Result<OuterHeader, KeepassError> {
        Ok(OuterHeader {
            major,
            raw_header_len,
            cipher: self.cipher.ok_or_else(|| {
                KeepassError::new(
                    KeepassErrorKind::Corrupt,
                    "The database could not be read: missing CipherID.",
                )
            })?,
            compressed: self.compressed,
            master_seed: self.master_seed.ok_or_else(|| {
                KeepassError::new(
                    KeepassErrorKind::Corrupt,
                    "The database could not be read: missing MasterSeed.",
                )
            })?,
            encryption_iv: self.encryption_iv.ok_or_else(|| {
                KeepassError::new(
                    KeepassErrorKind::Corrupt,
                    "The database could not be read: missing EncryptionIV.",
                )
            })?,
            transform_seed: self.transform_seed,
            transform_rounds: self.transform_rounds,
            protected_stream_key: self.protected_stream_key,
            stream_start_bytes: self.stream_start_bytes,
            inner_stream_id: self.inner_stream_id,
            kdf_params: self.kdf_params,
        })
    }
}

fn parse_cipher_uuid(data: &[u8]) -> Result<OuterCipher, KeepassError> {
    if data == CIPHER_AES256 {
        Ok(OuterCipher::Aes256Cbc)
    } else if data == CIPHER_CHACHA20 {
        Ok(OuterCipher::ChaCha20)
    } else {
        Err(KeepassError::new(
            KeepassErrorKind::Unsupported,
            "This database uses a format the importer does not support (unknown cipher). KDBX 3.1 and 4 with AES or ChaCha20 are supported; Twofish is not.",
        ))
    }
}

fn parse_compression_flags(data: &[u8]) -> Result<bool, KeepassError> {
    match read_exact_u32(data, "CompressionFlags")? {
        0 => Ok(false),
        1 => Ok(true),
        other => Err(KeepassError::new(
            KeepassErrorKind::Unsupported,
            format!(
                "This database uses a format the importer does not support (compression {other}). KDBX 3.1 and 4 with AES or ChaCha20 are supported; Twofish is not."
            ),
        )),
    }
}

/// Runs the KDBX 4 KDF specified by `params`.
pub(crate) fn derive_kdbx4_kdf(
    composite_key: &[u8; 32],
    params: &BTreeMap<String, VarValue>,
) -> Result<Zeroizing<[u8; 32]>, KeepassError> {
    let Some(VarValue::Bytes(uuid)) = params.get("$UUID") else {
        return Err(KeepassError::new(
            KeepassErrorKind::Corrupt,
            "The database could not be read: KDF parameters missing $UUID.",
        ));
    };
    if uuid.as_slice() == KDF_AES || uuid.as_slice() == KDF_AES_LEGACY {
        let Some(VarValue::Bytes(seed)) = params.get("S") else {
            return Err(KeepassError::new(
                KeepassErrorKind::Corrupt,
                "The database could not be read: AES-KDF missing seed.",
            ));
        };
        let Some(VarValue::U64(rounds)) = params.get("R") else {
            return Err(KeepassError::new(
                KeepassErrorKind::Corrupt,
                "The database could not be read: AES-KDF missing rounds.",
            ));
        };
        return derive_aes_kdf(composite_key, seed, *rounds);
    }
    let algorithm = if uuid.as_slice() == KDF_ARGON2D {
        Algorithm::Argon2d
    } else if uuid.as_slice() == KDF_ARGON2ID {
        Algorithm::Argon2id
    } else {
        return Err(KeepassError::new(
            KeepassErrorKind::Unsupported,
            "This database uses a format the importer does not support (unknown KDF). KDBX 3.1 and 4 with AES or ChaCha20 are supported; Twofish is not.",
        ));
    };
    let Some(VarValue::Bytes(salt)) = params.get("S") else {
        return Err(KeepassError::new(
            KeepassErrorKind::Corrupt,
            "The database could not be read: Argon2 KDF missing salt.",
        ));
    };
    let Some(VarValue::U64(memory_bytes)) = params.get("M") else {
        return Err(KeepassError::new(
            KeepassErrorKind::Corrupt,
            "The database could not be read: Argon2 KDF missing M.",
        ));
    };
    let Some(VarValue::U64(iterations)) = params.get("I") else {
        return Err(KeepassError::new(
            KeepassErrorKind::Corrupt,
            "The database could not be read: Argon2 KDF missing I.",
        ));
    };
    let Some(VarValue::U32(parallelism)) = params.get("P") else {
        return Err(KeepassError::new(
            KeepassErrorKind::Corrupt,
            "The database could not be read: Argon2 KDF missing P.",
        ));
    };
    let version = match params.get("V") {
        Some(VarValue::U32(v)) => *v,
        _ => 0x13,
    };
    let secret_key = match params.get("K") {
        Some(VarValue::Bytes(b)) => Some(b.as_slice()),
        _ => None,
    };
    let assoc_data = match params.get("A") {
        Some(VarValue::Bytes(b)) => Some(b.as_slice()),
        _ => None,
    };
    derive_argon2_kdf(
        composite_key,
        &Argon2KdfInput {
            algorithm,
            version,
            salt,
            memory_bytes: *memory_bytes,
            iterations: *iterations,
            parallelism: *parallelism,
            secret_key,
            assoc_data,
        },
    )
}

/// Parses a KDBX 4 inner header TLV sequence, returning the initialized inner
/// stream cipher, binary attachment lengths, and remaining UTF-8 XML slice.
pub(crate) fn parse_kdbx4_inner_header(
    payload: &[u8],
) -> Result<(InnerStreamCipher, Vec<usize>, &[u8]), KeepassError> {
    let mut pos = 0_usize;
    let mut stream_id = 0_u32;
    let mut stream_key = Zeroizing::new(Vec::new());
    let mut binary_lengths = Vec::new();
    loop {
        let Some(&field_id) = payload.get(pos) else {
            return Err(corrupt_cutoff());
        };
        pos += 1;
        if pos + 4 > payload.len() {
            return Err(corrupt_cutoff());
        }
        let len = usize::try_from(read_u32_le(payload, pos)).map_err(|_| corrupt_cutoff())?;
        pos += 4;
        let Some(data) = payload.get(pos..pos.saturating_add(len)) else {
            return Err(corrupt_cutoff());
        };
        pos += len;
        match field_id {
            0 => break,
            1 => stream_id = read_exact_u32(data, "InnerRandomStreamID")?,
            2 => *stream_key = data.to_vec(),
            3 => binary_lengths.push(data.len().saturating_sub(1)),
            _ => {}
        }
    }
    let cipher = InnerStreamCipher::new(stream_id, &stream_key)?;
    Ok((cipher, binary_lengths, payload.get(pos..).unwrap_or(&[])))
}

fn parse_var_dict(bytes: &[u8]) -> Result<BTreeMap<String, VarValue>, KeepassError> {
    if bytes.len() < 2 {
        return Err(corrupt_cutoff());
    }
    let version = read_u16_le(bytes, 0);
    if (version & 0xFF00) > 0x0100 {
        return Err(KeepassError::new(
            KeepassErrorKind::Unsupported,
            "Unsupported VariantDictionary version.",
        ));
    }
    let mut pos = 2_usize;
    let mut out = BTreeMap::new();
    loop {
        let Some(&ty) = bytes.get(pos) else {
            return Err(corrupt_cutoff());
        };
        pos += 1;
        if ty == 0 {
            return Ok(out);
        }
        if pos + 4 > bytes.len() {
            return Err(corrupt_cutoff());
        }
        let name_len = usize::try_from(read_u32_le(bytes, pos)).map_err(|_| corrupt_cutoff())?;
        pos += 4;
        let Some(name_bytes) = bytes.get(pos..pos.saturating_add(name_len)) else {
            return Err(corrupt_cutoff());
        };
        pos += name_len;
        let name = String::from_utf8(name_bytes.to_vec())
            .map_err(|_| KeepassError::new(KeepassErrorKind::Corrupt, "Invalid UTF-8 KDF key."))?;
        if pos + 4 > bytes.len() {
            return Err(corrupt_cutoff());
        }
        let val_len = usize::try_from(read_u32_le(bytes, pos)).map_err(|_| corrupt_cutoff())?;
        pos += 4;
        let Some(val_bytes) = bytes.get(pos..pos.saturating_add(val_len)) else {
            return Err(corrupt_cutoff());
        };
        pos += val_len;
        let value = match ty {
            0x04 => VarValue::U32(read_exact_u32(val_bytes, &name)?),
            0x05 => VarValue::U64(read_exact_u64(val_bytes, &name)?),
            0x08 | 0x0C | 0x0D | 0x18 => VarValue::Ignored,
            0x42 => VarValue::Bytes(val_bytes.to_vec()),
            _ => {
                return Err(KeepassError::new(
                    KeepassErrorKind::Unsupported,
                    format!("Unsupported VariantDictionary type 0x{ty:02x}."),
                ));
            }
        };
        let _ = out.insert(name, value);
    }
}

/// Serializes an Argon2id KDBX 4 `VariantDictionary`.
#[must_use]
pub(crate) fn serialize_argon2id_kdf(salt: &[u8; 32], kdf: KeepassKdfConfig) -> Vec<u8> {
    let mut out = Vec::with_capacity(128);
    out.extend_from_slice(&0x0100_u16.to_le_bytes());
    write_var_entry(&mut out, 0x42, "$UUID", &KDF_ARGON2ID);
    write_var_entry(&mut out, 0x42, "S", salt);
    write_var_entry(&mut out, 0x04, "P", &kdf.parallelism.to_le_bytes());
    write_var_entry(&mut out, 0x05, "M", &kdf.memory_bytes.to_le_bytes());
    write_var_entry(&mut out, 0x05, "I", &kdf.iterations.to_le_bytes());
    write_var_entry(&mut out, 0x04, "V", &0x13_u32.to_le_bytes());
    out.push(0x00);
    out
}

fn write_var_entry(out: &mut Vec<u8>, ty: u8, name: &str, value: &[u8]) {
    out.push(ty);
    out.extend_from_slice(&u32::try_from(name.len()).unwrap_or(0).to_le_bytes());
    out.extend_from_slice(name.as_bytes());
    out.extend_from_slice(&u32::try_from(value.len()).unwrap_or(0).to_le_bytes());
    out.extend_from_slice(value);
}

/// Appends a KDBX 4 TLV header field (`id: u8`, `len: u32 LE`, `data`).
pub(crate) fn write_tlv_u32(out: &mut Vec<u8>, id: u8, data: &[u8]) {
    out.push(id);
    out.extend_from_slice(&u32::try_from(data.len()).unwrap_or(0).to_le_bytes());
    out.extend_from_slice(data);
}

fn corrupt_cutoff() -> KeepassError {
    KeepassError::new(
        KeepassErrorKind::Corrupt,
        "The database could not be read: the file is cut off or damaged.",
    )
}

fn copy_32(data: &[u8], label: &str) -> Result<[u8; 32], KeepassError> {
    if data.len() != 32 {
        return Err(KeepassError::new(
            KeepassErrorKind::Corrupt,
            format!("The database could not be read: {label} must be 32 bytes."),
        ));
    }
    let mut out = [0_u8; 32];
    out.copy_from_slice(data);
    Ok(out)
}

fn read_u16_le(bytes: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes([
        *bytes.get(offset).unwrap_or(&0),
        *bytes.get(offset + 1).unwrap_or(&0),
    ])
}

fn read_u32_le(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes([
        *bytes.get(offset).unwrap_or(&0),
        *bytes.get(offset + 1).unwrap_or(&0),
        *bytes.get(offset + 2).unwrap_or(&0),
        *bytes.get(offset + 3).unwrap_or(&0),
    ])
}

fn read_exact_u32(data: &[u8], label: &str) -> Result<u32, KeepassError> {
    if data.len() != 4 {
        return Err(KeepassError::new(
            KeepassErrorKind::Corrupt,
            format!("The database could not be read: {label} must be 4 bytes."),
        ));
    }
    Ok(read_u32_le(data, 0))
}

fn read_exact_u64(data: &[u8], label: &str) -> Result<u64, KeepassError> {
    let arr: [u8; 8] = data.try_into().map_err(|_| {
        KeepassError::new(
            KeepassErrorKind::Corrupt,
            format!("The database could not be read: {label} must be 8 bytes."),
        )
    })?;
    Ok(u64::from_le_bytes(arr))
}
