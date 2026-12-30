//! Canonical JSON encoder for [`TransparencyProofEnvelope`] (`#4643` Phase 5).

use std::borrow::Cow;

use super::envelope_parse::{MAX_ENVELOPE_LOGS, TransparencyProofEnvelope};
use super::leaf_validate::safe_u64_to_f64;
use crate::keying::{Draft, KeyingResult, KeyingVerificationCode, canonical_text, refuse};

fn draft_hash_array(hashes: &[String]) -> Draft<'_> {
    Draft::Array(hashes.iter().map(|h| h.as_str().into()).collect())
}

pub(crate) fn draft_transparency_proof_envelope(
    envelope: &TransparencyProofEnvelope,
) -> KeyingResult<Draft<'_>> {
    if envelope.logs.len() > MAX_ENVELOPE_LOGS {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "transparency proof envelope.logs exceeds maximum log count of 64",
        );
    }
    let mut logs = Vec::with_capacity(envelope.logs.len());
    for bundle in &envelope.logs {
        let mut inclusions = Vec::with_capacity(bundle.inclusions.len());
        for entry in &bundle.inclusions {
            let mut fields: Vec<(Cow<'_, str>, Draft<'_>)> = Vec::with_capacity(4);
            fields.push((
                Cow::Borrowed("auditPath"),
                draft_hash_array(&entry.audit_path),
            ));
            if let Some(ref canonical_leaf_json) = entry.canonical_leaf_json {
                fields.push((
                    Cow::Borrowed("canonicalLeafJson"),
                    canonical_leaf_json.as_str().into(),
                ));
            }
            fields.push((Cow::Borrowed("leafHash"), entry.leaf_hash.as_str().into()));
            fields.push((
                Cow::Borrowed("leafIndex"),
                safe_u64_to_f64(entry.leaf_index).into(),
            ));
            inclusions.push(Draft::Object(fields));
        }
        logs.push(Draft::object([
            (
                "clientConsistencyProof",
                draft_hash_array(&bundle.client_consistency_proof),
            ),
            (
                "clientWitnessConsistencyProof",
                draft_hash_array(&bundle.client_witness_consistency_proof),
            ),
            (
                "currentCheckpoint",
                bundle.current_checkpoint.draft_signed()?,
            ),
            ("inclusions", Draft::Array(inclusions)),
            ("logId", bundle.log_id.as_str().into()),
            (
                "witnessConsistencyProof",
                draft_hash_array(&bundle.witness_consistency_proof),
            ),
            (
                "witnessedCheckpoint",
                bundle.witnessed_checkpoint.draft_signed()?,
            ),
        ]));
    }
    Ok(Draft::object([("logs", Draft::Array(logs))]))
}

/// Encodes `envelope` as canonical JSON.
///
/// # Errors
///
/// Refuses if any checkpoint or field fails canonical validation.
pub fn encode_transparency_proof_envelope_json(
    envelope: &TransparencyProofEnvelope,
) -> KeyingResult<String> {
    canonical_text(draft_transparency_proof_envelope(envelope)?)
}
