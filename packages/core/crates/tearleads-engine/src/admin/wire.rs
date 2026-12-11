//! Shared URL query encoding, identifier validators, and strict JSON field
//! readers for `tearleads_engine::admin`.

use serde_json::{Map, Value};

use crate::sync::{MAX_SAFE_JS_INTEGER, SyncError};

/// Percent-encodes a URL query component (RFC 3986 unreserved characters pass through).
pub(crate) fn encode_query_component(raw: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(char::from(byte));
        } else {
            out.push('%');
            let hi = usize::from(byte >> 4);
            let lo = usize::from(byte & 0x0f);
            if let (Some(&h), Some(&l)) = (HEX.get(hi), HEX.get(lo)) {
                out.push(char::from(h));
                out.push(char::from(l));
            }
        }
    }
    out
}

/// Appends `key=value` to a URL path string, prefixing `?` or `&`.
pub(crate) fn push_query_param(url: &mut String, key: &str, value: &str) {
    url.push(if url.contains('?') { '&' } else { '?' });
    url.push_str(key);
    url.push('=');
    url.push_str(&encode_query_component(value));
}

/// Returns `true` iff `value` is a canonical UUID v4 string.
#[must_use]
pub(crate) fn is_uuid_v4(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (idx, &b) in bytes.iter().enumerate() {
        match idx {
            8 | 13 | 18 | 23 => {
                if b != b'-' {
                    return false;
                }
            }
            14 => {
                if b != b'4' {
                    return false;
                }
            }
            19 => {
                if !matches!(b, b'8' | b'9' | b'a' | b'b' | b'A' | b'B') {
                    return false;
                }
            }
            _ => {
                if !b.is_ascii_hexdigit() {
                    return false;
                }
            }
        }
    }
    true
}

/// Validates a root scheduled job ID (`^[a-z][a-z0-9-]{0,63}$`).
pub(crate) fn validate_root_job_id(value: &str) -> Result<(), SyncError> {
    let bytes = value.as_bytes();
    let valid = !bytes.is_empty()
        && bytes.len() <= 64
        && bytes.first().is_some_and(u8::is_ascii_lowercase)
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-');
    if !valid {
        return Err(SyncError::Protocol(format!("invalid root jobId: {value}")));
    }
    Ok(())
}

pub(crate) fn req_obj<'a>(val: &'a Value, ctx: &str) -> Result<&'a Map<String, Value>, SyncError> {
    val.as_object()
        .ok_or_else(|| SyncError::Protocol(format!("{ctx}: expected JSON object")))
}

pub(crate) fn req_field<'a>(
    obj: &'a Map<String, Value>,
    key: &str,
    ctx: &str,
) -> Result<&'a Value, SyncError> {
    obj.get(key)
        .ok_or_else(|| SyncError::Protocol(format!("{ctx}: missing required field '{key}'")))
}

pub(crate) fn req_str(obj: &Map<String, Value>, key: &str, ctx: &str) -> Result<String, SyncError> {
    req_field(obj, key, ctx)?
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| SyncError::Protocol(format!("{ctx}: field '{key}' must be a string")))
}

pub(crate) fn req_non_empty_str(
    obj: &Map<String, Value>,
    key: &str,
    ctx: &str,
) -> Result<String, SyncError> {
    let s = req_str(obj, key, ctx)?;
    if s.is_empty() {
        return Err(SyncError::Protocol(format!(
            "{ctx}: field '{key}' must be non-empty"
        )));
    }
    Ok(s)
}

pub(crate) fn opt_str(
    obj: &Map<String, Value>,
    key: &str,
    ctx: &str,
) -> Result<Option<String>, SyncError> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(_) => Err(SyncError::Protocol(format!(
            "{ctx}: field '{key}' must be a string or null"
        ))),
    }
}

pub(crate) fn opt_non_empty_str(
    obj: &Map<String, Value>,
    key: &str,
    ctx: &str,
) -> Result<Option<String>, SyncError> {
    match opt_str(obj, key, ctx)? {
        None => Ok(None),
        Some(s) if s.is_empty() => Err(SyncError::Protocol(format!(
            "{ctx}: field '{key}' must be non-empty when present"
        ))),
        Some(s) => Ok(Some(s)),
    }
}

pub(crate) fn req_bool(obj: &Map<String, Value>, key: &str, ctx: &str) -> Result<bool, SyncError> {
    req_field(obj, key, ctx)?
        .as_bool()
        .ok_or_else(|| SyncError::Protocol(format!("{ctx}: field '{key}' must be a boolean")))
}

pub(crate) fn req_u64(obj: &Map<String, Value>, key: &str, ctx: &str) -> Result<u64, SyncError> {
    let n = req_field(obj, key, ctx)?
        .as_u64()
        .ok_or_else(|| SyncError::Protocol(format!("{ctx}: field '{key}' must be an integer")))?;
    if n > MAX_SAFE_JS_INTEGER {
        return Err(SyncError::Protocol(format!(
            "{ctx}: field '{key}' exceeds safe JS integer"
        )));
    }
    Ok(n)
}

pub(crate) fn opt_u64(
    obj: &Map<String, Value>,
    key: &str,
    ctx: &str,
) -> Result<Option<u64>, SyncError> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(_) => req_u64(obj, key, ctx).map(Some),
    }
}

pub(crate) fn req_i64(obj: &Map<String, Value>, key: &str, ctx: &str) -> Result<i64, SyncError> {
    let n = req_field(obj, key, ctx)?
        .as_i64()
        .ok_or_else(|| SyncError::Protocol(format!("{ctx}: field '{key}' must be an integer")))?;
    let max = i64::try_from(MAX_SAFE_JS_INTEGER).unwrap_or(i64::MAX);
    if n < -max || n > max {
        return Err(SyncError::Protocol(format!(
            "{ctx}: field '{key}' exceeds safe JS integer range"
        )));
    }
    Ok(n)
}

pub(crate) fn opt_i64(
    obj: &Map<String, Value>,
    key: &str,
    ctx: &str,
) -> Result<Option<i64>, SyncError> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(_) => req_i64(obj, key, ctx).map(Some),
    }
}

pub(crate) fn req_array<'a>(
    obj: &'a Map<String, Value>,
    key: &str,
    ctx: &str,
) -> Result<&'a [Value], SyncError> {
    req_field(obj, key, ctx)?
        .as_array()
        .map(Vec::as_slice)
        .ok_or_else(|| SyncError::Protocol(format!("{ctx}: field '{key}' must be an array")))
}
