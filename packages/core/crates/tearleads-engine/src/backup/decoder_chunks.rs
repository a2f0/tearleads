//! JSON chunk parsers and attachment blob-part assembly helpers for `.tbu` v19
//! backup decoding.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Map, Value};
use tearleads_client::backup::header::BACKUP_FORMAT_VERSION;
use tearleads_client::backup::table::{BackupIndex, BackupRow, BackupSqlValue, BackupTable};

use super::{
    BACKUP_BLOB_CHUNK_SIZE_BYTES, BACKUP_MANIFEST_FORMAT, BackupArchiveBlob, BackupManifest,
    BackupSourceMetadata, BackupSummary, EngineBackupError,
};

pub(super) struct ActiveBlob {
    storage_key: String,
    byte_length: usize,
    total_parts: usize,
    next_part_index: usize,
    bytes: Vec<u8>,
}

pub(super) struct DecodeState {
    pub(super) tables: Vec<BackupTable>,
    pub(super) table_index_by_name: BTreeMap<String, usize>,
    pub(super) in_blobs: bool,
    pub(super) decoded_rows: u64,
    pub(super) decoded_blob_bytes: u64,
    pub(super) seen_blob_keys: BTreeSet<String>,
    pub(super) active_blob: Option<ActiveBlob>,
    pub(super) blobs: Vec<BackupArchiveBlob>,
}

fn parse_json_obj(bytes: &[u8], label: &str) -> Result<Map<String, Value>, EngineBackupError> {
    let val: Value = serde_json::from_slice(bytes)
        .map_err(|_| EngineBackupError::InvalidArchive(format!("{label} is invalid JSON.")))?;
    match val {
        Value::Object(map) => Ok(map),
        _ => Err(EngineBackupError::InvalidArchive(format!(
            "{label} must be a JSON object."
        ))),
    }
}

fn req_str<'a>(
    map: &'a Map<String, Value>,
    key: &str,
    label: &str,
) -> Result<&'a str, EngineBackupError> {
    map.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| EngineBackupError::InvalidArchive(format!("{label} missing string {key}.")))
}

fn opt_nullable_str(
    map: &Map<String, Value>,
    key: &str,
    label: &str,
) -> Result<Option<String>, EngineBackupError> {
    match map.get(key) {
        Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        _ => Err(EngineBackupError::InvalidArchive(format!(
            "{label} invalid nullable string {key}."
        ))),
    }
}

fn req_u64(map: &Map<String, Value>, key: &str, label: &str) -> Result<u64, EngineBackupError> {
    map.get(key)
        .and_then(Value::as_u64)
        .ok_or_else(|| EngineBackupError::InvalidArchive(format!("{label} invalid integer {key}.")))
}

fn req_str_array(
    map: &Map<String, Value>,
    key: &str,
    label: &str,
) -> Result<Vec<String>, EngineBackupError> {
    let arr = map.get(key).and_then(Value::as_array).ok_or_else(|| {
        EngineBackupError::InvalidArchive(format!("{label} missing array {key}."))
    })?;
    arr.iter()
        .map(|v| {
            v.as_str().map(str::to_owned).ok_or_else(|| {
                EngineBackupError::InvalidArchive(format!("{label} non-string in {key}."))
            })
        })
        .collect()
}

fn json_to_backup_value(
    value: Option<&Value>,
    label: &str,
) -> Result<BackupSqlValue, EngineBackupError> {
    match value {
        None | Some(Value::Null) => Ok(BackupSqlValue::Null),
        Some(Value::String(s)) => Ok(BackupSqlValue::String(s.clone())),
        Some(Value::Number(n)) => n
            .as_f64()
            .filter(|f| f.is_finite())
            .map(BackupSqlValue::Number)
            .ok_or_else(|| EngineBackupError::InvalidArchive(format!("{label} must be finite."))),
        Some(_) => Err(EngineBackupError::InvalidArchive(format!(
            "{label} must be a SQL scalar value."
        ))),
    }
}

