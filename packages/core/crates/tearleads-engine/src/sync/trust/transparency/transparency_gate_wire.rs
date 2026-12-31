//! Wire-JSON boundary for parsing `transparencyProof` envelopes from online API
//! responses (`sync/trust/transparency/transparency_gate.rs`).

use serde_json::Value;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
use tearleads_core::transparency::{TransparencyProofEnvelope, parse_transparency_proof_envelope};

use crate::sync::{SyncError, artifact_from_json};

/// Borrowed wire JSON response expected to carry a `transparencyProof` envelope.
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub struct TransparencyResponseWire<'a>(&'a Value);

impl<'a> TransparencyResponseWire<'a> {
    /// Wraps an online API response JSON object carrying `transparencyProof`.
    #[must_use]
    pub const fn from_response(resp: &'a Value) -> Self {
        Self(resp)
    }

    /// Parses and validates the required `transparencyProof` envelope on this
    /// response, failing closed when missing, `null`, or malformed.
    ///
    /// # Errors
    /// Returns [`SyncError::TransparencyProofRefused`] on missing or invalid
    /// `transparencyProof`.
    pub fn parse_proof(self, operation: &str) -> Result<TransparencyProofEnvelope, SyncError> {
        parse_response_transparency_proof(self.0, operation)
    }
}

/// Parses and validates the required `transparencyProof` JSON object on an
/// online API response. Fails closed when missing, `null`, or malformed.
///
/// # Errors
/// Returns [`SyncError::TransparencyProofRefused`] on missing or invalid
/// `transparencyProof`.
pub fn parse_response_transparency_proof(
    resp: &Value,
    operation: &str,
) -> Result<TransparencyProofEnvelope, SyncError> {
    let Some(proof_val) = resp.get("transparencyProof") else {
        return Err(SyncError::TransparencyProofRefused(Box::new(
            KeyingRefusal::verification(
                KeyingVerificationCode::MissingDependency,
                format!("{operation} response missing required transparencyProof"),
            ),
        )));
    };
    if !proof_val.is_object() {
        return Err(SyncError::TransparencyProofRefused(Box::new(
            KeyingRefusal::verification(
                KeyingVerificationCode::InvalidShape,
                format!("{operation} transparencyProof must be a JSON object"),
            ),
        )));
    }
    let canonical = artifact_from_json(proof_val)?;
    parse_transparency_proof_envelope(&canonical.json)
        .map_err(|refusal| SyncError::TransparencyProofRefused(Box::new(refusal)))
}

#[cfg(test)]
#[path = "transparency_gate_wire_tests.rs"]
mod tests;
