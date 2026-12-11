//! KDBX 3.1 hashed block stream, KDBX 4 HMAC block stream, and inner
//! protected-value stream ciphers (Salsa20/20 and `ChaCha20`).

use chacha20::ChaCha20;
use cipher::KeyInit as _;
use cipher::{KeyIvInit, StreamCipher};
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256, Sha512};
use subtle::ConstantTimeEq;
use zeroize::{Zeroize, Zeroizing};

use crate::keepass::{KeepassError, KeepassErrorKind};

type HmacSha256 = Hmac<Sha256>;

/// Maximum assembled ciphertext or plaintext block stream size (`128 MiB`).
pub(crate) const MAX_KDBX_STREAM_BYTES: usize = 128 * 1024 * 1024;

/// Fixed 8-byte Salsa20 nonce specified by KDBX 3.1/4 for `InnerRandomStreamID = 2`.
const SALSA20_KDBX_NONCE: [u8; 8] = [0xE8, 0x30, 0x09, 0x4B, 0x97, 0x20, 0x5D, 0x2A];

/// Inner stream cipher decrypting/encrypting `<Value Protected="True">` text.
pub(crate) enum InnerStreamCipher {
    /// No inner protection (`InnerRandomStreamID = 0`).
    None,
    /// Salsa20/20 (`InnerRandomStreamID = 2`).
    Salsa20(Salsa20Stream),
    /// RFC 8439 `ChaCha20` (`InnerRandomStreamID = 3`).
    ChaCha20(Box<ChaCha20>),
}

impl std::fmt::Debug for InnerStreamCipher {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::None => f.write_str("InnerStreamCipher::None"),
            Self::Salsa20(_) => f.write_str("InnerStreamCipher::Salsa20([REDACTED])"),
            Self::ChaCha20(_) => f.write_str("InnerStreamCipher::ChaCha20([REDACTED])"),
        }
    }
}

impl InnerStreamCipher {
    /// Initializes an inner stream cipher from KDBX stream ID and raw key bytes.
    pub(crate) fn new(stream_id: u32, key: &[u8]) -> Result<Self, KeepassError> {
        match stream_id {
            0 => Ok(Self::None),
            2 => {
                let mut hash = Sha256::digest(key);
                let mut k = Zeroizing::new([0_u8; 32]);
                k.copy_from_slice(hash.as_slice());
                hash.as_mut_slice().zeroize();
                Ok(Self::Salsa20(Salsa20Stream::new(&k, SALSA20_KDBX_NONCE)))
            }
            3 => {
                let mut hash = Sha512::digest(key);
                let mut k = Zeroizing::new([0_u8; 32]);
                let mut nonce = Zeroizing::new([0_u8; 12]);
                if let Some(ks) = hash.as_slice().get(..32) {
                    k.copy_from_slice(ks);
                }
                if let Some(ns) = hash.as_slice().get(32..44) {
                    nonce.copy_from_slice(ns);
                }
                hash.as_mut_slice().zeroize();
                Ok(Self::ChaCha20(Box::new(ChaCha20::new(
                    (&*k).into(),
                    (&*nonce).into(),
                ))))
            }
            other => Err(KeepassError::new(
                KeepassErrorKind::Unsupported,
                format!(
                    "This database uses a format the importer does not support (inner stream {other}). KDBX 3.1 and 4 with AES or ChaCha20 are supported; Twofish is not."
                ),
            )),
        }
    }

    /// XORs `buf` in place with the next `buf.len()` bytes of the inner stream.
    pub(crate) fn apply_keystream(&mut self, buf: &mut [u8]) {
        match self {
            Self::None => {}
            Self::Salsa20(salsa) => salsa.apply_keystream(buf),
            Self::ChaCha20(chacha) => chacha.apply_keystream(buf),
        }
    }
}

/// Computes KDBX 4 header HMAC-SHA256 over `raw_header`.
pub(crate) fn compute_kdbx4_header_hmac(
    hmac_key_64: &[u8; 64],
    raw_header: &[u8],
) -> Result<[u8; 32], KeepassError> {
    let block_key = derive_hmac_block_key(u64::MAX, hmac_key_64);
    hmac_sha256_slices(&*block_key, &[raw_header])
}