fn parse_summary(
    map: &Map<String, Value>,
    label: &str,
) -> Result<BackupSummary, EngineBackupError> {
    Ok(BackupSummary {
        blob_bytes: req_u64(map, "blobBytes", label)?,
        blob_count: req_u64(map, "blobCount", label)?,
        missing_blob_count: req_u64(map, "missingBlobCount", label)?,
        row_count: req_u64(map, "rowCount", label)?,
        table_count: req_u64(map, "tableCount", label)?,
    })
}

pub(super) fn parse_manifest(bytes: &[u8]) -> Result<BackupManifest, EngineBackupError> {
    let map = parse_json_obj(bytes, "Backup manifest")?;
    if req_str(&map, "format", "Backup manifest")? != BACKUP_MANIFEST_FORMAT {
        return Err(EngineBackupError::InvalidArchive(
            "Backup manifest format is not supported.".to_owned(),
        ));
    }
    if req_u64(&map, "version", "Backup manifest")? != u64::from(BACKUP_FORMAT_VERSION) {
        return Err(EngineBackupError::InvalidArchive(
            "Backup manifest version is not supported.".to_owned(),
        ));
    }
    let src_map = map
        .get("source")
        .and_then(Value::as_object)
        .ok_or_else(|| {
            EngineBackupError::InvalidArchive("Backup source must be an object.".to_owned())
        })?;
    let sum_map = map
        .get("summary")
        .and_then(Value::as_object)
        .ok_or_else(|| {
            EngineBackupError::InvalidArchive("Backup summary must be an object.".to_owned())
        })?;
    Ok(BackupManifest {
        created_at: req_str(&map, "createdAt", "Backup manifest")?.to_owned(),
        format: BACKUP_MANIFEST_FORMAT.to_owned(),
        missing_blob_storage_keys: req_str_array(
            &map,
            "missingBlobStorageKeys",
            "Backup manifest",
        )?,
        source: BackupSourceMetadata {
            database_id: opt_nullable_str(src_map, "databaseId", "Backup source")?,
            signing_fingerprint: opt_nullable_str(src_map, "signingFingerprint", "Backup source")?,
            user_agent: opt_nullable_str(src_map, "userAgent", "Backup source")?,
        },
        summary: parse_summary(sum_map, "Backup summary")?,
        version: BACKUP_FORMAT_VERSION,
    })
}

pub(super) fn parse_schema_chunk(
    bytes: &[u8],
) -> Result<(Vec<BackupTable>, Vec<BackupIndex>), EngineBackupError> {
    let map = parse_json_obj(bytes, "Backup schema chunk")?;
    let raw_tables = map.get("tables").and_then(Value::as_array).ok_or_else(|| {
        EngineBackupError::InvalidArchive("Backup schema missing tables.".to_owned())
    })?;
    let raw_indexes = map
        .get("indexes")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            EngineBackupError::InvalidArchive("Backup schema missing indexes.".to_owned())
        })?;
    let mut tables = Vec::with_capacity(raw_tables.len());
    for entry in raw_tables {
        let obj = entry.as_object().ok_or_else(|| {
            EngineBackupError::InvalidArchive("Backup table schema must be an object.".to_owned())
        })?;
        tables.push(BackupTable {
            name: req_str(obj, "name", "Backup table")?.to_owned(),
            sql: req_str(obj, "sql", "Backup table")?.to_owned(),
            columns: req_str_array(obj, "columns", "Backup table")?,
            rows: Vec::new(),
        });
    }
    let mut indexes = Vec::with_capacity(raw_indexes.len());
    for entry in raw_indexes {
        let obj = entry.as_object().ok_or_else(|| {
            EngineBackupError::InvalidArchive("Backup index schema must be an object.".to_owned())
        })?;
        indexes.push(BackupIndex {
            name: req_str(obj, "name", "Backup index")?.to_owned(),
            sql: req_str(obj, "sql", "Backup index")?.to_owned(),
            table_name: req_str(obj, "tableName", "Backup index")?.to_owned(),
        });
    }
    Ok((tables, indexes))
}

