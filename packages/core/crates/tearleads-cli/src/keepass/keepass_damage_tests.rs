//! A database that is damaged, cut off or tampered with is refused, and the refusal says why.

use sha2::{Digest, Sha256};

use crate::error::CliError;
use crate::keepass::kdbx_header::{
    CIPHER_AES256, KDBX_SIG1, KDBX_SIG2, VarValue, derive_kdbx4_kdf, parse_outer_header,
    serialize_argon2id_kdf, write_tlv_u32,
};
use crate::keepass::streams::{
    decode_hashed_block_stream, decode_hmac_block_stream, encode_hmac_block_stream,
};
use crate::keepass::{KeepassError, KeepassErrorKind};
use crate::keepass_tests::FAST_TEST_KDF;

const HMAC_KEY: [u8; 64] = [7; 64];
/// The writer puts at most this many bytes in one block.
const BLOCK: usize = 1024 * 1024;
/// A block starts with its MAC and its size.
const BLOCK_HEAD: usize = 32 + 4;

/// Checks that the bytes were refused as damaged, for the reason `why`.
#[track_caller]
fn assert_damaged<T>(result: Result<T, KeepassError>, why: &str) {
    assert_eq!(
        result.err().map(|err| (err.kind, err.message)),
        Some((KeepassErrorKind::Corrupt, why.to_owned()))
    );
}

#[track_caller]
fn assert_unreadable<T>(result: Result<T, KeepassError>, why: &str) {
    assert_damaged(result, &format!("The database could not be read: {why}."));
}

#[test]
fn hmac_blocks_are_refused_when_changed_moved_dropped_or_cut_off() -> Result<(), CliError> {
    let decode = |stream: &[u8]| decode_hmac_block_stream(stream, &HMAC_KEY);
    let data = vec![0xA5_u8; BLOCK + 10];
    let stream = encode_hmac_block_stream(&data, &HMAC_KEY).map_err(CliError::runtime)?;
    assert!(decode(&stream).is_ok_and(|decoded| decoded == data));

    let (first, rest) = stream.split_at(BLOCK_HEAD + BLOCK);
    let (second, end) = rest.split_at(BLOCK_HEAD + 10);
    let mut changed = stream.clone();
    changed[BLOCK_HEAD] ^= 1;
    for tampered in [
        changed,
        [second, first, end].concat(),
        [second, end].concat(),
        [first, end].concat(),
    ] {
        assert_unreadable(decode(&tampered), "HMAC block authentication failed");
    }

    for (kept, missing) in [
        (0, "stream"),
        (31, "stream"),
        (BLOCK_HEAD - 1, "size"),
        (BLOCK_HEAD + 9, "data"),
    ] {
        assert_unreadable(
            decode(&second[..kept]),
            &format!("truncated HMAC block {missing}"),
        );
    }

    let mut huge = second.to_vec();
    huge[32..BLOCK_HEAD].copy_from_slice(&u32::MAX.to_le_bytes());
    assert_damaged(
        decode(&huge),
        "The database payload exceeds the maximum safety size.",
    );
    Ok(())
}

fn hashed_block(index: u32, data: &[u8]) -> Vec<u8> {
    let hash = if data.is_empty() {
        [0; 32]
    } else {
        Sha256::digest(data).into()
    };
    let size = u32::try_from(data.len()).unwrap_or(u32::MAX).to_le_bytes();
    [&index.to_le_bytes(), hash.as_slice(), &size, data].concat()
}

#[test]
fn hashed_blocks_are_refused_when_changed_moved_or_cut_off() {
    let decode = decode_hashed_block_stream;
    let (first, second, end) = (
        hashed_block(0, b"first"),
        hashed_block(1, b"second"),
        hashed_block(2, b""),
    );
    let whole = [first.as_slice(), &second, &end].concat();
    assert!(decode(&whole).is_ok_and(|decoded| decoded == b"firstsecond"));

    assert_unreadable(
        decode(&[second.as_slice(), &first, &end].concat()),
        "hashed block index mismatch",
    );
    let mut changed = first.clone();
    changed[40] ^= 1;
    assert_unreadable(decode(&changed), "hashed block checksum failed");
    let mut false_end = hashed_block(0, b"");
    false_end[4] = 1;
    assert_unreadable(decode(&false_end), "invalid hashed block terminator");

    for (kept, missing) in [(3, "stream"), (35, "digest"), (39, "size"), (44, "data")] {
        assert_unreadable(
            decode(&first[..kept]),
            &format!("truncated hashed block {missing}"),
        );
    }

    let mut huge = first;
    huge[36..40].copy_from_slice(&u32::MAX.to_le_bytes());
    assert_damaged(
        decode(&huge),
        "The database payload exceeds the maximum safety size.",
    );
}

/// The start of a KDBX 4 file, up to the end of its header.
fn kdbx4_header() -> Vec<u8> {
    let mut header = Vec::new();
    header.extend_from_slice(&KDBX_SIG1.to_le_bytes());
    header.extend_from_slice(&KDBX_SIG2.to_le_bytes());
    header.extend_from_slice(&1_u16.to_le_bytes());
    header.extend_from_slice(&4_u16.to_le_bytes());
    write_tlv_u32(&mut header, 2, &CIPHER_AES256);
    write_tlv_u32(&mut header, 4, &[0x12; 32]);
    write_tlv_u32(&mut header, 7, &[0x56; 16]);
    write_tlv_u32(
        &mut header,
        11,
        &serialize_argon2id_kdf(&[0x34; 32], FAST_TEST_KDF),
    );
    write_tlv_u32(&mut header, 0, b"\r\n\r\n");
    header
}

#[test]
fn a_header_is_refused_wherever_it_is_cut_off() {
    let header = kdbx4_header();
    assert!(parse_outer_header(&header).is_ok_and(|parsed| parsed.raw_header_len == header.len()));
    for len in 12..header.len() {
        assert_unreadable(
            parse_outer_header(&header[..len]),
            "the file is cut off or damaged",
        );
    }
}

#[test]
fn a_key_derivation_without_one_of_its_parameters_is_refused() -> Result<(), CliError> {
    const AES_KDF: [u8; 16] = [
        0xC9, 0xD9, 0xF3, 0x9A, 0x62, 0x8A, 0x44, 0x60, 0xBF, 0x74, 0x0D, 0x08, 0xC1, 0x8A, 0x4F,
        0xEA,
    ];
    let argon2 = parse_outer_header(&kdbx4_header())
        .map_err(CliError::runtime)?
        .kdf_params
        .unwrap_or_default();
    assert!(derive_kdbx4_kdf(&[1; 32], &argon2).is_ok());
    let mut aes = argon2.clone();
    let _ = aes.insert("$UUID".to_owned(), VarValue::Bytes(AES_KDF.to_vec()));
    let _ = aes.insert("R".to_owned(), VarValue::U64(2));
    assert!(derive_kdbx4_kdf(&[1; 32], &aes).is_ok());

    for (params, left_out, why) in [
        (&argon2, "$UUID", "KDF parameters missing $UUID"),
        (&argon2, "S", "Argon2 KDF missing salt"),
        (&argon2, "M", "Argon2 KDF missing M"),
        (&argon2, "I", "Argon2 KDF missing I"),
        (&argon2, "P", "Argon2 KDF missing P"),
        (&aes, "S", "AES-KDF missing seed"),
        (&aes, "R", "AES-KDF missing rounds"),
    ] {
        let mut params = params.clone();
        let _ = params.remove(left_out);
        assert_unreadable(derive_kdbx4_kdf(&[1; 32], &params), why);
    }
    Ok(())
}
