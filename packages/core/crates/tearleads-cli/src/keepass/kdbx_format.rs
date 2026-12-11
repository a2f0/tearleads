//! KDBX 3.1 and KDBX 4 end-to-end container decryption and KDBX 4 encryption
//! over [`crate::keepass::kdbx_header`], [`crate::keepass::crypto`], and
//! [`crate::keepass::streams`].

use std::io::{Read, Write};

use argon2::Algorithm;
use flate2::Compression;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tearleads_client::ports::RngPort;
use zeroize::Zeroizing;

use crate::keepass::crypto::{
    Argon2KdfInput, decrypt_outer_payload, derive_aes_kdf, derive_argon2_kdf,
    derive_master_and_hmac_keys, encrypt_outer_aes256_cbc,
};
use crate::keepass::kdbx_header::{
    CIPHER_AES256, KDBX_SIG1, KDBX_SIG2, OuterHeader, derive_kdbx4_kdf, parse_kdbx4_inner_header,
    parse_outer_header, serialize_argon2id_kdf, write_tlv_u32,
};
use crate::keepass::kdbx_xml_write::build_kdbx4_xml;
use crate::keepass::streams::{
    InnerStreamCipher, MAX_KDBX_STREAM_BYTES, compute_kdbx4_header_hmac,
    decode_hashed_block_stream, decode_hmac_block_stream, encode_hmac_block_stream,
};
use crate::keepass::{KeepassError, KeepassErrorKind, KeepassOutputGroup, KeepassWriteOptions};

/// Decrypted KDBX inner payload ready for XML parsing.
pub(crate) struct DecryptedKdbx {
    /// KDBX major format version (`3` or `4`).
    pub(crate) major_version: u16,
    /// SHA-256 of the raw outer header (verified against `<HeaderHash>` in KDBX 3).
    pub(crate) header_sha256: [u8; 32],
    /// Initialized inner random stream cipher for `<Value Protected="True">`.
    pub(crate) inner_stream: InnerStreamCipher,
    /// KDBX 4 inner header binary attachment byte lengths indexed by `Ref`.
    pub(crate) inner_binary_lengths: Vec<usize>,
    /// UTF-8 XML body.
    pub(crate) xml: Zeroizing<String>,
}

/// Decrypts a KDBX 3.1 or KDBX 4 binary database into [`DecryptedKdbx`].
pub(crate) fn decrypt_kdbx(
    bytes: &[u8],
    composite_key: &[u8; 32],
) -> Result<DecryptedKdbx, KeepassError> {
    let header = parse_outer_header(bytes)?;
    let raw_header = bytes.get(..header.raw_header_len).ok_or_else(|| {
        KeepassError::new(
            KeepassErrorKind::Corrupt,
            "The database could not be read: the file is cut off or damaged.",
        )
    })?;
    let header_sha256_digest = Sha256::digest(raw_header);
    let mut header_sha256 = [0_u8; 32];
    header_sha256.copy_from_slice(&header_sha256_digest);
    let body = bytes.get(header.raw_header_len..).unwrap_or(&[]);

    if header.major == 3 {
        decrypt_kdbx3(&header, body, composite_key, header_sha256)
    } else {
        decrypt_kdbx4(&header, raw_header, body, composite_key, header_sha256)
    }
}

fn decrypt_kdbx3(
    header: &OuterHeader,
    body: &[u8],
    composite_key: &[u8; 32],
    header_sha256: [u8; 32],
) -> Result<DecryptedKdbx, KeepassError> {
    let seed = header.transform_seed.as_deref().ok_or_else(|| {
        KeepassError::new(
            KeepassErrorKind::Corrupt,
            "The database could not be read: missing KDBX 3 TransformSeed.",
        )
    })?;
    let rounds = header.transform_rounds.ok_or_else(|| {
        KeepassError::new(
            KeepassErrorKind::Corrupt,
            "The database could not be read: missing KDBX 3 TransformRounds.",
        )
    })?;
    let expected_start = header.stream_start_bytes.ok_or_else(|| {
        KeepassError::new(
            KeepassErrorKind::Corrupt,
            "The database could not be read: missing KDBX 3 StreamStartBytes.",
        )
    })?;
    let transformed = derive_aes_kdf(composite_key, seed, rounds)?;
    let (master_key, _) = derive_master_and_hmac_keys(&header.master_seed, &transformed);
    let decrypted = decrypt_outer_payload(header.cipher, &master_key, &header.encryption_iv, body)?;
    let Some((start, rest)) = decrypted.split_at_checked(32) else {
        return Err(KeepassError::new(
            KeepassErrorKind::WrongKey,
            "The master password or key file is wrong.",
        ));
    };
    if !bool::from(start.ct_eq(&expected_start)) {
        return Err(KeepassError::new(
            KeepassErrorKind::WrongKey,
            "The master password or key file is wrong.",
        ));
    }
    let assembled = Zeroizing::new(decode_hashed_block_stream(rest)?);
    let xml_bytes = if header.compressed {
        gunzip_bounded(&assembled)?
    } else {
        assembled
    };
    let xml = Zeroizing::new(String::from_utf8(xml_bytes.to_vec()).map_err(|_| {
        KeepassError::new(
            KeepassErrorKind::Corrupt,
            "The database could not be read: decrypted XML is not valid UTF-8.",
        )
    })?);
    let stream_id = header.inner_stream_id.unwrap_or(0);
    let stream_key = header.protected_stream_key.as_deref().unwrap_or(&[]);
    let inner_stream = InnerStreamCipher::new(stream_id, stream_key)?;
    Ok(DecryptedKdbx {
        major_version: 3,
        header_sha256,
        inner_stream,
        inner_binary_lengths: Vec::new(),
        xml,
    })
}