pub(super) fn apply_table_rows_chunk(
    bytes: &[u8],
    state: &mut DecodeState,
) -> Result<(), EngineBackupError> {
    if state.in_blobs {
        return Err(EngineBackupError::InvalidArchive(
            "Backup table rows chunk appeared after attachment chunks.".to_owned(),
        ));
    }
    let map = parse_json_obj(bytes, "Backup table rows chunk")?;
    let table_name = req_str(&map, "tableName", "Backup table rows chunk")?;
    let Some(&idx) = state.table_index_by_name.get(table_name) else {
        return Err(EngineBackupError::InvalidArchive(format!(
            "Backup rows chunk references unknown table \"{table_name}\"."
        )));
    };
    let Some(table) = state.tables.get_mut(idx) else {
        return Err(EngineBackupError::InvalidArchive(format!(
            "Backup rows chunk references unknown table \"{table_name}\"."
        )));
    };
    let raw_rows = map.get("rows").and_then(Value::as_array).ok_or_else(|| {
        EngineBackupError::InvalidArchive("Backup rows chunk missing rows.".to_owned())
    })?;
    let allowed_cols: BTreeSet<&str> = table.columns.iter().map(String::as_str).collect();
    for raw_row in raw_rows {
        let row_obj = raw_row.as_object().ok_or_else(|| {
            EngineBackupError::InvalidArchive("Backup table row must be a JSON object.".to_owned())
        })?;
        for key in row_obj.keys() {
            if !allowed_cols.contains(key.as_str()) {
                return Err(EngineBackupError::InvalidArchive(format!(
                    "Backup table \"{table_name}\" row contains undeclared column \"{key}\"."
                )));
            }
        }
        let mut fields = Vec::with_capacity(row_obj.len());
        for col in &table.columns {
            if let Some(raw_val) = row_obj.get(col) {
                let val = json_to_backup_value(Some(raw_val), col)?;
                fields.push((col.clone(), val));
            }
        }
        table.rows.push(BackupRow { fields });
    }
    state.decoded_rows = state
        .decoded_rows
        .saturating_add(u64::try_from(raw_rows.len()).unwrap_or(0));
    Ok(())
}

pub(super) fn finalize_active_blob(state: &mut DecodeState) -> Result<(), EngineBackupError> {
    let Some(active) = state.active_blob.take() else {
        return Ok(());
    };
    if active.next_part_index != active.total_parts || active.bytes.len() != active.byte_length {
        return Err(EngineBackupError::InvalidArchive(format!(
            "Backup blob \"{}\" is incomplete or truncated.",
            active.storage_key
        )));
    }
    state.decoded_blob_bytes = state
        .decoded_blob_bytes
        .saturating_add(u64::try_from(active.byte_length).unwrap_or(0));
    state.blobs.push(BackupArchiveBlob {
        storage_key: active.storage_key,
        bytes: active.bytes,
    });
    Ok(())
}

