//! Reads the body of an answer.

use serde_json::Value;

use crate::sync::SyncError;

/// How the text of the error starts that says an answer was no JSON.
const INVALID_JSON: &str = "invalid JSON response body";

pub(in crate::sync) fn parse_json_body(body: &[u8]) -> Result<Value, SyncError> {
    crate::json_build::parse_json_slice(body)
        .map_err(|err| SyncError::Protocol(format!("{INVALID_JSON}: {err}")))
}

impl SyncError {
    /// Whether an answer was no JSON, for example because it broke off.
    pub(crate) fn is_unreadable_answer(&self) -> bool {
        matches!(self, Self::Protocol(text) if text.starts_with(INVALID_JSON))
    }
}
