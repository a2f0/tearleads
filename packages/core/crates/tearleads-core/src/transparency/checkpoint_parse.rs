//! Strict canonical-JSON parser for [`SignedTransparencyCheckpoint`].

use super::c2sp::ED25519_SIGNATURE_BYTES;
use super::checkpoint::{
    SignedTransparencyCheckpoint, TRANSPARENCY_CHECKPOINT_VERSION, UnsignedTransparencyCheckpoint,
    WitnessCosignature, WitnessCosignatureAlgorithm,
};
use super::json_read::{
    check_version, expect_exact_object, read_hash, read_non_negative_u64, read_nullable_hash,
    read_nullable_string, read_string,
};
use crate::canonical::{CanonicalJson, CanonicalObject, parse_canonical_json_within};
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
    let record = expect_exact_object(value, &CHECKPOINT_KEYS, CHECKPOINT_LABEL)?;
    check_version(record, TRANSPARENCY_CHECKPOINT_VERSION, CHECKPOINT_LABEL)?;
    let unsigned = UnsignedTransparencyCheckpoint {
        log_id: read_string(record, "logId", CHECKPOINT_LABEL)?,
        tree_size: read_non_negative_u64(record, "treeSize", CHECKPOINT_LABEL)?,
        log_root: read_hash(record, "logRoot", CHECKPOINT_LABEL)?,
        map_root: read_nullable_hash(record, "mapRoot", CHECKPOINT_LABEL)?,
        issued_at: read_string(record, "issuedAt", CHECKPOINT_LABEL)?,
        log_key_fingerprint: read_hash(record, "logKeyFingerprint", CHECKPOINT_LABEL)?,
    };
    let _ = unsigned.validate()?;
    let signature = read_string(record, "signature", CHECKPOINT_LABEL)?;
    let c2sp_note_signature = read_nullable_string(record, "c2spNoteSignature", CHECKPOINT_LABEL)?;
    let witness_cosignatures = read_cosignatures(record)?;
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

fn read_cosignatures(record: &CanonicalObject<'_>) -> KeyingResult<Vec<WitnessCosignature>> {
    let Some(CanonicalJson::Array(items)) = record.get("witnessCosignatures") else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "transparency checkpoint.witnessCosignatures must be an array",
        );
    };
    if items.len() > super::witness::MAX_WITNESS_COSIGNATURES {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "transparency checkpoint.witnessCosignatures exceeds maximum cap of 64",
        );
    }
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let rec = expect_exact_object(item, &COSIGNATURE_KEYS, COSIGNATURE_LABEL)?;
        let alg_str = read_string(rec, "algorithm", COSIGNATURE_LABEL)?;
        let Some(algorithm) = WitnessCosignatureAlgorithm::parse(&alg_str) else {
            return refuse(
                KeyingVerificationCode::InvalidDomain,
                "transparency witness cosignature.algorithm is unsupported",
            );
        };
        let cosig = WitnessCosignature {
            witness_id: read_string(rec, "witnessId", COSIGNATURE_LABEL)?,
            algorithm,
            timestamp_unix_seconds: read_non_negative_u64(
                rec,
                "timestampUnixSeconds",
                COSIGNATURE_LABEL,
            )?,
            signature: read_string(rec, "signature", COSIGNATURE_LABEL)?,
        };
        cosig.validate()?;
        out.push(cosig);
    }
    Ok(out)
}
