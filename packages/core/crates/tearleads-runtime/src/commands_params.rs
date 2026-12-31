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
