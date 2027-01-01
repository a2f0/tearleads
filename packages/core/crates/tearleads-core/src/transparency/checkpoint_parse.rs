//! Strict canonical-JSON parser for [`SignedTransparencyCheckpoint`].

use super::c2sp::ED25519_SIGNATURE_BYTES;
use super::checkpoint::{
    SignedTransparencyCheckpoint, TRANSPARENCY_CHECKPOINT_VERSION, UnsignedTransparencyCheckpoint,
    WitnessCosignature, WitnessCosignatureAlgorithm,
};
use super::json_read::Fields;
use super::witness::MAX_WITNESS_COSIGNATURES;
use crate::canonical::{CanonicalJson, parse_canonical_json_within};
use crate::keying::base64::decode_canonical_base64_of_length;
use crate::keying::limits::MAX_KEYING_ARTIFACT_VALUES;
use crate::keying::{KeyingResult, KeyingVerificationCode, decode_canonical_signature, refuse};

const CHECKPOINT_LABEL: &str = "transparency checkpoint";
const COSIGNATURE_LABEL: &str = "transparency witness cosignature";

const CHECKPOINT_KEYS: [&str; 10] = [
    "c2spNoteSignature",
    "issuedAt",
    "logId",
    "logKeyFingerprint",
    "logRoot",
    "mapRoot",
    "signature",
    "treeSize",
    "version",
    "witnessCosignatures",
];

const COSIGNATURE_KEYS: [&str; 4] = [
    "algorithm",
    "signature",
    "timestampUnixSeconds",
    "witnessId",
];

/// Strictly parses a [`SignedTransparencyCheckpoint`] from an already-parsed
/// [`CanonicalJson`] value.
pub(crate) fn parse_signed_transparency_checkpoint_value(
    value: &CanonicalJson<'_>,
) -> KeyingResult<SignedTransparencyCheckpoint> {
    let checkpoint = Fields::exact(value, &CHECKPOINT_KEYS, CHECKPOINT_LABEL)?
        .at_version(TRANSPARENCY_CHECKPOINT_VERSION)?;
    let unsigned = UnsignedTransparencyCheckpoint {
        log_id: checkpoint.text("logId")?,
        tree_size: checkpoint.count("treeSize")?,
        log_root: checkpoint.hash("logRoot")?,
        map_root: checkpoint.nullable_hash("mapRoot")?,
        issued_at: checkpoint.text("issuedAt")?,
        log_key_fingerprint: checkpoint.hash("logKeyFingerprint")?,
    };
    let _ = unsigned.validate()?;
    let signature = checkpoint.text("signature")?;
    let c2sp_note_signature = checkpoint.nullable_text("c2spNoteSignature")?;
    let witness_cosignatures = read_cosignatures(&checkpoint)?;
    if decode_canonical_signature(&signature).is_none() {
        return refuse(
            KeyingVerificationCode::SignatureMismatch,
            "transparency checkpoint ML-DSA-87 signature is invalid",
        );
    }
    if let Some(c2sp_sig) = c2sp_note_signature.as_deref()
        && decode_canonical_base64_of_length(c2sp_sig, ED25519_SIGNATURE_BYTES).is_none()
    {
        return refuse(
            KeyingVerificationCode::SignatureMismatch,
            "transparency checkpoint c2spNoteSignature must be canonical base64 of 64 bytes",
        );
    }
    Ok(SignedTransparencyCheckpoint {
        unsigned,
        signature,
        c2sp_note_signature,
        witness_cosignatures,
    })
}

/// Strictly parses a [`SignedTransparencyCheckpoint`] from JSON, optionally
/// requiring exact canonical JSON formatting.
pub(crate) fn parse_signed_transparency_checkpoint_inner(
    json: &str,
    require_canonical: bool,
) -> KeyingResult<SignedTransparencyCheckpoint> {
    let value = parse_canonical_json_within(json, MAX_KEYING_ARTIFACT_VALUES)?;
    if require_canonical && value.to_canonical_string() != json {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "transparency checkpoint JSON must be canonical",
        );
    }
    parse_signed_transparency_checkpoint_value(&value)
}

/// Strictly parses a [`SignedTransparencyCheckpoint`] from JSON.
///
/// # Errors
///
/// Refuses with `invalid_shape`, `invalid_domain`, `hash_mismatch`, or
/// `signature_mismatch`.
pub fn parse_signed_transparency_checkpoint(
    json: &str,
) -> KeyingResult<SignedTransparencyCheckpoint> {
    parse_signed_transparency_checkpoint_inner(json, false)
}

/// Strictly parses a canonical JSON [`SignedTransparencyCheckpoint`].
///
/// # Errors
///
/// Refuses with `invalid_shape` (including when `json` is non-canonical),
/// `invalid_domain`, `hash_mismatch`, or `signature_mismatch`.
pub fn parse_canonical_signed_transparency_checkpoint(
    json: &str,
) -> KeyingResult<SignedTransparencyCheckpoint> {
    parse_signed_transparency_checkpoint_inner(json, true)
}

fn read_cosignatures(checkpoint: &Fields<'_>) -> KeyingResult<Vec<WitnessCosignature>> {
    let items = checkpoint.items(
        "witnessCosignatures",
        MAX_WITNESS_COSIGNATURES,
        format_args!("cap of {MAX_WITNESS_COSIGNATURES}"),
    )?;
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let cosignature = Fields::exact(item, &COSIGNATURE_KEYS, COSIGNATURE_LABEL)?;
        let alg_str = cosignature.text("algorithm")?;
        let Some(algorithm) = WitnessCosignatureAlgorithm::parse(&alg_str) else {
            return refuse(
                KeyingVerificationCode::InvalidDomain,
                "transparency witness cosignature.algorithm is unsupported",
            );
        };
        let cosig = WitnessCosignature {
            witness_id: cosignature.text("witnessId")?,
            algorithm,
            timestamp_unix_seconds: cosignature.count("timestampUnixSeconds")?,
            signature: cosignature.text("signature")?,
        };
        cosig.validate()?;
        out.push(cosig);
    }
    Ok(out)
}
