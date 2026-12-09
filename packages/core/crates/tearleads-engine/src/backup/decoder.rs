//! Streaming `.tbu` v19 binary archive authenticating decoder matching
//! `packages/client-sdk/src/data/backup/backupStreamDecoder.ts`.

use std::collections::{BTreeMap, BTreeSet};
use std::io::Read;

use flate2::read::GzDecoder;
use tearleads_client::backup::header::{
    BACKUP_CHUNK_HEADER_SIZE, BACKUP_HEADER_SIZE, ParsedBackupFileHeader, build_backup_chunk_aad,
    derive_backup_chunk_iv, parse_backup_chunk_header, parse_backup_file_header,
};
use tearleads_client::ports::BulkCryptoPort;
use zeroize::Zeroizing;

use crate::blobs::derive_pbkdf2_sha256_key;

use super::decoder_chunks::{
    DecodeState, apply_blob_part_chunk, apply_table_rows_chunk, finalize_active_blob,
    parse_manifest, parse_schema_chunk, verify_end_chunk,
};
use super::{
    BACKUP_CHUNK_BLOB_PART, BACKUP_CHUNK_END, BACKUP_CHUNK_MANIFEST, BACKUP_CHUNK_SCHEMA,
    BACKUP_CHUNK_TABLE_ROWS, BackupManifest, DecodedBackupArchive, EngineBackupError,
    MAX_BACKUP_DECOMPRESSED_CHUNK_BYTES,
};

fn gzip_decompress_bounded(compressed: &[u8]) -> Result<Vec<u8>, EngineBackupError> {
    let decoder = GzDecoder::new(compressed);
    let limit = u64::try_from(MAX_BACKUP_DECOMPRESSED_CHUNK_BYTES)
        .unwrap_or(u64::MAX)
        .saturating_add(1);
    let mut out = Vec::new();
    decoder
        .take(limit)
        .read_to_end(&mut out)
        .map_err(|e| EngineBackupError::InvalidArchive(format!("gzip decompress failed: {e}")))?;
    if out.len() > MAX_BACKUP_DECOMPRESSED_CHUNK_BYTES {
        return Err(EngineBackupError::InvalidArchive(format!(
            "Backup chunk exceeds the {MAX_BACKUP_DECOMPRESSED_CHUNK_BYTES}-byte limit."
        )));
    }
    Ok(out)
}

fn read_chunk<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    header: &ParsedBackupFileHeader,
    key: Option<&Zeroizing<[u8; 32]>>,
    archive: &[u8],
    offset: &mut usize,
    chunk_index: u32,
) -> Result<(u8, Vec<u8>), EngineBackupError> {
    let hdr_end = offset
        .checked_add(BACKUP_CHUNK_HEADER_SIZE)
        .ok_or_else(|| {
            EngineBackupError::InvalidArchive("Backup chunk header truncated.".to_owned())
        })?;
    let hdr_slice = archive.get(*offset..hdr_end).ok_or_else(|| {
        EngineBackupError::InvalidArchive("Backup chunk header truncated.".to_owned())
    })?;
    let parsed_hdr = parse_backup_chunk_header(hdr_slice, f64::from(chunk_index))?;
    let payload_len = usize::try_from(parsed_hdr.payload_length).unwrap_or(usize::MAX);
    let payload_end = hdr_end.checked_add(payload_len).ok_or_else(|| {
        EngineBackupError::InvalidArchive("Backup chunk payload truncated.".to_owned())
    })?;
    let payload_slice = archive.get(hdr_end..payload_end).ok_or_else(|| {
        EngineBackupError::InvalidArchive("Backup chunk payload truncated.".to_owned())
    })?;
    *offset = payload_end;

    let body = if let Some(k) = key {
        let iv = derive_backup_chunk_iv(&header.base_iv, f64::from(chunk_index))?;
        let aad =
            build_backup_chunk_aad(&header.raw_header_bytes, &parsed_hdr.raw_chunk_header_bytes)?;
        crypto
            .aes_256_gcm_open(&**k, &iv, &aad, payload_slice)
            .map_err(|_| {
                EngineBackupError::Authentication(
                    "Backup password is incorrect or the file is corrupt.".to_owned(),
                )
            })?
    } else {
        payload_slice.to_vec()
    };

    let plaintext = if parsed_hdr.compressed {
        gzip_decompress_bounded(&body)?
    } else {
        if body.len() > MAX_BACKUP_DECOMPRESSED_CHUNK_BYTES {
            return Err(EngineBackupError::InvalidArchive(format!(
                "Backup chunk exceeds the {MAX_BACKUP_DECOMPRESSED_CHUNK_BYTES}-byte limit."
            )));
        }
        body
    };
    Ok((parsed_hdr.chunk_type, plaintext))
}

