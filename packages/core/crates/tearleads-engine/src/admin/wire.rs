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

#[inline(never)]
fn field_err(ctx: &str, key: &str, detail: &str) -> SyncError {
    SyncError::Protocol(format!("{ctx}: field '{key}' {detail}"))
}

#[inline(never)]
pub(crate) fn req_obj<'a>(val: &'a Value, ctx: &str) -> Result<&'a Map<String, Value>, SyncError> {
    val.as_object()
        .ok_or_else(|| SyncError::Protocol(format!("{ctx}: expected JSON object")))
}

#[inline(never)]
pub(crate) fn req_field<'a>(
    obj: &'a Map<String, Value>,
    key: &str,
    ctx: &str,
) -> Result<&'a Value, SyncError> {
    obj.get(key)
        .ok_or_else(|| field_err(ctx, key, "is required"))
}

#[inline(never)]
pub(crate) fn req_str(obj: &Map<String, Value>, key: &str, ctx: &str) -> Result<String, SyncError> {
    req_field(obj, key, ctx)?
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| field_err(ctx, key, "must be a string"))
}

#[inline(never)]
pub(crate) fn req_non_empty_str(
    obj: &Map<String, Value>,
    key: &str,
    ctx: &str,
) -> Result<String, SyncError> {
    let s = req_str(obj, key, ctx)?;
    if s.is_empty() {
        return Err(field_err(ctx, key, "must be non-empty"));
    }
    Ok(s)
}

#[inline(never)]
pub(crate) fn opt_str(
    obj: &Map<String, Value>,
    key: &str,
    ctx: &str,
) -> Result<Option<String>, SyncError> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(_) => Err(field_err(ctx, key, "must be a string or null")),
    }
}

#[inline(never)]
pub(crate) fn opt_non_empty_str(
    obj: &Map<String, Value>,
    key: &str,
    ctx: &str,
) -> Result<Option<String>, SyncError> {
    match opt_str(obj, key, ctx)? {
        None => Ok(None),
        Some(s) if s.is_empty() => Err(field_err(ctx, key, "must be non-empty when present")),
        Some(s) => Ok(Some(s)),
    }
}

#[inline(never)]
pub(crate) fn req_bool(obj: &Map<String, Value>, key: &str, ctx: &str) -> Result<bool, SyncError> {
    req_field(obj, key, ctx)?
        .as_bool()
        .ok_or_else(|| field_err(ctx, key, "must be a boolean"))
}

#[inline(never)]
pub(crate) fn req_u64(obj: &Map<String, Value>, key: &str, ctx: &str) -> Result<u64, SyncError> {
    let n = req_field(obj, key, ctx)?
        .as_u64()
        .ok_or_else(|| field_err(ctx, key, "must be an integer"))?;
    if n > MAX_SAFE_JS_INTEGER {
        return Err(field_err(ctx, key, "exceeds safe JS integer"));
    }
    Ok(n)
}

#[inline(never)]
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

#[inline(never)]
pub(crate) fn req_i64(obj: &Map<String, Value>, key: &str, ctx: &str) -> Result<i64, SyncError> {
    let n = req_field(obj, key, ctx)?
        .as_i64()
        .ok_or_else(|| field_err(ctx, key, "must be an integer"))?;
    let max = i64::try_from(MAX_SAFE_JS_INTEGER).unwrap_or(i64::MAX);
    if n < -max || n > max {
        return Err(field_err(ctx, key, "exceeds safe JS integer range"));
    }
    Ok(n)
}

#[cfg(feature = "billing")]
#[inline(never)]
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

#[inline(never)]
pub(crate) fn req_array<'a>(
    obj: &'a Map<String, Value>,
    key: &str,
    ctx: &str,
) -> Result<&'a [Value], SyncError> {
    req_field(obj, key, ctx)?
        .as_array()
        .map(Vec::as_slice)
        .ok_or_else(|| field_err(ctx, key, "must be an array"))
}

/// Maps a JSON array through a function pointer `parse` without monomorphizing
/// `core::iter::adapters::try_process` / `GenericShunt` per call site.
#[inline(never)]
pub(crate) fn map_json_array<T>(
    items: &[Value],
    parse: fn(&Value) -> Result<T, SyncError>,
) -> Result<Vec<T>, SyncError> {
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        out.push(parse(item)?);
    }
    Ok(out)
}

/// Accumulating JSON object field reader that records the first [`SyncError`]
/// and returns empty defaults for subsequent fields, avoiding per-field `?`
/// drop-cleanup chains in multi-field struct parsers.
pub(crate) struct JsonObjReader<'a> {
    obj: &'a Map<String, Value>,
    ctx: &'static str,
    err: Option<SyncError>,
}

impl<'a> JsonObjReader<'a> {
    #[must_use]
    pub(crate) const fn new(obj: &'a Map<String, Value>, ctx: &'static str) -> Self {
        Self {
            obj,
            ctx,
            err: None,
        }
    }

