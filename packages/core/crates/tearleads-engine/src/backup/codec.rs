//! Streaming `.tbu` v19 binary archive encoder and shared JSON helpers
//! matching `packages/client-sdk/src/data/backup/backupStreamEncoder.ts`.

use std::io::Write;

use flate2::Compression;
use flate2::write::GzEncoder;
use serde_json::{Map, Value, json};
use tearleads_client::backup::header::{
    BACKUP_FORMAT_VERSION, BACKUP_HEADER_SIZE, BACKUP_IV_BYTES, BACKUP_SALT_BYTES,
    build_backup_chunk_aad, derive_backup_chunk_iv, encode_backup_chunk_header,
    encode_backup_file_header,
};
use tearleads_client::backup::table::{BackupIndex, BackupRow, BackupSqlValue, BackupTable};
use tearleads_client::ports::{BulkCryptoPort, RngPort};
use zeroize::Zeroizing;

use crate::blobs::{BlobError, SliceBlobSource, derive_pbkdf2_sha256_key};

use super::{
    BACKUP_BLOB_CHUNK_SIZE_BYTES, BACKUP_CHUNK_BLOB_PART, BACKUP_CHUNK_END, BACKUP_CHUNK_MANIFEST,
    BACKUP_CHUNK_SCHEMA, BACKUP_CHUNK_TABLE_ROWS, BACKUP_DEFAULT_KDF_ITERATIONS,
    BACKUP_FILE_EXTENSION, BACKUP_MANIFEST_FORMAT, BACKUP_TARGET_TABLE_ROWS_CHUNK_BYTES,
    BackupArchiveBlob, BackupManifest, BackupSourceMetadata, BackupSummary, EngineBackupError,
    MAX_BACKUP_DECOMPRESSED_CHUNK_BYTES,
};
pub use super::{BackupBlobStreamEntry, BackupByteSink, VecBackupSink};

const BACKUP_GCM_TAG_BYTES: usize = 16;

/// Formats the canonical `.tbu` backup filename from `created_at` and optional
/// `signing_fingerprint` (matching `createBackupFileName`).
#[must_use]
pub fn create_backup_file_name_from_parts(
    created_at: &str,
    signing_fingerprint: Option<&str>,
) -> String {
    let timestamp = created_at
        .replace([':', '.'], "")
        .replace('T', "-")
        .replace('Z', "");
    let fp_prefix = match signing_fingerprint {
        Some(fp) if !fp.is_empty() => {
            let short: String = fp.chars().take(12).collect();
            format!("{short}-")
        }
        _ => String::new(),
    };
    format!("tearleads-local-backup-{fp_prefix}{timestamp}{BACKUP_FILE_EXTENSION}")
}

/// Formats the canonical `.tbu` backup filename matching `createBackupFileName`.
#[must_use]
pub fn create_backup_file_name(manifest: &BackupManifest) -> String {
    create_backup_file_name_from_parts(
        &manifest.created_at,
        manifest.source.signing_fingerprint.as_deref(),
    )
}

fn gzip_compress(plaintext: &[u8]) -> Result<Vec<u8>, EngineBackupError> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder
        .write_all(plaintext)
        .map_err(|e| EngineBackupError::InvalidArchive(format!("gzip compress failed: {e}")))?;
    encoder
        .finish()
        .map_err(|e| EngineBackupError::InvalidArchive(format!("gzip finish failed: {e}")))
}

fn backup_value_to_json(value: &BackupSqlValue) -> Result<Value, EngineBackupError> {
    match value {
        BackupSqlValue::Null => Ok(Value::Null),
        BackupSqlValue::String(s) => Ok(Value::String(s.clone())),
        BackupSqlValue::Number(n) => {
            if !n.is_finite() {
                return Err(EngineBackupError::InvalidArchive(
                    "Backup row contains non-finite number.".to_owned(),
                ));
            }
            if n.fract() == 0.0 && *n >= -9_007_199_254_740_991.0 && *n <= 9_007_199_254_740_991.0 {
                #[allow(clippy::cast_possible_truncation)]
                let int_val = *n as i64;
                Ok(Value::Number(int_val.into()))
            } else {
                serde_json::Number::from_f64(*n)
                    .map(Value::Number)
                    .ok_or_else(|| {
                        EngineBackupError::InvalidArchive(
                            "Backup row contains invalid float.".to_owned(),
                        )
                    })
            }
        }
    }
}

fn row_to_json(row: &BackupRow) -> Result<Value, EngineBackupError> {
    let mut map = Map::with_capacity(row.fields.len());
    for (col, val) in &row.fields {
        map.insert(col.clone(), backup_value_to_json(val)?);
    }
    Ok(Value::Object(map))
}

