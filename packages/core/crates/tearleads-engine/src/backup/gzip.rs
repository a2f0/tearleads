//! Gzip (RFC 1952) framing for the compressed chunks of a `.tbu` archive.
//!
//! `flate2` does the compression. Its own gzip types would bring in
//! `crc32fast`, whose 16 KB of lookup tables add 16 KB to the gzipped engine
//! WebAssembly. [`CRC32_TABLES`] builds its tables in memory instead.

use std::array;
use std::io::{Read, Write};
use std::sync::LazyLock;

use flate2::Compression;
use flate2::bufread::DeflateDecoder;
use flate2::write::DeflateEncoder;

use super::{EngineBackupError, MAX_BACKUP_DECOMPRESSED_CHUNK_BYTES};

/// Deflate, no optional fields, no time stamp, unknown operating system.
const HEADER: [u8; 10] = [0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff];

/// The CRC-32 polynomial of gzip, lowest power in the highest bit.
const CRC32_POLYNOMIAL: u32 = 0xedb8_8320;

/// Entry `b` of table `n` is the remainder of byte `b` followed by `n` zero
/// bytes, so that [`crc32`] can look up eight bytes at once.
///
/// Built at run time on purpose: a constant would be stored in the module.
static CRC32_TABLES: LazyLock<[[u32; 256]; 8]> = LazyLock::new(|| {
    let mut remainders = [0; 256];
    for (remainder, byte) in remainders.iter_mut().zip(0..) {
        *remainder = byte;
    }
    array::from_fn(|_| {
        for remainder in &mut remainders {
            for _ in 0..8 {
                let carry = *remainder & 1;
                *remainder = (*remainder >> 1) ^ (carry * CRC32_POLYNOMIAL);
            }
        }
        remainders
    })
});

fn crc32(bytes: &[u8]) -> u32 {
    let tables = &*CRC32_TABLES;
    let look_up =
        |table: &[u32; 256], byte: u8| table.get(usize::from(byte)).copied().unwrap_or_default();
    let [first_table, ..] = tables;
    let (blocks, rest) = bytes.as_chunks::<8>();
    let mut crc = u32::MAX;
    for block in blocks {
        let block = u64::from_le_bytes(*block) ^ u64::from(crc);
        crc = tables
            .iter()
            .rev()
            .zip(block.to_le_bytes())
            .fold(0, |crc, (table, byte)| crc ^ look_up(table, byte));
    }
    for byte in rest {
        let [low, ..] = crc.to_le_bytes();
        crc = (crc >> 8) ^ look_up(first_table, low ^ byte);
    }
    !crc
}

/// The CRC-32 of `plaintext` and its length modulo 2^32, both little-endian.
fn trailer(plaintext: &[u8]) -> [u8; 8] {
    let length = (plaintext.len() as u64) << 32;
    (length | u64::from(crc32(plaintext))).to_le_bytes()
}

/// Compresses one chunk into a gzip stream.
pub(super) fn gzip_compress(plaintext: &[u8]) -> Result<Vec<u8>, EngineBackupError> {
    let compress = || {
        let mut encoder = DeflateEncoder::new(HEADER.to_vec(), Compression::default());
        encoder.write_all(plaintext)?;
        encoder.finish()
    };
    let mut gzip = compress().map_err(|e: std::io::Error| {
        EngineBackupError::InvalidArchive(format!("gzip compress failed: {e}"))
    })?;
    gzip.extend(trailer(plaintext));
    Ok(gzip)
}

/// Decompresses the gzip stream of one chunk. Stops at the limit for a chunk,
/// and refuses a stream that does not end with the trailer of what it holds.
///
/// Refuses optional header fields, which no writer of `.tbu` archives uses.
pub(super) fn gzip_decompress_bounded(gzip: &[u8]) -> Result<Vec<u8>, EngineBackupError> {
    let failed = |reason: &str| {
        EngineBackupError::InvalidArchive(format!("gzip decompress failed: {reason}"))
    };
    let Some(([0x1f, 0x8b, 8, 0, ..], deflated)) = gzip.split_first_chunk::<10>() else {
        return Err(failed("unsupported header"));
    };
    let limit = u64::try_from(MAX_BACKUP_DECOMPRESSED_CHUNK_BYTES)
        .unwrap_or(u64::MAX)
        .saturating_add(1);
    let mut decoder = DeflateDecoder::new(deflated);
    let mut plaintext = Vec::new();
    decoder
        .by_ref()
        .take(limit)
        .read_to_end(&mut plaintext)
        .map_err(|e| failed(&e.to_string()))?;
    if plaintext.len() > MAX_BACKUP_DECOMPRESSED_CHUNK_BYTES {
        return Err(EngineBackupError::InvalidArchive(format!(
            "Backup chunk exceeds the {MAX_BACKUP_DECOMPRESSED_CHUNK_BYTES}-byte limit."
        )));
    }
    if decoder.into_inner() != trailer(&plaintext) {
        return Err(failed("wrong checksum or length"));
    }
    Ok(plaintext)
}

#[cfg(test)]
#[path = "gzip_tests.rs"]
mod tests;