fn decrypt_kdbx4(
    header: &OuterHeader,
    raw_header: &[u8],
    body: &[u8],
    composite_key: &[u8; 32],
    header_sha256: [u8; 32],
) -> Result<DecryptedKdbx, KeepassError> {
    if body.len() < 64 {
        return Err(KeepassError::new(
            KeepassErrorKind::Corrupt,
            "The database could not be read: the file is cut off or damaged.",
        ));
    }
    let stored_sha = body.get(..32).unwrap_or(&[]);
    let stored_hmac = body.get(32..64).unwrap_or(&[]);
    let block_stream = body.get(64..).unwrap_or(&[]);
    if !bool::from(stored_sha.ct_eq(&header_sha256)) {
        return Err(KeepassError::new(
            KeepassErrorKind::Corrupt,
            "The database could not be read: outer header SHA-256 mismatch.",
        ));
    }
    let kdf_map = header.kdf_params.as_ref().ok_or_else(|| {
        KeepassError::new(
            KeepassErrorKind::Corrupt,
            "The database could not be read: missing KDBX 4 KDF parameters.",
        )
    })?;
    let transformed = derive_kdbx4_kdf(composite_key, kdf_map)?;
    let (master_key, hmac_key_64) = derive_master_and_hmac_keys(&header.master_seed, &transformed);
    let expected_hmac = compute_kdbx4_header_hmac(&hmac_key_64, raw_header)?;
    if !bool::from(expected_hmac.ct_eq(stored_hmac)) {
        return Err(KeepassError::new(
            KeepassErrorKind::WrongKey,
            "The master password or key file is wrong.",
        ));
    }
    let ciphertext = decode_hmac_block_stream(block_stream, &hmac_key_64)?;
    let decrypted = decrypt_outer_payload(
        header.cipher,
        &master_key,
        &header.encryption_iv,
        &ciphertext,
    )?;
    let inner_payload = if header.compressed {
        gunzip_bounded(&decrypted)?
    } else {
        decrypted
    };
    let (inner_stream, inner_binary_lengths, xml_slice) = parse_kdbx4_inner_header(&inner_payload)?;
    let xml = Zeroizing::new(String::from_utf8(xml_slice.to_vec()).map_err(|_| {
        KeepassError::new(
            KeepassErrorKind::Corrupt,
            "The database could not be read: decrypted XML is not valid UTF-8.",
        )
    })?);
    Ok(DecryptedKdbx {
        major_version: 4,
        header_sha256,
        inner_stream,
        inner_binary_lengths,
        xml,
    })
}