pub(super) fn apply_blob_part_chunk(
    plaintext: &[u8],
    state: &mut DecodeState,
) -> Result<(), EngineBackupError> {
    state.in_blobs = true;
    let len_slice = plaintext.get(..4).ok_or_else(|| {
        EngineBackupError::InvalidArchive("Backup blob part header is truncated.".to_owned())
    })?;
    let Ok(len_arr) = <[u8; 4]>::try_from(len_slice) else {
        return Err(EngineBackupError::InvalidArchive(
            "Backup blob part header is truncated.".to_owned(),
        ));
    };
    let hdr_len = usize::try_from(u32::from_be_bytes(len_arr)).unwrap_or(usize::MAX);
    let data_start = 4_usize.checked_add(hdr_len).ok_or_else(|| {
        EngineBackupError::InvalidArchive("Blob part header length overflow.".to_owned())
    })?;
    let hdr_bytes = plaintext.get(4..data_start).ok_or_else(|| {
        EngineBackupError::InvalidArchive("Backup blob part header is truncated.".to_owned())
    })?;
    let data = plaintext.get(data_start..).ok_or_else(|| {
        EngineBackupError::InvalidArchive("Backup blob part data is truncated.".to_owned())
    })?;
    let hdr = parse_json_obj(hdr_bytes, "Backup blob part header")?;
    let storage_key = req_str(&hdr, "storageKey", "Backup blob part header")?;
    if storage_key.is_empty() {
        return Err(EngineBackupError::InvalidArchive(
            "Backup blob storage key must be non-empty.".to_owned(),
        ));
    }
    let byte_length = usize::try_from(req_u64(&hdr, "byteLength", "Backup blob part header")?)
        .map_err(|_| EngineBackupError::InvalidArchive("Blob byteLength overflow.".to_owned()))?;
    let part_byte_length =
        usize::try_from(req_u64(&hdr, "partByteLength", "Backup blob part header")?).map_err(
            |_| EngineBackupError::InvalidArchive("Blob partByteLength overflow.".to_owned()),
        )?;
    let part_index = usize::try_from(req_u64(&hdr, "partIndex", "Backup blob part header")?)
        .map_err(|_| EngineBackupError::InvalidArchive("Blob partIndex overflow.".to_owned()))?;
    let total_parts = usize::try_from(req_u64(&hdr, "totalParts", "Backup blob part header")?)
        .map_err(|_| EngineBackupError::InvalidArchive("Blob totalParts overflow.".to_owned()))?;
    if total_parts == 0 || part_index >= total_parts {
        return Err(EngineBackupError::InvalidArchive(
            "Backup blob part index is out of range.".to_owned(),
        ));
    }
    if part_byte_length != data.len() {
        return Err(EngineBackupError::InvalidArchive(
            "Backup blob part byte length does not match payload.".to_owned(),
        ));
    }

    if part_index == 0 {
        finalize_active_blob(state)?;
        if !state.seen_blob_keys.insert(storage_key.to_owned()) {
            return Err(EngineBackupError::InvalidArchive(format!(
                "Backup contains duplicate blob entries for \"{storage_key}\"."
            )));
        }
        state.active_blob = Some(ActiveBlob {
            storage_key: storage_key.to_owned(),
            byte_length,
            total_parts,
            next_part_index: 0,
            bytes: Vec::with_capacity(byte_length.min(BACKUP_BLOB_CHUNK_SIZE_BYTES)),
        });
    }

    let Some(active) = state.active_blob.as_mut() else {
        return Err(EngineBackupError::InvalidArchive(format!(
            "Backup blob parts for \"{storage_key}\" are out of order or mismatched."
        )));
    };
    if active.storage_key != storage_key
        || active.byte_length != byte_length
        || active.total_parts != total_parts
        || active.next_part_index != part_index
    {
        return Err(EngineBackupError::InvalidArchive(format!(
            "Backup blob parts for \"{storage_key}\" are out of order or mismatched."
        )));
    }
    active.bytes.extend_from_slice(data);
    active.next_part_index += 1;
    if active.next_part_index == active.total_parts {
        finalize_active_blob(state)?;
    }
    Ok(())
}

pub(super) fn verify_end_chunk(
    plaintext: &[u8],
    manifest: &BackupManifest,
    chunk_count: u32,
    state: &DecodeState,
) -> Result<(), EngineBackupError> {
    let end_map = parse_json_obj(plaintext, "Backup end chunk")?;
    let end_summary = parse_summary(&end_map, "Backup end chunk")?;
    let end_chunks = req_u64(&end_map, "chunkCount", "Backup end chunk")?;
    let tc = u64::try_from(state.tables.len()).unwrap_or(u64::MAX);
    let bc = u64::try_from(state.blobs.len()).unwrap_or(u64::MAX);
    let mc = u64::try_from(manifest.missing_blob_storage_keys.len()).unwrap_or(u64::MAX);
    let counts_match = end_chunks == u64::from(chunk_count)
        && end_summary.table_count == tc
        && end_summary.row_count == state.decoded_rows
        && end_summary.blob_count == bc
        && end_summary.blob_bytes == state.decoded_blob_bytes
        && end_summary.missing_blob_count == mc
        && end_summary == manifest.summary;
    if !counts_match {
        return Err(EngineBackupError::InvalidArchive(
            "Backup summary does not match archived contents.".to_owned(),
        ));
    }
    Ok(())
}
