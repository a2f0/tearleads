//! JSON chunk parsers and attachment blob-part assembly helpers for `.tbu` v19
//! backup decoding.

use std::collections::BTreeMap;
use tearleads_core::canonical::StringSet;

use serde_json::{Map, Value};
use tearleads_client::backup::header::{BACKUP_FORMAT_VERSION, ParsedBackupChunkHeader};
use tearleads_client::backup::table::{BackupIndex, BackupRow, BackupSqlValue, BackupTable};

use super::decoder_stream::{IndexedBackupBlob, IndexedBlobPart};
use super::{
    BACKUP_MANIFEST_FORMAT, BackupManifest, BackupSourceMetadata, BackupSummary, EngineBackupError,
};

pub(super) struct ActiveIndexedBlob {
    storage_key: String,
    byte_length: u64,
    total_parts: u32,
    next_part_offset: u64,
    parts: Vec<IndexedBlobPart>,
}

pub(super) struct DecodeState {
    pub(super) tables: Vec<BackupTable>,
    pub(super) table_index_by_name: BTreeMap<String, usize>,
    pub(super) in_blobs: bool,
    pub(super) decoded_rows: u64,
    pub(super) decoded_blob_bytes: u64,
    pub(super) seen_blob_keys: StringSet,
    pub(super) active_blob: Option<ActiveIndexedBlob>,
    pub(super) blobs: Vec<IndexedBackupBlob>,
}

#[inline(never)]
fn parse_json_obj(bytes: &[u8], label: &str) -> Result<Map<String, Value>, EngineBackupError> {
    let val: Value = crate::json_build::parse_json_slice(bytes)
        .map_err(|_| EngineBackupError::InvalidArchive(format!("{label} is invalid JSON.")))?;
    match val {
        Value::Object(map) => Ok(map),
        _ => Err(EngineBackupError::InvalidArchive(format!(
            "{label} must be a JSON object."
        ))),
    }
}

#[inline(never)]
fn req_str<'a>(
    map: &'a Map<String, Value>,
    key: &str,
    label: &str,
) -> Result<&'a str, EngineBackupError> {
    map.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| EngineBackupError::InvalidArchive(format!("{label} missing string {key}.")))
}

#[inline(never)]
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

#[inline(never)]
fn req_u64(map: &Map<String, Value>, key: &str, label: &str) -> Result<u64, EngineBackupError> {
    map.get(key)
        .and_then(Value::as_u64)
        .ok_or_else(|| EngineBackupError::InvalidArchive(format!("{label} invalid integer {key}.")))
}

#[inline(never)]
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

#[inline(never)]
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
    let allowed_cols: StringSet =
        tearleads_core::canonical::StringSet::from_iter(table.columns.iter().cloned());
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
    let expected_parts = usize::try_from(active.total_parts).unwrap_or(usize::MAX);
    if active.parts.len() != expected_parts || active.next_part_offset != active.byte_length {
        return Err(EngineBackupError::InvalidArchive(format!(
            "Backup blob \"{}\" is incomplete or truncated.",
            active.storage_key
        )));
    }
    state.decoded_blob_bytes = state
        .decoded_blob_bytes
        .checked_add(active.byte_length)
        .ok_or_else(|| {
            EngineBackupError::InvalidArchive("Backup total blob byte length overflow.".to_owned())
        })?;
    state.blobs.push(IndexedBackupBlob {
        storage_key: active.storage_key,
        byte_length: active.byte_length,
        parts: active.parts,
    });
    Ok(())
}

struct ParsedBlobPartMeta {
    storage_key: String,
    byte_length: u64,
    part_byte_length: usize,
    part_index: u32,
    total_parts: u32,
    data_start: usize,
}

