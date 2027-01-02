//! Explicit wire-JSON canonicalization boundary for keying [`ArtifactJson`]
//! payloads exported by [`super`].

use serde_json::Value;
use tearleads_core::canonical::canonicalize_json;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
use tearleads_proto::v1::{ArtifactJson, JsValueKind, JsValueNote};

use crate::sync::SyncError;

/// Canonicalizes `value` into an [`ArtifactJson`] for keying verification.
///
/// # Errors
/// Returns [`SyncError::Protocol`] or [`SyncError::Keying`] if serialization
/// or canonicalization fails.
#[inline(never)]
pub fn artifact_from_json(value: &Value) -> Result<ArtifactJson, SyncError> {
    let raw = serde_json::to_string(value)
        .map_err(|err| SyncError::Protocol(format!("failed to serialize JSON artifact: {err}")))?;
    let canonical = canonicalize_json(&raw).map_err(|err| {
        SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            err.to_string(),
        ))
    })?;
    Ok(ArtifactJson {
        json: canonical,
        notes: Vec::new(),
    })
}

/// The artifact of `value`, or `undefined` for none.
pub(crate) fn opt_artifact(value: Option<&Value>) -> Result<ArtifactJson, SyncError> {
    value.map_or_else(|| Ok(artifact_undefined()), artifact_from_json)
}

/// Constructs an [`ArtifactJson`] whose root reads as JavaScript `undefined`.
#[inline(never)]
#[must_use]
pub(crate) fn artifact_undefined() -> ArtifactJson {
    ArtifactJson {
        json: "null".to_owned(),
        notes: vec![JsValueNote {
            path: Vec::new(),
            kind: JsValueKind::Undefined as i32,
            utf16: Vec::new(),
        }],
    }
}