struct ChunkEncoder<'a, C: BulkCryptoPort + ?Sized, W: BackupByteSink + ?Sized> {
    crypto: &'a C,
    file_header: [u8; BACKUP_HEADER_SIZE],
    key: Option<Zeroizing<[u8; 32]>>,
    base_iv: Option<[u8; BACKUP_IV_BYTES]>,
    chunk_index: u32,
    sink: &'a mut W,
    bytes_written: u64,
}

impl<C: BulkCryptoPort + ?Sized, W: BackupByteSink + ?Sized> ChunkEncoder<'_, C, W> {
    fn emit_raw(&mut self, bytes: &[u8]) -> Result<(), EngineBackupError> {
        self.sink.write_chunk(bytes)?;
        let len = u64::try_from(bytes.len()).map_err(|_| {
            EngineBackupError::InvalidArchive("Backup byte count overflow.".to_owned())
        })?;
        self.bytes_written = self.bytes_written.checked_add(len).ok_or_else(|| {
            EngineBackupError::InvalidArchive("Backup archive size overflow.".to_owned())
        })?;
        Ok(())
    }

    fn write_chunk(
        &mut self,
        chunk_type: u8,
        compress: bool,
        plaintext: &[u8],
    ) -> Result<(), EngineBackupError> {
        if plaintext.len() > MAX_BACKUP_DECOMPRESSED_CHUNK_BYTES {
            return Err(EngineBackupError::InvalidArchive(format!(
                "Backup chunk exceeds the {MAX_BACKUP_DECOMPRESSED_CHUNK_BYTES}-byte limit."
            )));
        }
        let body = if compress {
            gzip_compress(plaintext)?
        } else {
            plaintext.to_vec()
        };
        let is_encrypted = self.key.is_some() && self.base_iv.is_some();
        let payload_len = body.len()
            + if is_encrypted {
                BACKUP_GCM_TAG_BYTES
            } else {
                0
            };
        #[allow(clippy::cast_precision_loss)]
        let chunk_header = encode_backup_chunk_header(
            f64::from(self.chunk_index),
            u32::from(chunk_type),
            compress,
            payload_len as f64,
        )?;
        let payload = if let (Some(key), Some(base_iv)) = (&self.key, &self.base_iv) {
            let iv = derive_backup_chunk_iv(base_iv, f64::from(self.chunk_index))?;
            let aad = build_backup_chunk_aad(&self.file_header, &chunk_header)?;
            self.crypto.aes_256_gcm_seal(&**key, &iv, &aad, &body)?
        } else {
            body
        };
        self.emit_raw(&chunk_header)?;
        self.emit_raw(&payload)?;
        self.chunk_index = self.chunk_index.checked_add(1).ok_or_else(|| {
            EngineBackupError::InvalidArchive("Backup chunk count overflow.".to_owned())
        })?;
        Ok(())
    }

    fn write_json_chunk(&mut self, chunk_type: u8, value: &Value) -> Result<(), EngineBackupError> {
        let bytes = serde_json::to_vec(value)
            .map_err(|e| EngineBackupError::InvalidArchive(format!("JSON encode failed: {e}")))?;
        self.write_chunk(chunk_type, true, &bytes)
    }
}

/// Streams tables, indexes, and attachment blob byte sources into a `.tbu` v19
/// binary archive written incrementally to `sink`, returning the committed
/// manifest and total wire bytes written.
///
/// # Errors
/// Returns [`EngineBackupError`] on invalid password/KDF bounds, oversized
/// rows, blob source read failures, crypto/RNG failure, or sink write errors.
#[allow(clippy::too_many_arguments)]
pub fn encode_backup_to_sink<
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
    W: BackupByteSink + ?Sized,