#[inline(never)]
fn parse_blob_part_meta(plaintext: &[u8]) -> Result<ParsedBlobPartMeta, EngineBackupError> {
    let len_slice = plaintext.get(..4).ok_or_else(|| {
        EngineBackupError::InvalidArchive("Backup blob part header is truncated.".to_owned())
    })?;
    let Ok(len_arr) = <[u8; 4]>::try_from(len_slice) else {
        return Err(EngineBackupError::InvalidArchive(
            "Backup blob part header is truncated.".to_owned(),
        ));
    };
    let hdr_len = usize::try_from(u32::from_be_bytes(len_arr)).unwrap_or(usize::MAX);
    if hdr_len == 0 {
        return Err(EngineBackupError::InvalidArchive(
            "Backup blob part header length is invalid.".to_owned(),
        ));
    }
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
    let byte_length = req_u64(&hdr, "byteLength", "Backup blob part header")?;
    let part_byte_length =
        usize::try_from(req_u64(&hdr, "partByteLength", "Backup blob part header")?).map_err(
            |_| EngineBackupError::InvalidArchive("Blob partByteLength overflow.".to_owned()),
        )?;
    let part_index = u32::try_from(req_u64(&hdr, "partIndex", "Backup blob part header")?)
        .map_err(|_| EngineBackupError::InvalidArchive("Blob partIndex overflow.".to_owned()))?;
    let total_parts = u32::try_from(req_u64(&hdr, "totalParts", "Backup blob part header")?)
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
    if (total_parts > 1 || byte_length > 0) && part_byte_length == 0 {
        return Err(EngineBackupError::InvalidArchive(
            "Backup blob part must be non-empty for non-empty or multi-part blobs.".to_owned(),
        ));
    }
    if byte_length == 0 && total_parts != 1 {
        return Err(EngineBackupError::InvalidArchive(
            "Empty backup blob must have exactly one part.".to_owned(),
        ));
    }
    Ok(ParsedBlobPartMeta {
        storage_key: storage_key.to_owned(),
        byte_length,
        part_byte_length,
        part_index,
        total_parts,
        data_start,
    })
}

pub(super) fn apply_blob_part_chunk(
    chunk_header: ParsedBackupChunkHeader,
    payload_file_offset: u64,
    plaintext: &[u8],
    state: &mut DecodeState,
) -> Result<(), EngineBackupError> {
    state.in_blobs = true;
    let meta = parse_blob_part_meta(plaintext)?;

    if meta.part_index == 0 {
        finalize_active_blob(state)?;
        if !state.seen_blob_keys.insert(meta.storage_key.clone()) {
            return Err(EngineBackupError::InvalidArchive(format!(
                "Backup contains duplicate blob entries for \"{}\".",
                meta.storage_key
            )));
        }
        state.active_blob = Some(ActiveIndexedBlob {
            storage_key: meta.storage_key.clone(),
            byte_length: meta.byte_length,
            total_parts: meta.total_parts,
            next_part_offset: 0,
            parts: Vec::new(),
        });
    }

    let Some(active) = state.active_blob.as_mut() else {
        return Err(EngineBackupError::InvalidArchive(format!(
            "Backup blob parts for \"{}\" are out of order or mismatched.",
            meta.storage_key
        )));
    };
    let expected_part_index = u32::try_from(active.parts.len()).unwrap_or(u32::MAX);
    if active.storage_key != meta.storage_key
        || active.byte_length != meta.byte_length
        || active.total_parts != meta.total_parts
        || expected_part_index != meta.part_index
    {
        return Err(EngineBackupError::InvalidArchive(format!(
            "Backup blob parts for \"{}\" are out of order or mismatched.",
            meta.storage_key
        )));
    }
    let next_offset = active
        .next_part_offset
        .checked_add(u64::try_from(meta.part_byte_length).unwrap_or(u64::MAX))
        .ok_or_else(|| {
            EngineBackupError::InvalidArchive("Backup blob byte offset overflow.".to_owned())
        })?;
    if next_offset > active.byte_length {
        return Err(EngineBackupError::InvalidArchive(format!(
            "Backup blob \"{}\" exceeds declared byteLength.",
            meta.storage_key
        )));
    }
    active.parts.push(IndexedBlobPart {
        chunk_header,
        data_offset_in_plaintext: meta.data_start,
        part_byte_length: meta.part_byte_length,
        part_offset_in_blob: active.next_part_offset,
        payload_file_offset,
    });
    active.next_part_offset = next_offset;
    if active.parts.len() == usize::try_from(active.total_parts).unwrap_or(usize::MAX) {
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