/// Encrypts `root` into a KDBX 4 file (AES-256-CBC, Argon2id, `ChaCha20` inner
/// stream, `GZip`).
pub(crate) fn encrypt_kdbx4<R: RngPort + ?Sized>(
    root: &KeepassOutputGroup,
    options: &KeepassWriteOptions<'_>,
    composite_key: &[u8; 32],
    rng: &mut R,
) -> Result<Vec<u8>, KeepassError> {
    let mut master_seed = Zeroizing::new([0_u8; 32]);
    let mut encryption_iv = [0_u8; 16];
    let mut kdf_salt = [0_u8; 32];
    let mut inner_key = Zeroizing::new([0_u8; 64]);
    rng.fill_bytes(&mut *master_seed)
        .map_err(|e| KeepassError::new(KeepassErrorKind::Corrupt, e.to_string()))?;
    rng.fill_bytes(&mut encryption_iv)
        .map_err(|e| KeepassError::new(KeepassErrorKind::Corrupt, e.to_string()))?;
    rng.fill_bytes(&mut kdf_salt)
        .map_err(|e| KeepassError::new(KeepassErrorKind::Corrupt, e.to_string()))?;
    rng.fill_bytes(&mut *inner_key)
        .map_err(|e| KeepassError::new(KeepassErrorKind::Corrupt, e.to_string()))?;

    let mut inner_cipher = InnerStreamCipher::new(3, &*inner_key)?;
    let xml = Zeroizing::new(build_kdbx4_xml(
        root,
        options.name,
        options.now_iso,
        &mut inner_cipher,
        rng,
    )?);

    let mut inner_buf = Zeroizing::new(Vec::with_capacity(xml.len() + 128));
    write_tlv_u32(&mut inner_buf, 1, &3_u32.to_le_bytes());
    write_tlv_u32(&mut inner_buf, 2, &*inner_key);
    write_tlv_u32(&mut inner_buf, 0, &[]);
    inner_buf.extend_from_slice(xml.as_bytes());

    let compressed = Zeroizing::new(gzip_bytes(&inner_buf)?);
    let kdf_bytes = serialize_argon2id_kdf(&kdf_salt, options.kdf);

    let mut raw_header = Vec::with_capacity(256);
    raw_header.extend_from_slice(&KDBX_SIG1.to_le_bytes());
    raw_header.extend_from_slice(&KDBX_SIG2.to_le_bytes());
    raw_header.extend_from_slice(&0_u16.to_le_bytes());
    raw_header.extend_from_slice(&4_u16.to_le_bytes());
    write_tlv_u32(&mut raw_header, 2, &CIPHER_AES256);
    write_tlv_u32(&mut raw_header, 3, &1_u32.to_le_bytes());
    write_tlv_u32(&mut raw_header, 4, &*master_seed);
    write_tlv_u32(&mut raw_header, 7, &encryption_iv);
    write_tlv_u32(&mut raw_header, 11, &kdf_bytes);
    write_tlv_u32(&mut raw_header, 0, b"\r\n\r\n");

    let transformed = derive_argon2_kdf(
        composite_key,
        &Argon2KdfInput {
            algorithm: Algorithm::Argon2id,
            version: 0x13,
            salt: &kdf_salt,
            memory_bytes: options.kdf.memory_bytes,
            iterations: options.kdf.iterations,
            parallelism: options.kdf.parallelism,
            secret_key: None,
            assoc_data: None,
        },
    )?;
    let (master_key, hmac_key_64) = derive_master_and_hmac_keys(&master_seed, &transformed);
    let header_sha = Sha256::digest(&raw_header);
    let header_hmac = compute_kdbx4_header_hmac(&hmac_key_64, &raw_header)?;
    let ciphertext = encrypt_outer_aes256_cbc(&master_key, &encryption_iv, &compressed)?;
    let blocks = encode_hmac_block_stream(&ciphertext, &hmac_key_64)?;

    let mut out = Vec::with_capacity(raw_header.len() + 64 + blocks.len());
    out.extend_from_slice(&raw_header);
    out.extend_from_slice(&header_sha);
    out.extend_from_slice(&header_hmac);
    out.extend_from_slice(&blocks);
    Ok(out)
}

fn gunzip_bounded(input: &[u8]) -> Result<Zeroizing<Vec<u8>>, KeepassError> {
    let decoder = GzDecoder::new(input);
    let cap = u64::try_from(MAX_KDBX_STREAM_BYTES).unwrap_or(u64::MAX);
    let mut out = Zeroizing::new(Vec::new());
    decoder
        .take(cap.saturating_add(1))
        .read_to_end(&mut out)
        .map_err(|err| {
            KeepassError::new(
                KeepassErrorKind::Corrupt,
                format!("The database could not be read: gzip decompression failed ({err})."),
            )
        })?;
    if out.len() > MAX_KDBX_STREAM_BYTES {
        return Err(KeepassError::new(
            KeepassErrorKind::Corrupt,
            "The database could not be read: decompressed payload exceeds maximum safety limit.",
        ));
    }
    Ok(out)
}

fn gzip_bytes(input: &[u8]) -> Result<Vec<u8>, KeepassError> {
    let mut enc = GzEncoder::new(Vec::new(), Compression::default());
    enc.write_all(input).map_err(|err| {
        KeepassError::new(
            KeepassErrorKind::Corrupt,
            format!("gzip compression failed: {err}"),
        )
    })?;
    enc.finish().map_err(|err| {
        KeepassError::new(
            KeepassErrorKind::Corrupt,
            format!("gzip finish failed: {err}"),
        )
    })
}
