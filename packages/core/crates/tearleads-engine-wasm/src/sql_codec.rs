//! Typed JSON wire codec between Rust `StoragePort`/`BlobStorePort`
//! and the synchronous browser Dedicated Worker JS host (`sqlite3.wasm` + blobs).
//!
//! 64-bit SQLite integers are serialized as decimal strings (`{"t":"i","v":"123"}`)
//! so `i64` values never lose precision across ECMAScript `Number`, and SQLite
//! blobs cross as canonical padded base64 (`{"t":"b","v":"..."}`). Whole-number
//! SQLite `REAL` values returned by `oo1.DB.exec()` as ECMAScript numbers
//! normalize to `"i"` (matching Tearleads' 76-table schema and `.tbu` JSON
//! numeric semantics).

use serde_json::{Map, Value, json};
use tearleads_client::ports::{PortError, SqlQuery, SqlQueryResult, SqlRow, SqlValue};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_engine::blobs::BlobError;

/// Encodes one [`SqlValue`] into its lossless typed JSON representation.
pub(crate) fn encode_sql_value(val: &SqlValue) -> Result<Value, PortError> {
    match val {
        SqlValue::Null => Ok(Value::Null),
        SqlValue::Integer(n) => Ok(json!({ "t": "i", "v": n.to_string() })),
        SqlValue::Real(f) => {
            if !f.is_finite() {
                return Err(PortError::InvalidInput(
                    "SQL real binding must be finite".to_owned(),
                ));
            }
            Ok(json!({ "t": "r", "v": f }))
        }
        SqlValue::Text(s) => Ok(json!({ "t": "s", "v": s })),
        SqlValue::Blob(bytes) => Ok(json!({ "t": "b", "v": encode_canonical_base64(bytes) })),
    }
}

/// Decodes one lossless typed JSON value returned by the host SQLite shim into [`SqlValue`].
pub(crate) fn decode_sql_value(val: &Value) -> Result<SqlValue, PortError> {
    if val.is_null() {
        return Ok(SqlValue::Null);
    }
    let Some(obj) = val.as_object() else {
        return Err(PortError::Io(
            "host SQL response value must be null or a typed object".to_owned(),
        ));
    };
    let tag = obj.get("t").and_then(Value::as_str).unwrap_or("");
    let inner = obj.get("v");
    match tag {
        "i" => {
            let parsed = inner
                .and_then(Value::as_str)
                .and_then(|s| s.parse::<i64>().ok())
                .or_else(|| inner.and_then(Value::as_i64))
                .ok_or_else(|| PortError::Io("invalid host SQL integer value".to_owned()))?;
            Ok(SqlValue::Integer(parsed))
        }
        "r" => {
            let f = inner
                .and_then(Value::as_f64)
                .filter(|v| v.is_finite())
                .ok_or_else(|| PortError::Io("invalid host SQL real value".to_owned()))?;
            Ok(SqlValue::Real(f))
        }
        "s" => {
            let s = inner
                .and_then(Value::as_str)
                .ok_or_else(|| PortError::Io("invalid host SQL text value".to_owned()))?;
            Ok(SqlValue::Text(s.to_owned()))
        }
        "b" => {
            let b64 = inner
                .and_then(Value::as_str)
                .ok_or_else(|| PortError::Io("invalid host SQL blob base64".to_owned()))?;
            let bytes = decode_canonical_base64(b64).ok_or_else(|| {
                PortError::Io("host SQL blob was not canonical base64".to_owned())
            })?;
            Ok(SqlValue::Blob(bytes))
        }
        other => Err(PortError::Io(format!(
            "unknown host SQL value tag '{other}'"
        ))),
    }
}

/// Encodes a [`SqlQuery`] as UTF-8 JSON bytes for `host_sql_exec`.
pub(crate) fn encode_sql_request(query: &SqlQuery) -> Result<Vec<u8>, PortError> {
    let mut bindings = Vec::with_capacity(query.bindings.len());
    for b in &query.bindings {
        bindings.push(encode_sql_value(b)?);
    }
    let payload = json!({
        "sql": query.sql,
        "bindings": bindings,
    });
    serde_json::to_vec(&payload)
        .map_err(|err| PortError::InvalidInput(format!("failed to encode SQL request: {err}")))
}

