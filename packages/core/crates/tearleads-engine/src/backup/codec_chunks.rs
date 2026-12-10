//! Chunk framing, gzip compression, and JSON serialization helpers for
//! [`super::codec`].

use std::io::Write;

use flate2::Compression;
use flate2::write::GzEncoder;
use serde_json::{Map, Value, json};
use tearleads_client::backup::header::{
    BACKUP_HEADER_SIZE, BACKUP_IV_BYTES, build_backup_chunk_aad, derive_backup_chunk_iv,
    encode_backup_chunk_header,
};
use tearleads_client::backup::table::{BackupIndex, BackupRow, BackupSqlValue, BackupTable};
use tearleads_client::ports::BulkCryptoPort;
use zeroize::Zeroizing;

use crate::blobs::{BlobByteSource, BlobError};

use super::{
    BACKUP_BLOB_CHUNK_SIZE_BYTES, BACKUP_CHUNK_BLOB_PART, BACKUP_CHUNK_MANIFEST,
    BACKUP_CHUNK_SCHEMA, BACKUP_CHUNK_TABLE_ROWS, BACKUP_TARGET_TABLE_ROWS_CHUNK_BYTES,
    BackupByteSink, BackupManifest, EngineBackupError, MAX_BACKUP_DECOMPRESSED_CHUNK_BYTES,
};

const BACKUP_GCM_TAG_BYTES: usize = 16;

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

pub(super) struct ChunkEncoder<'a, C: BulkCryptoPort + ?Sized, W: BackupByteSink + ?Sized> {
    pub(super) crypto: &'a C,
    pub(super) file_header: [u8; BACKUP_HEADER_SIZE],
    pub(super) key: Option<Zeroizing<[u8; 32]>>,
    pub(super) base_iv: Option<[u8; BACKUP_IV_BYTES]>,
    pub(super) chunk_index: u32,
    pub(super) sink: &'a mut W,
    pub(super) bytes_written: u64,
}

impl<C: BulkCryptoPort + ?Sized, W: BackupByteSink + ?Sized> ChunkEncoder<'_, C, W> {
    pub(super) fn emit_raw(&mut self, bytes: &[u8]) -> Result<(), EngineBackupError> {
        self.sink.write_chunk(bytes)?;
        let len = u64::try_from(bytes.len()).map_err(|_| {
            EngineBackupError::InvalidArchive("Backup byte count overflow.".to_owned())
        })?;
        self.bytes_written = self.bytes_written.checked_add(len).ok_or_else(|| {
            EngineBackupError::InvalidArchive("Backup archive size overflow.".to_owned())
        })?;
        Ok(())
    }

    pub(super) fn write_chunk(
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

    pub(super) fn write_json_chunk(
        &mut self,
        chunk_type: u8,
        value: &Value,
    ) -> Result<(), EngineBackupError> {
        let bytes = serde_json::to_vec(value)
            .map_err(|e| EngineBackupError::InvalidArchive(format!("JSON encode failed: {e}")))?;
        self.write_chunk(chunk_type, true, &bytes)
    }
}

pub(super) fn write_manifest_and_schema<C: BulkCryptoPort + ?Sized, W: BackupByteSink + ?Sized>(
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

pub(super) fn write_table_row_chunks<C: BulkCryptoPort + ?Sized, W: BackupByteSink + ?Sized>(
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

pub(super) fn write_single_blob_part_chunks<
    C: BulkCryptoPort + ?Sized,
    W: BackupByteSink + ?Sized,
>(
    enc: &mut ChunkEncoder<'_, C, W>,
    storage_key: &str,
    expected_byte_length: u64,
    source: &dyn BlobByteSource,
) -> Result<(), EngineBackupError> {
    let byte_length = source.byte_length();
    if byte_length != expected_byte_length {
        return Err(EngineBackupError::Blob(BlobError::Io(format!(
            "Backup blob \"{storage_key}\" changed length while exporting."
        ))));
    }
    let chunk_size_u64 = u64::try_from(BACKUP_BLOB_CHUNK_SIZE_BYTES).unwrap_or(1);
    let total_parts_u64 = byte_length.div_ceil(chunk_size_u64).max(1);
    let total_parts = u32::try_from(total_parts_u64).map_err(|_| {
        EngineBackupError::InvalidArchive("Backup blob part count overflow.".to_owned())
    })?;
    for part_index in 0..total_parts {
        let part_offset = u64::from(part_index).saturating_mul(chunk_size_u64);
        let remaining = byte_length.saturating_sub(part_offset);
        let part_len = usize::try_from(remaining.min(chunk_size_u64)).unwrap_or(0);
        let part_bytes = if part_len == 0 {
            let _ = source.read_range(0, 0)?;
            Vec::new()
        } else {
            source.read_range(part_offset, part_len)?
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
            "storageKey": storage_key,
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
    Ok(())
}
