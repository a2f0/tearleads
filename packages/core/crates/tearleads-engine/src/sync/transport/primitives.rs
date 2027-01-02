//! Shared signature-obligation verification, path-segment validation, and
//! JavaScript safe-integer helpers for [`super`].

use tearleads_core::keying::Obligations;
use tearleads_core::pqc::ml_dsa87_verify;

use crate::sync::SyncError;

#[path = "primitives_wire.rs"]
mod primitives_wire;

pub use self::primitives_wire::artifact_from_json;
pub(crate) use self::primitives_wire::{artifact_undefined, opt_artifact};

/// Verifies every [`tearleads_core::keying::SignatureObligation`] in order
/// using ML-DSA-87 (empty context `&[]`), returning the first failing
/// obligation's [`tearleads_core::keying::KeyingRefusal`].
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

/// Maximum exact integer representable in JavaScript IEEE-754 `number` (`2^53 - 1`).
pub(crate) const MAX_SAFE_JS_INTEGER: u64 = (1_u64 << 53) - 1;

/// Validates that `value` is a safe, single URL path segment (non-empty,
/// ASCII unreserved characters only, and neither `"."` nor `".."`).
///
/// Prevents path traversal (`..`, `/`, `\`) and query/fragment smuggling
/// (`?`, `#`, `%`, `&`) when interpolating IDs into API route paths.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if `value` is empty or contains disallowed characters.
#[inline(never)]
pub(crate) fn validate_path_segment(value: &str, label: &str) -> Result<(), SyncError> {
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