/// Decodes a UTF-8 JSON response from `host_sql_exec` into [`SqlQueryResult`] or [`PortError`].
pub(crate) fn decode_sql_response(bytes: &[u8]) -> Result<SqlQueryResult, PortError> {
    let parsed: Value = serde_json::from_slice(bytes)
        .map_err(|err| PortError::Io(format!("malformed host SQL JSON response: {err}")))?;
    let Some(obj) = parsed.as_object() else {
        return Err(PortError::Io(
            "host SQL response must be a JSON object".to_owned(),
        ));
    };
    if obj.get("ok").and_then(Value::as_bool) != Some(true) {
        let kind = obj.get("kind").and_then(Value::as_str).unwrap_or("io");
        let msg = obj
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("host SQL execution failed")
            .to_owned();
        return Err(match kind {
            "busy" => PortError::Busy(msg),
            "unavailable" => PortError::Unavailable(msg),
            "invalid_input" => PortError::InvalidInput(msg),
            "crypto_failed" => PortError::CryptoFailed(msg),
            _ => PortError::Io(msg),
        });
    }
    let columns: Vec<String> = obj
        .get("columns")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .map(|v| {
                    v.as_str().map(str::to_owned).ok_or_else(|| {
                        PortError::Io("host SQL column name must be string".to_owned())
                    })
                })
                .collect::<Result<Vec<_>, _>>()
        })
        .transpose()?
        .unwrap_or_default();

    let raw_rows = obj
        .get("rows")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice);
    let mut rows = Vec::with_capacity(raw_rows.len());
    for raw_row in raw_rows {
        let Some(cells) = raw_row.as_array() else {
            return Err(PortError::Io("host SQL row must be an array".to_owned()));
        };
        if cells.len() != columns.len() {
            return Err(PortError::Io(format!(
                "host SQL row width {} disagrees with {} columns",
                cells.len(),
                columns.len()
            )));
        }
        let mut row_map = tearleads_core::canonical::StringMap::new();
        for (col_name, cell) in columns.iter().zip(cells.iter()) {
            let _ = row_map.insert(col_name.clone(), decode_sql_value(cell)?);
        }
        rows.push(SqlRow { columns: row_map });
    }
    let rows_affected = obj.get("rowsAffected").and_then(Value::as_u64).unwrap_or(0);
    Ok(SqlQueryResult {
        rows,
        rows_affected,
    })
}

/// Encodes a synchronous blob host operation (`read`, `write`, `delete`).
pub(crate) fn encode_blob_request(
    op: &str,
    key: Option<&str>,
    data: Option<&[u8]>,
) -> Result<Vec<u8>, BlobError> {
    let mut obj = Map::new();
    obj.insert("op".to_owned(), Value::String(op.to_owned()));
    if let Some(k) = key {
        obj.insert("key".to_owned(), Value::String(k.to_owned()));
    }
    if let Some(bytes) = data {
        obj.insert(
            "data".to_owned(),
            Value::String(encode_canonical_base64(bytes)),
        );
    }
    serde_json::to_vec(&Value::Object(obj))
        .map_err(|err| BlobError::Io(format!("failed to encode blob request: {err}")))
}

/// Decodes a host blob response JSON envelope.
pub(crate) fn decode_blob_response(bytes: &[u8]) -> Result<Map<String, Value>, BlobError> {
    let parsed: Value = serde_json::from_slice(bytes)
        .map_err(|err| BlobError::Io(format!("malformed host blob JSON response: {err}")))?;
    let Value::Object(obj) = parsed else {
        return Err(BlobError::Io(
            "host blob response must be a JSON object".to_owned(),
        ));
    };
    if obj.get("ok").and_then(Value::as_bool) != Some(true) {
        let msg = obj
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("host blob operation failed")
            .to_owned();
        return Err(BlobError::Io(msg));
    }
    Ok(obj)
}
