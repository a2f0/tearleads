//! Shared JSON parameter extractors and error response encoding for engine commands.

use serde_json::Value;
#[cfg(test)]
use serde_json::json;

#[cfg(test)]
#[inline(never)]
pub(crate) fn err_json(code: &str, message: &str) -> Vec<u8> {
    serde_json::to_vec(&json!({ "ok": false, "code": code, "message": message })).unwrap_or_else(
        |_| b"{\"ok\":false,\"code\":\"encode_error\",\"message\":\"encode failed\"}".to_vec(),
    )
}

#[inline(never)]
pub(crate) fn req_str<'a>(
    params: &'a Value,
    field: &str,
) -> Result<&'a str, (&'static str, String)> {
    params
        .get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            (
                "invalid_params",
                format!("missing required non-empty string field '{field}'"),
            )
        })
}

#[cfg(test)]
#[inline(never)]
pub(crate) fn opt_str<'a>(
    params: &'a Value,
    field: &str,
) -> Result<Option<&'a str>, (&'static str, String)> {
    let Some(raw) = params.get(field) else {
        return Ok(None);
    };
    if raw.is_null() {
        return Ok(None);
    }
    let Some(s) = raw.as_str() else {
        return Err((
            "invalid_params",
            format!("optional field '{field}' must be a non-empty string"),
        ));
    };
    if s.is_empty() {
        return Err((
            "invalid_params",
            format!("optional field '{field}' must not be empty"),
        ));
    }
    Ok(Some(s))
}

#[cfg(test)]
#[inline(never)]
pub(crate) fn opt_bool(
    params: &Value,
    field: &str,
    default: bool,
) -> Result<bool, (&'static str, String)> {
    match params.get(field) {
        None | Some(Value::Null) => Ok(default),
        Some(raw) => raw.as_bool().ok_or_else(|| {
            (
                "invalid_params",
                format!("optional field '{field}' must be a boolean"),
            )
        }),
    }
}

#[inline(never)]
#[cfg(test)]
pub(crate) fn opt_limit(
    params: &Value,
    field: &str,
    default: usize,
    max: usize,
) -> Result<usize, (&'static str, String)> {
    match params.get(field) {
        None | Some(Value::Null) => Ok(default),
        Some(raw) => {
            let n = raw.as_u64().ok_or_else(|| {
                (
                    "invalid_params",
                    format!("optional field '{field}' must be a positive integer"),
                )
            })?;
            let val = usize::try_from(n).unwrap_or(max);
            if val == 0 {
                return Err((
                    "invalid_params",
                    format!("optional field '{field}' must be at least 1"),
                ));
            }
            Ok(val.min(max))
        }
    }
}