    #[inline(never)]
    pub(crate) fn req_str(&mut self, key: &str) -> String {
        if self.err.is_some() {
            return String::new();
        }
        match req_str(self.obj, key, self.ctx) {
            Ok(v) => v,
            Err(e) => {
                self.err = Some(e);
                String::new()
            }
        }
    }

    #[inline(never)]
    pub(crate) fn req_non_empty_str(&mut self, key: &str) -> String {
        if self.err.is_some() {
            return String::new();
        }
        match req_non_empty_str(self.obj, key, self.ctx) {
            Ok(v) => v,
            Err(e) => {
                self.err = Some(e);
                String::new()
            }
        }
    }

    #[inline(never)]
    pub(crate) fn opt_str(&mut self, key: &str) -> Option<String> {
        if self.err.is_some() {
            return None;
        }
        match opt_str(self.obj, key, self.ctx) {
            Ok(v) => v,
            Err(e) => {
                self.err = Some(e);
                None
            }
        }
    }

    #[inline(never)]
    pub(crate) fn opt_non_empty_str(&mut self, key: &str) -> Option<String> {
        if self.err.is_some() {
            return None;
        }
        match opt_non_empty_str(self.obj, key, self.ctx) {
            Ok(v) => v,
            Err(e) => {
                self.err = Some(e);
                None
            }
        }
    }

    #[inline(never)]
    pub(crate) fn req_bool(&mut self, key: &str) -> bool {
        if self.err.is_some() {
            return false;
        }
        match req_bool(self.obj, key, self.ctx) {
            Ok(v) => v,
            Err(e) => {
                self.err = Some(e);
                false
            }
        }
    }

    #[inline(never)]
    pub(crate) fn req_u64(&mut self, key: &str) -> u64 {
        if self.err.is_some() {
            return 0;
        }
        match req_u64(self.obj, key, self.ctx) {
            Ok(v) => v,
            Err(e) => {
                self.err = Some(e);
                0
            }
        }
    }

    #[inline(never)]
    pub(crate) fn opt_u64(&mut self, key: &str) -> Option<u64> {
        if self.err.is_some() {
            return None;
        }
        match opt_u64(self.obj, key, self.ctx) {
            Ok(v) => v,
            Err(e) => {
                self.err = Some(e);
                None
            }
        }
    }

    #[inline(never)]
    pub(crate) fn req_i64(&mut self, key: &str) -> i64 {
        if self.err.is_some() {
            return 0;
        }
        match req_i64(self.obj, key, self.ctx) {
            Ok(v) => v,
            Err(e) => {
                self.err = Some(e);
                0
            }
        }
    }

    #[cfg(feature = "billing")]
    #[inline(never)]
    pub(crate) fn opt_i64(&mut self, key: &str) -> Option<i64> {
        if self.err.is_some() {
            return None;
        }
        match opt_i64(self.obj, key, self.ctx) {
            Ok(v) => v,
            Err(e) => {
                self.err = Some(e);
                None
            }
        }
    }

    #[inline(never)]
    pub(crate) fn check(&mut self) -> Result<(), SyncError> {
        match self.err.take() {
            Some(err) => Err(err),
            None => Ok(()),
        }
    }

    pub(crate) fn finish<T>(self, value: T) -> Result<T, SyncError> {
        match self.err {
            Some(err) => Err(err),
            None => Ok(value),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use serde_json::{Value, json};

    use crate::sync::SyncError;

    use super::{JsonObjReader, map_json_array};

    #[test]
    fn json_obj_reader_keeps_first_error_and_check_drains_it() {
        let mut obj = serde_json::Map::new();
        let _ = obj.insert("ok".to_owned(), json!("hi"));
        let _ = obj.insert("bad_str".to_owned(), json!(123));
        let _ = obj.insert("bad_u64".to_owned(), json!("nope"));
        let mut r = JsonObjReader::new(&obj, "ctx");
        assert_eq!(r.req_str("ok"), "hi");
        assert_eq!(r.req_str("bad_str"), "");
        assert_eq!(r.req_u64("bad_u64"), 0);
        let first = r.check();
        assert!(
            first
                .as_ref()
                .is_err_and(|e| e.to_string().contains("bad_str"))
        );
        // After draining via check(), subsequent valid reads succeed.
        assert_eq!(r.req_str("ok"), "hi");
        assert!(matches!(r.finish(42_u64), Ok(42)));
    }

    #[test]
    fn map_json_array_stops_at_first_error() {
        thread_local! {
            static SEEN: Cell<usize> = const { Cell::new(0) };
        }
        fn parse_u64_item(v: &Value) -> Result<u64, SyncError> {
            SEEN.with(|c| c.set(c.get() + 1));
            v.as_u64()
                .ok_or_else(|| SyncError::protocol("expected unsigned integer"))
        }

        SEEN.with(|c| c.set(0));
        let items = [json!(1), json!("boom"), json!(3)];
        let res = map_json_array(&items, parse_u64_item);
        assert!(
            res.as_ref()
                .is_err_and(|e| e.to_string().contains("expected unsigned integer"))
        );
        assert_eq!(SEEN.with(Cell::get), 2);
    }
}