fn resolve_decode_key(
    header: &ParsedBackupFileHeader,
    password: Option<&str>,
) -> Result<Option<Zeroizing<[u8; 32]>>, EngineBackupError> {
    if !header.encrypted {
        return Ok(None);
    }
    let pw = password.filter(|p| !p.is_empty()).ok_or_else(|| {
        EngineBackupError::Authentication("Enter the restore password.".to_owned())
    })?;
    Ok(Some(derive_pbkdf2_sha256_key(
        pw.as_bytes(),
        &header.salt,
        header.kdf_iterations,
    )?))
}

/// Inspects only the file header and opening `MANIFEST` chunk (`chunk_index = 0`).
///
/// # Errors
/// Returns [`EngineBackupError`] if the header, password, or manifest is invalid.
pub fn inspect_backup_manifest<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    archive: &[u8],
    password: Option<&str>,
) -> Result<(ParsedBackupFileHeader, BackupManifest), EngineBackupError> {
    let header = parse_backup_file_header(archive)?;
    let key = resolve_decode_key(&header, password)?;
    let mut offset = BACKUP_HEADER_SIZE;
    let (chunk_type, plaintext) =
        read_chunk(crypto, &header, key.as_ref(), archive, &mut offset, 0)?;
    if chunk_type != BACKUP_CHUNK_MANIFEST {
        return Err(EngineBackupError::InvalidArchive(
            "Backup file must begin with a manifest chunk.".to_owned(),
        ));
    }
    let manifest = parse_manifest(&plaintext)?;
    Ok((header, manifest))
}

/// Decodes and authenticates every chunk of a `.tbu` v19 archive, verifying
/// chunk sequence numbers, chunk ordering, attachment completeness, trailing
/// bytes, and the final `END` commitment chunk before returning.
///
/// # Errors
/// Returns [`EngineBackupError`] on wrong password, tampered ciphertext/AAD,
/// decompression bomb, missing `END` chunk, trailing bytes, or count mismatch.
pub fn decode_backup_archive<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    archive: &[u8],
    password: Option<&str>,
) -> Result<DecodedBackupArchive, EngineBackupError> {
    let header = parse_backup_file_header(archive)?;
    let key = resolve_decode_key(&header, password)?;
    let mut offset = BACKUP_HEADER_SIZE;

    let (t0, p0) = read_chunk(crypto, &header, key.as_ref(), archive, &mut offset, 0)?;
    if t0 != BACKUP_CHUNK_MANIFEST {
        return Err(EngineBackupError::InvalidArchive(
            "Backup file must begin with a manifest chunk.".to_owned(),
        ));
    }
    let manifest = parse_manifest(&p0)?;

    let (t1, p1) = read_chunk(crypto, &header, key.as_ref(), archive, &mut offset, 1)?;
    if t1 != BACKUP_CHUNK_SCHEMA {
        return Err(EngineBackupError::InvalidArchive(
            "Backup file is missing its database schema chunk.".to_owned(),
        ));
    }
    let (tables, indexes) = parse_schema_chunk(&p1)?;
    let mut table_index_by_name = BTreeMap::new();
    for (idx, table) in tables.iter().enumerate() {
        if table_index_by_name
            .insert(table.name.clone(), idx)
            .is_some()
        {
            return Err(EngineBackupError::InvalidArchive(format!(
                "Backup schema lists table {} more than once.",
                table.name
            )));
        }
    }

    let mut state = DecodeState {
        tables,
        table_index_by_name,
        in_blobs: false,
        decoded_rows: 0,
        decoded_blob_bytes: 0,
        seen_blob_keys: BTreeSet::new(),
        active_blob: None,
        blobs: Vec::new(),
    };
    let mut chunk_index: u32 = 2;
    let mut saw_end = false;

    while offset < archive.len() {
        let (ctype, plaintext) = read_chunk(
            crypto,
            &header,
            key.as_ref(),
            archive,
            &mut offset,
            chunk_index,
        )?;
        chunk_index = chunk_index.checked_add(1).ok_or_else(|| {
            EngineBackupError::InvalidArchive("Backup chunk sequence overflow.".to_owned())
        })?;
        match ctype {
            BACKUP_CHUNK_TABLE_ROWS => apply_table_rows_chunk(&plaintext, &mut state)?,
            BACKUP_CHUNK_BLOB_PART => apply_blob_part_chunk(&plaintext, &mut state)?,
            BACKUP_CHUNK_END => {
                finalize_active_blob(&mut state)?;
                if offset != archive.len() {
                    return Err(EngineBackupError::InvalidArchive(
                        "Backup file contains unexpected trailing bytes.".to_owned(),
                    ));
                }
                verify_end_chunk(&plaintext, &manifest, chunk_index, &state)?;
                saw_end = true;
                break;
            }
            _ => {
                return Err(EngineBackupError::InvalidArchive(
                    "Backup file contains an unexpected chunk order.".to_owned(),
                ));
            }
        }
    }
    if !saw_end {
        return Err(EngineBackupError::InvalidArchive(
            "Backup file is truncated (missing end chunk).".to_owned(),
        ));
    }

    Ok(DecodedBackupArchive {
        manifest,
        encrypted: header.encrypted,
        tables: state.tables,
        indexes,
        blobs: state.blobs,
    })
}
