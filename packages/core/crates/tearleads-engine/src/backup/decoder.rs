//! Streaming `.tbu` v19 binary archive authenticating decoder matching
//! `packages/client-sdk/src/data/backup/backupStreamDecoder.ts`.

use std::collections::BTreeMap;
use tearleads_core::canonical::StringSet;

use tearleads_client::backup::header::{
    BACKUP_HEADER_SIZE, ParsedBackupFileHeader, parse_backup_file_header,
};
use tearleads_client::ports::BulkCryptoPort;
use zeroize::Zeroizing;

use crate::blobs::{
    BlobByteSource, SliceBlobSource, derive_pbkdf2_sha256_key, read_all_blob_source,
};

use super::decoder_chunks::{
    DecodeState, apply_blob_part_chunk, apply_table_rows_chunk, finalize_active_blob,
    parse_manifest, parse_schema_chunk, verify_end_chunk,
};
use super::decoder_stream::read_chunk_from_source;
pub use super::decoder_stream::{
    DecodedBackupStreamArchive, IndexedBackupBlob, IndexedBlobByteSource, IndexedBlobPart,
};
use super::{
    BACKUP_CHUNK_BLOB_PART, BACKUP_CHUNK_END, BACKUP_CHUNK_MANIFEST, BACKUP_CHUNK_SCHEMA,
    BACKUP_CHUNK_TABLE_ROWS, BackupArchiveBlob, BackupManifest, DecodedBackupArchive,
    EngineBackupError,
};

const BACKUP_HEADER_SIZE_U64: u64 = BACKUP_HEADER_SIZE as u64;

/// Reads and validates the 56-byte `.tbu` v19 binary file header from `source`
/// without reading any following chunks.
///
/// # Errors
/// Returns [`EngineBackupError`] if the header is missing, truncated, or invalid.
pub fn read_backup_file_header_from_source<S: BlobByteSource + ?Sized>(
    source: &S,
) -> Result<ParsedBackupFileHeader, EngineBackupError> {
    if source.byte_length() < BACKUP_HEADER_SIZE_U64 {
        return Ok(parse_backup_file_header(&[])?);
    }
    let header_bytes = source.read_range(0, BACKUP_HEADER_SIZE)?;
    Ok(parse_backup_file_header(&header_bytes)?)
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

/// Inspects only the 56-byte file header and opening `MANIFEST` chunk
/// (`chunk_index = 0`) from `source`, never reading the remainder of the archive.
///
/// # Errors
/// Returns [`EngineBackupError`] if the header, password, or manifest is invalid.
pub fn inspect_backup_manifest_from_source<
    C: BulkCryptoPort + ?Sized,
    S: BlobByteSource + ?Sized,
>(
    crypto: &C,
    source: &S,
    password: Option<&str>,
) -> Result<(ParsedBackupFileHeader, BackupManifest), EngineBackupError> {
    let header = read_backup_file_header_from_source(source)?;
    let key = resolve_decode_key(&header, password)?;
    let mut offset = BACKUP_HEADER_SIZE_U64;
    let (chunk_hdr, _, plaintext) =
        read_chunk_from_source(crypto, source, &header, key.as_deref(), &mut offset, 0)?;
    if chunk_hdr.chunk_type != BACKUP_CHUNK_MANIFEST {
        return Err(EngineBackupError::InvalidArchive(
            "Backup file must begin with a manifest chunk.".to_owned(),
        ));
    }
    let manifest = parse_manifest(&plaintext)?;
    Ok((header, manifest))
}

/// Inspects only the file header and opening `MANIFEST` chunk (`chunk_index = 0`)
/// from an in-memory archive slice (thin wrapper over
/// [`inspect_backup_manifest_from_source`]).
///
/// # Errors
/// Returns [`EngineBackupError`] if the header, password, or manifest is invalid.
pub fn inspect_backup_manifest<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    archive: &[u8],
    password: Option<&str>,
) -> Result<(ParsedBackupFileHeader, BackupManifest), EngineBackupError> {
    let source = SliceBlobSource(archive);
    inspect_backup_manifest_from_source(crypto, &source as &dyn BlobByteSource, password)
}

