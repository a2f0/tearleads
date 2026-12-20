//! Shared canonical-artifact, ML-DSA obligation verification, path-segment
//! validation, and safe JS integer conversion helpers for [`super`].

use serde_json::Value;
use tearleads_core::canonical::canonicalize_json;
use tearleads_core::keying::{KeyingRefusal, Obligations};
use tearleads_core::pqc::ml_dsa87_verify;
use tearleads_proto::v1::{ArtifactJson, JsValueKind, JsValueNote};

use super::error::SyncError;

/// Verifies every [`tearleads_core::keying::SignatureObligation`] in order
/// using ML-DSA-87 (empty context `&[]`), returning the first failing
/// obligation's [`KeyingRefusal`].
///
/// Mirrors `settleKeyingOutcome` in `@tearleads/crypto`: no verified artifact
/// returned by a `tearleads-core` verifier may be trusted until this succeeds.
///
/// # Errors
/// Returns [`SyncError::Keying`] with the exact refusal of the first invalid
/// signature.
pub fn verify_obligations(obligations: &Obligations) -> Result<(), SyncError> {
    for obligation in obligations.as_slice() {
        let valid = ml_dsa87_verify(
            &obligation.signature,
            &obligation.message,
            &obligation.public_key,
            &[],
        );
        if !valid {
            return Err(SyncError::Keying(obligation.failure.clone()));
        }
    }
    Ok(())
}

/// Converts a parsed `serde_json::Value` into a canonical [`ArtifactJson`] ready
/// for [`tearleads_core::keying::read_artifact`] / `read_artifacts`.
///
/// Note: because `value` is already parsed into `serde_json::Value`, duplicate
/// object keys in raw JSON wire text were collapsed during JSON decoding; this
/// helper enforces canonical serialization (key ordering, numbers, depth).
///
/// # Errors
/// Returns [`SyncError::Protocol`] if serialization fails or [`SyncError::Keying`]
/// if the canonical JSON serializer rejects the value.
#[inline(never)]
pub fn artifact_from_json(value: &Value) -> Result<ArtifactJson, SyncError> {
    let raw = serde_json::to_string(value)
        .map_err(|err| SyncError::Protocol(format!("failed to serialize JSON artifact: {err}")))?;
    let canonical = canonicalize_json(&raw).map_err(|err| {
        SyncError::Keying(KeyingRefusal::verification(
            tearleads_core::keying::KeyingVerificationCode::InvalidShape,
            err.to_string(),
        ))
    })?;
    Ok(ArtifactJson {
        json: canonical,
        notes: Vec::new(),
    })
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

/// Maximum exact integer representable in JavaScript IEEE-754 `number` (`2^53 - 1`).
pub const MAX_SAFE_JS_INTEGER: u64 = (1_u64 << 53) - 1;

/// Validates that `value` is a safe, single URL path segment (non-empty,
/// ASCII unreserved characters only, and neither `"."` nor `".."`).
///
/// Prevents path traversal (`..`, `/`, `\`) and query/fragment smuggling
/// (`?`, `#`, `%`, `&`) when interpolating IDs into API route paths.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if `value` is empty or contains disallowed characters.
#[inline(never)]
pub fn validate_path_segment(value: &str, label: &str) -> Result<(), SyncError> {
    if value.is_empty()
        || value == "."
        || value == ".."
        || !value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~'))
    {
        return Err(SyncError::Protocol(format!("invalid {label} path segment")));
    }
    Ok(())
}

/// Converts a verified JavaScript integer (`f64`) returned by `tearleads-core`
/// into a `u64`, rejecting negative, non-finite, fractional, or `> 2^53 - 1` values.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if `value` is not a safe non-negative integer.
#[inline(never)]
pub fn f64_to_u64(value: f64) -> Result<u64, SyncError> {
    #[allow(clippy::cast_precision_loss)]
    let max_safe = MAX_SAFE_JS_INTEGER as f64;
    if !value.is_finite() || value < 0.0 || value.fract() != 0.0 || value > max_safe {
        return Err(SyncError::Protocol(format!(
            "expected safe non-negative integer, got {}",
            tearleads_core::canonical::format_js_number(value)
        )));
    }
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    Ok(value as u64)
}