/// Verifies a KDBX 4 HMAC block stream and concatenates all ciphertext blocks.
pub(crate) fn decode_hmac_block_stream(
    mut stream: &[u8],
    hmac_key_64: &[u8; 64],
) -> Result<Vec<u8>, KeepassError> {
    let mut out = Vec::new();
    let mut block_index = 0_u64;
    loop {
        let Some(expected_hmac) = take_bytes(&mut stream, 32) else {
            return Err(KeepassError::new(
                KeepassErrorKind::Corrupt,
                "The database could not be read: truncated HMAC block stream.",
            ));
        };
        let Some(size_bytes) = take_bytes(&mut stream, 4) else {
            return Err(KeepassError::new(
                KeepassErrorKind::Corrupt,
                "The database could not be read: truncated HMAC block size.",
            ));
        };
        let block_size = u32::from_le_bytes([
            *size_bytes.first().unwrap_or(&0),
            *size_bytes.get(1).unwrap_or(&0),
            *size_bytes.get(2).unwrap_or(&0),
            *size_bytes.get(3).unwrap_or(&0),
        ]);
        let size_usize = usize::try_from(block_size).unwrap_or(usize::MAX);
        if out.len().saturating_add(size_usize) > MAX_KDBX_STREAM_BYTES {
            return Err(KeepassError::new(
                KeepassErrorKind::Corrupt,
                "The database payload exceeds the maximum safety size.",
            ));
        }
        let Some(block_data) = take_bytes(&mut stream, size_usize) else {
            return Err(KeepassError::new(
                KeepassErrorKind::Corrupt,
                "The database could not be read: truncated HMAC block data.",
            ));
        };
        let idx_le = block_index.to_le_bytes();
        let size_le = block_size.to_le_bytes();
        let block_key = derive_hmac_block_key(block_index, hmac_key_64);
        let computed = hmac_sha256_slices(&*block_key, &[&idx_le, &size_le, block_data])?;
        if !bool::from(computed.ct_eq(expected_hmac)) {
            return Err(KeepassError::new(
                KeepassErrorKind::Corrupt,
                "The database could not be read: HMAC block authentication failed.",
            ));
        }
        if block_size == 0 {
            return Ok(out);
        }
        out.extend_from_slice(block_data);
        block_index = block_index.saturating_add(1);
    }
}

/// Encodes `ciphertext` into a KDBX 4 HMAC block stream (1 MiB chunks + empty terminator).
pub(crate) fn encode_hmac_block_stream(
    ciphertext: &[u8],
    hmac_key_64: &[u8; 64],
) -> Result<Vec<u8>, KeepassError> {
    const CHUNK_SIZE: usize = 1024 * 1024;
    let mut out = Vec::with_capacity(ciphertext.len() + 128);
    let mut block_index = 0_u64;
    for chunk in ciphertext.chunks(CHUNK_SIZE) {
        let len_u32 = u32::try_from(chunk.len()).map_err(|_| {
            KeepassError::new(KeepassErrorKind::Corrupt, "KDBX block exceeds u32 length.")
        })?;
        append_hmac_block(&mut out, block_index, len_u32, chunk, hmac_key_64)?;
        block_index = block_index.saturating_add(1);
    }
    append_hmac_block(&mut out, block_index, 0, &[], hmac_key_64)?;
    Ok(out)
}

fn append_hmac_block(
    out: &mut Vec<u8>,
    block_index: u64,
    block_size: u32,
    block_data: &[u8],
    hmac_key_64: &[u8; 64],
) -> Result<(), KeepassError> {
    let idx_le = block_index.to_le_bytes();
    let size_le = block_size.to_le_bytes();
    let block_key = derive_hmac_block_key(block_index, hmac_key_64);
    let mac = hmac_sha256_slices(&*block_key, &[&idx_le, &size_le, block_data])?;
    out.extend_from_slice(&mac);
    out.extend_from_slice(&size_le);
    out.extend_from_slice(block_data);
    Ok(())
}