/// Pass-1 authenticates every chunk of a streamed `.tbu` v19 archive from
/// `source`, verifying chunk sequence numbers, chunk ordering, attachment
/// completeness, trailing bytes, and the final `END` commitment chunk while
/// discarding blob plaintext and keeping only lightweight part offsets for lazy
/// pass-2 reads via [`DecodedBackupStreamArchive::open_blob_source`].
///
/// # Errors
/// Returns [`EngineBackupError`] on wrong password, tampered ciphertext/AAD,
/// decompression bomb, missing `END` chunk, trailing bytes, or count mismatch.
pub fn decode_backup_archive_from_source<
    'a,
    C: BulkCryptoPort + ?Sized,
    S: BlobByteSource + ?Sized,
>(
    crypto: &'a C,
    source: &'a S,
    password: Option<&str>,
) -> Result<DecodedBackupStreamArchive<'a, C, S>, EngineBackupError> {
    let header = read_backup_file_header_from_source(source)?;
    let key = resolve_decode_key(&header, password)?;
    let mut offset = BACKUP_HEADER_SIZE_U64;

    let (h0, _, p0) =
        read_chunk_from_source(crypto, source, &header, key.as_deref(), &mut offset, 0)?;
    if h0.chunk_type != BACKUP_CHUNK_MANIFEST {
        return Err(EngineBackupError::InvalidArchive(
            "Backup file must begin with a manifest chunk.".to_owned(),
        ));
    }
    let manifest = parse_manifest(&p0)?;

    let (h1, _, p1) =
        read_chunk_from_source(crypto, source, &header, key.as_deref(), &mut offset, 1)?;
    if h1.chunk_type != BACKUP_CHUNK_SCHEMA {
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
        seen_blob_keys: StringSet::new(),
        active_blob: None,
        blobs: Vec::new(),
    };
    let mut chunk_index: u32 = 2;
    let mut saw_end = false;
    let total_length = source.byte_length();

    while offset < total_length {
        let (chunk_hdr, payload_file_offset, plaintext) = read_chunk_from_source(
            crypto,
            source,
            &header,
            key.as_deref(),
            &mut offset,
            chunk_index,
        )?;
        chunk_index = chunk_index.checked_add(1).ok_or_else(|| {
            EngineBackupError::InvalidArchive("Backup chunk sequence overflow.".to_owned())
        })?;
        match chunk_hdr.chunk_type {
            BACKUP_CHUNK_TABLE_ROWS => apply_table_rows_chunk(&plaintext, &mut state)?,
            BACKUP_CHUNK_BLOB_PART => {
                apply_blob_part_chunk(chunk_hdr, payload_file_offset, &plaintext, &mut state)?;
            }
            BACKUP_CHUNK_END => {
                finalize_active_blob(&mut state)?;
                if offset != total_length {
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

    Ok(DecodedBackupStreamArchive {
        manifest,
        header,
        tables: state.tables,
        indexes,
        blobs: state.blobs,
        crypto,
        source,
        key,
    })
}

/// Decodes and authenticates every chunk of an in-memory `.tbu` v19 archive
/// slice and materializes all blobs into memory (thin compatibility wrapper
/// over [`decode_backup_archive_from_source`]).
///
/// # Errors
/// Returns [`EngineBackupError`] on wrong password, tampered ciphertext/AAD,
/// decompression bomb, missing `END` chunk, trailing bytes, or count mismatch.
pub fn decode_backup_archive<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    archive: &[u8],
    password: Option<&str>,
) -> Result<DecodedBackupArchive, EngineBackupError> {
    let source = SliceBlobSource(archive);
    let decoded = decode_backup_archive_from_source(crypto, &source, password)?;
    let mut blobs = Vec::with_capacity(decoded.blobs.len());
    for blob in &decoded.blobs {
        let blob_src = decoded.open_blob_source(blob);
        let bytes = read_all_blob_source(&blob_src)?;
        blobs.push(BackupArchiveBlob {
            storage_key: blob.storage_key.clone(),
            bytes,
        });
    }
    Ok(DecodedBackupArchive {
        manifest: decoded.manifest,
        encrypted: decoded.header.encrypted,
        tables: decoded.tables,
        indexes: decoded.indexes,
        blobs,
    })
}