>(
    crypto: &C,
    rng: &mut R,
    tables: &[BackupTable],
    indexes: &[BackupIndex],
    blobs: &[BackupBlobStreamEntry<'_>],
    missing_blob_storage_keys: &[String],
    source: BackupSourceMetadata,
    created_at: &str,
    password: Option<&str>,
    kdf_iterations: Option<u32>,
    sink: &mut W,
) -> Result<(BackupManifest, u64), EngineBackupError> {
    let mut total_blob_bytes = 0_u64;
    for blob in blobs {
        total_blob_bytes = total_blob_bytes
            .checked_add(blob.source.byte_length())
            .ok_or_else(|| {
                EngineBackupError::InvalidArchive(
                    "Backup total blob byte length overflow.".to_owned(),
                )
            })?;
    }
    let summary = BackupSummary {
        blob_bytes: total_blob_bytes,
        blob_count: u64::try_from(blobs.len()).unwrap_or(0),
        missing_blob_count: u64::try_from(missing_blob_storage_keys.len()).unwrap_or(0),
        row_count: tables
            .iter()
            .map(|t| u64::try_from(t.rows.len()).unwrap_or(0))
            .sum(),
        table_count: u64::try_from(tables.len()).unwrap_or(0),
    };
    let manifest = BackupManifest {
        created_at: created_at.to_owned(),
        format: BACKUP_MANIFEST_FORMAT.to_owned(),
        missing_blob_storage_keys: missing_blob_storage_keys.to_vec(),
        source,
        summary: summary.clone(),
        version: BACKUP_FORMAT_VERSION,
    };

    let (file_header, key, base_iv) = match password {
        None => (
            encode_backup_file_header(false, None, &[], &[])?,
            None,
            None,
        ),
        Some(pw) => {
            if pw.is_empty() {
                return Err(EngineBackupError::Authentication(
                    "Enter a backup password.".to_owned(),
                ));
            }
            let iterations = kdf_iterations.unwrap_or(BACKUP_DEFAULT_KDF_ITERATIONS);
            let mut salt = [0_u8; BACKUP_SALT_BYTES];
            let mut iv = [0_u8; BACKUP_IV_BYTES];
            rng.fill_bytes(&mut salt)?;
            rng.fill_bytes(&mut iv)?;
            let header = encode_backup_file_header(true, Some(f64::from(iterations)), &salt, &iv)?;
            let derived = derive_pbkdf2_sha256_key(pw.as_bytes(), &salt, iterations)?;
            (header, Some(derived), Some(iv))
        }
    };

    let mut enc = ChunkEncoder {
        crypto,
        file_header,
        key,
        base_iv,
        chunk_index: 0,
        sink,
        bytes_written: 0,
    };
    enc.emit_raw(&file_header)?;

    write_manifest_and_schema(&mut enc, &manifest, tables, indexes)?;
    write_table_row_chunks(&mut enc, tables)?;
    write_blob_part_chunks(&mut enc, blobs)?;

    let end_json = json!({
        "blobBytes": summary.blob_bytes,
        "blobCount": summary.blob_count,
        "chunkCount": u64::from(enc.chunk_index) + 1,
        "missingBlobCount": summary.missing_blob_count,
        "rowCount": summary.row_count,
        "tableCount": summary.table_count,
    });
    enc.write_json_chunk(BACKUP_CHUNK_END, &end_json)?;
    Ok((manifest, enc.bytes_written))
}

/// Encodes tables, indexes, and attachment blobs into an in-memory `.tbu` v19
/// binary archive (thin wrapper over [`encode_backup_to_sink`]).
///
/// # Errors
/// Returns [`EngineBackupError`] on invalid password/KDF bounds, oversized
/// rows, or crypto/RNG failure.
#[allow(clippy::too_many_arguments)]
pub fn encode_backup_archive<C: BulkCryptoPort + ?Sized, R: RngPort + ?Sized>(
    crypto: &C,
    rng: &mut R,
    tables: &[BackupTable],
    indexes: &[BackupIndex],
    blobs: &[BackupArchiveBlob],
    missing_blob_storage_keys: &[String],
    source: BackupSourceMetadata,
    created_at: &str,
    password: Option<&str>,
    kdf_iterations: Option<u32>,
) -> Result<(BackupManifest, Vec<u8>), EngineBackupError> {
    let sources: Vec<SliceBlobSource<'_>> =
        blobs.iter().map(|b| SliceBlobSource(&b.bytes)).collect();
    let entries: Vec<BackupBlobStreamEntry<'_>> = blobs
        .iter()
        .zip(sources.iter())
        .map(|(blob, src)| BackupBlobStreamEntry {
            storage_key: &blob.storage_key,
            source: src,
        })
        .collect();
    let mut sink = VecBackupSink::new();
    let (manifest, _) = encode_backup_to_sink(
        crypto,
        rng,
        tables,
        indexes,
        &entries,
        missing_blob_storage_keys,
        source,
        created_at,
        password,
        kdf_iterations,
        &mut sink,
    )?;
    Ok((manifest, sink.into_bytes()))
}

fn write_manifest_and_schema<C: BulkCryptoPort + ?Sized, W: BackupByteSink + ?Sized>(
    enc: &mut ChunkEncoder<'_, C, W>,
    manifest: &BackupManifest,
    tables: &[BackupTable],
    indexes: &[BackupIndex],
) -> Result<(), EngineBackupError> {
    let manifest_json = json!({
        "createdAt": manifest.created_at,
        "format": manifest.format,
        "missingBlobStorageKeys": manifest.missing_blob_storage_keys,
        "source": {
            "databaseId": manifest.source.database_id,
            "signingFingerprint": manifest.source.signing_fingerprint,
            "userAgent": manifest.source.user_agent,
        },
        "summary": {
            "blobBytes": manifest.summary.blob_bytes,
            "blobCount": manifest.summary.blob_count,
            "missingBlobCount": manifest.summary.missing_blob_count,
            "rowCount": manifest.summary.row_count,
            "tableCount": manifest.summary.table_count,
        },
        "version": manifest.version,
    });
    enc.write_json_chunk(BACKUP_CHUNK_MANIFEST, &manifest_json)?;

    let schema_tables: Vec<Value> = tables
        .iter()
        .map(|t| json!({ "columns": t.columns, "name": t.name, "sql": t.sql }))
        .collect();
    let schema_indexes: Vec<Value> = indexes
        .iter()
        .map(|i| json!({ "name": i.name, "sql": i.sql, "tableName": i.table_name }))
        .collect();
    enc.write_json_chunk(
        BACKUP_CHUNK_SCHEMA,
        &json!({ "indexes": schema_indexes, "tables": schema_tables }),
    )
}

fn write_table_row_chunks<C: BulkCryptoPort + ?Sized, W: BackupByteSink + ?Sized>(
    enc: &mut ChunkEncoder<'_, C, W>,
    tables: &[BackupTable],
) -> Result<(), EngineBackupError> {
    for table in tables {
        if table.rows.is_empty() {
            continue;
        }
        let mut batch: Vec<Value> = Vec::new();
        let mut estimated = 64 + table.name.len();
        for row in &table.rows {
            let row_val = row_to_json(row)?;
            let row_bytes = serde_json::to_vec(&row_val)
                .map_err(|e| EngineBackupError::InvalidArchive(e.to_string()))?
                .len()
                + 1;
            if 64 + table.name.len() + row_bytes > MAX_BACKUP_DECOMPRESSED_CHUNK_BYTES {
                return Err(EngineBackupError::InvalidArchive(format!(
                    "Backup row in table \"{}\" exceeds the {MAX_BACKUP_DECOMPRESSED_CHUNK_BYTES}-byte chunk limit.",
                    table.name
                )));
            }
            if !batch.is_empty() && estimated + row_bytes > BACKUP_TARGET_TABLE_ROWS_CHUNK_BYTES {
                enc.write_json_chunk(
                    BACKUP_CHUNK_TABLE_ROWS,
                    &json!({ "rows": batch, "tableName": table.name }),
                )?;
                batch = Vec::new();
                estimated = 64 + table.name.len();
            }
            batch.push(row_val);
            estimated += row_bytes;
        }
        if !batch.is_empty() {
            enc.write_json_chunk(
                BACKUP_CHUNK_TABLE_ROWS,
                &json!({ "rows": batch, "tableName": table.name }),
            )?;
        }
    }
    Ok(())
}

fn write_blob_part_chunks<C: BulkCryptoPort + ?Sized, W: BackupByteSink + ?Sized>(
    enc: &mut ChunkEncoder<'_, C, W>,
    blobs: &[BackupBlobStreamEntry<'_>],
) -> Result<(), EngineBackupError> {
    let chunk_size_u64 = u64::try_from(BACKUP_BLOB_CHUNK_SIZE_BYTES).unwrap_or(1);
    for blob in blobs {
        let byte_length = blob.source.byte_length();
        let total_parts_u64 = byte_length.div_ceil(chunk_size_u64).max(1);
        let total_parts = u32::try_from(total_parts_u64).map_err(|_| {
            EngineBackupError::InvalidArchive("Backup blob part count overflow.".to_owned())
        })?;
        for part_index in 0..total_parts {
            let part_offset = u64::from(part_index).saturating_mul(chunk_size_u64);
            let remaining = byte_length.saturating_sub(part_offset);
            let part_len = usize::try_from(remaining.min(chunk_size_u64)).unwrap_or(0);
            let part_bytes = if part_len == 0 {
                let _ = blob.source.read_range(0, 0)?;
                Vec::new()
            } else {
                blob.source.read_range(part_offset, part_len)?
            };
            if part_bytes.len() != part_len {
                return Err(EngineBackupError::Blob(BlobError::Io(
                    "Backup blob source returned fewer bytes than expected.".to_owned(),
                )));
            }
            let part_header = serde_json::to_vec(&json!({
                "byteLength": byte_length,
                "partByteLength": part_bytes.len(),
                "partIndex": part_index,
                "storageKey": blob.storage_key,
                "totalParts": total_parts,
            }))
            .map_err(|e| EngineBackupError::InvalidArchive(e.to_string()))?;
            let header_len = u32::try_from(part_header.len()).map_err(|_| {
                EngineBackupError::InvalidArchive("Blob part header too large.".to_owned())
            })?;
            let mut plaintext = Vec::with_capacity(4 + part_header.len() + part_bytes.len());
            plaintext.extend_from_slice(&header_len.to_be_bytes());
            plaintext.extend_from_slice(&part_header);
            plaintext.extend_from_slice(&part_bytes);
            enc.write_chunk(BACKUP_CHUNK_BLOB_PART, false, &plaintext)?;
        }
    }
    Ok(())
}