/// Decodes and verifies a KDBX 3.1 hashed block stream.
pub(crate) fn decode_hashed_block_stream(mut stream: &[u8]) -> Result<Vec<u8>, KeepassError> {
    let mut out = Vec::new();
    let mut expected_index = 0_u32;
    loop {
        let Some(idx_bytes) = take_bytes(&mut stream, 4) else {
            return Err(KeepassError::new(
                KeepassErrorKind::Corrupt,
                "The database could not be read: truncated hashed block stream.",
            ));
        };
        let block_index = u32::from_le_bytes([
            *idx_bytes.first().unwrap_or(&0),
            *idx_bytes.get(1).unwrap_or(&0),
            *idx_bytes.get(2).unwrap_or(&0),
            *idx_bytes.get(3).unwrap_or(&0),
        ]);
        if block_index != expected_index {
            return Err(KeepassError::new(
                KeepassErrorKind::Corrupt,
                "The database could not be read: hashed block index mismatch.",
            ));
        }
        let Some(block_hash) = take_bytes(&mut stream, 32) else {
            return Err(KeepassError::new(
                KeepassErrorKind::Corrupt,
                "The database could not be read: truncated hashed block digest.",
            ));
        };
        let Some(size_bytes) = take_bytes(&mut stream, 4) else {
            return Err(KeepassError::new(
                KeepassErrorKind::Corrupt,
                "The database could not be read: truncated hashed block size.",
            ));
        };
        let block_size = u32::from_le_bytes([
            *size_bytes.first().unwrap_or(&0),
            *size_bytes.get(1).unwrap_or(&0),
            *size_bytes.get(2).unwrap_or(&0),
            *size_bytes.get(3).unwrap_or(&0),
        ]);
        if block_size == 0 {
            if !bool::from(block_hash.ct_eq(&[0_u8; 32])) {
                return Err(KeepassError::new(
                    KeepassErrorKind::Corrupt,
                    "The database could not be read: invalid hashed block terminator.",
                ));
            }
            return Ok(out);
        }
        let size_usize = usize::try_from(block_size).unwrap_or(usize::MAX);
        if out.len().saturating_add(size_usize) > MAX_KDBX_STREAM_BYTES {
            return Err(KeepassError::new(
                KeepassErrorKind::Corrupt,
                "The database payload exceeds the maximum safety size.",
            ));
        }
        let Some(block_data) = take_bytes(&mut stream, size_usize) else {
            return Err(KeepassError::new(
                KeepassErrorKind::Corrupt,
                "The database could not be read: truncated hashed block data.",
            ));
        };
        let computed = Sha256::digest(block_data);
        if !bool::from(computed.as_slice().ct_eq(block_hash)) {
            return Err(KeepassError::new(
                KeepassErrorKind::Corrupt,
                "The database could not be read: hashed block checksum failed.",
            ));
        }
        out.extend_from_slice(block_data);
        expected_index = expected_index.saturating_add(1);
    }
}

fn derive_hmac_block_key(block_index: u64, hmac_key_64: &[u8; 64]) -> Zeroizing<[u8; 64]> {
    let mut hasher = Sha512::new();
    hasher.update(block_index.to_le_bytes());
    hasher.update(hmac_key_64);
    let digest = hasher.finalize();
    let mut out = Zeroizing::new([0_u8; 64]);
    out.copy_from_slice(&digest);
    out
}

fn hmac_sha256_slices(key: &[u8], parts: &[&[u8]]) -> Result<[u8; 32], KeepassError> {
    let mut mac = HmacSha256::new_from_slice(key)
        .map_err(|_| KeepassError::new(KeepassErrorKind::Corrupt, "HMAC-SHA256 init failed."))?;
    for part in parts {
        mac.update(part);
    }
    let bytes = mac.finalize().into_bytes();
    let mut out = [0_u8; 32];
    out.copy_from_slice(&bytes);
    Ok(out)
}

fn take_bytes<'a>(input: &mut &'a [u8], len: usize) -> Option<&'a [u8]> {
    let (head, tail) = input.split_at_checked(len)?;
    *input = tail;
    Some(head)
}

/// Pure-Rust Salsa20/20 stream cipher (8-byte nonce, 64-bit block counter)
/// with automatic state zeroization on drop.
pub(crate) struct Salsa20Stream {
    state: [u32; 16],
    block: [u8; 64],
    pos: usize,
}

impl Drop for Salsa20Stream {
    fn drop(&mut self) {
        self.state.zeroize();
        self.block.zeroize();
        self.pos = 0;
    }
}

impl Salsa20Stream {
    pub(crate) fn new(key: &[u8; 32], nonce: [u8; 8]) -> Self {
        let mut s = [0_u32; 16];
        s[0] = 0x6170_7865;
        s[1] = le_u32(key, 0);
        s[2] = le_u32(key, 4);
        s[3] = le_u32(key, 8);
        s[4] = le_u32(key, 12);
        s[5] = 0x3320_646E;
        s[6] = le_u32(&nonce, 0);
        s[7] = le_u32(&nonce, 4);
        s[8] = 0;
        s[9] = 0;
        s[10] = 0x7962_2D32;
        s[11] = le_u32(key, 16);
        s[12] = le_u32(key, 20);
        s[13] = le_u32(key, 24);
        s[14] = le_u32(key, 28);
        s[15] = 0x6B20_6574;
        Self {
            state: s,
            block: [0_u8; 64],
            pos: 64,
        }
    }

    pub(crate) fn apply_keystream(&mut self, buf: &mut [u8]) {
        for byte in buf {
            if self.pos >= 64 {
                self.refill_block();
            }
            if let Some(&kb) = self.block.get(self.pos) {
                *byte ^= kb;
            }
            self.pos += 1;
        }
    }

    fn refill_block(&mut self) {
        let mut x = self.state;
        for _ in 0..10 {
            salsa_qr(&mut x, 0, 4, 8, 12);
            salsa_qr(&mut x, 5, 9, 13, 1);
            salsa_qr(&mut x, 10, 14, 2, 6);
            salsa_qr(&mut x, 15, 3, 7, 11);
            salsa_qr(&mut x, 0, 1, 2, 3);
            salsa_qr(&mut x, 5, 6, 7, 4);
            salsa_qr(&mut x, 10, 11, 8, 9);
            salsa_qr(&mut x, 15, 12, 13, 14);
        }
        for (idx, (&xw, &sw)) in x.iter().zip(self.state.iter()).enumerate() {
            let word = xw.wrapping_add(sw).to_le_bytes();
            if let Some(slot) = self.block.get_mut(idx * 4..idx * 4 + 4) {
                slot.copy_from_slice(&word);
            }
        }
        x.zeroize();
        self.state[8] = self.state[8].wrapping_add(1);
        if self.state[8] == 0 {
            self.state[9] = self.state[9].wrapping_add(1);
        }
        self.pos = 0;
    }
}

fn salsa_qr(state: &mut [u32; 16], i0: usize, i1: usize, i2: usize, i3: usize) {
    let (Some(&v0), Some(&v1), Some(&v2), Some(&v3)) =
        (state.get(i0), state.get(i1), state.get(i2), state.get(i3))
    else {
        return;
    };
    let v1 = v1 ^ v0.wrapping_add(v3).rotate_left(7);
    let v2 = v2 ^ v1.wrapping_add(v0).rotate_left(9);
    let v3 = v3 ^ v2.wrapping_add(v1).rotate_left(13);
    let v0 = v0 ^ v3.wrapping_add(v2).rotate_left(18);
    if let Some(slot) = state.get_mut(i0) {
        *slot = v0;
    }
    if let Some(slot) = state.get_mut(i1) {
        *slot = v1;
    }
    if let Some(slot) = state.get_mut(i2) {
        *slot = v2;
    }
    if let Some(slot) = state.get_mut(i3) {
        *slot = v3;
    }
}

fn le_u32(bytes: &[u8], offset: usize) -> u32 {
    let b0 = *bytes.get(offset).unwrap_or(&0);
    let b1 = *bytes.get(offset + 1).unwrap_or(&0);
    let b2 = *bytes.get(offset + 2).unwrap_or(&0);
    let b3 = *bytes.get(offset + 3).unwrap_or(&0);
    u32::from_le_bytes([b0, b1, b2, b3])
}
