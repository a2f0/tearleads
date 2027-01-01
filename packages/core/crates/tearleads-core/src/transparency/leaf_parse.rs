//! Strict canonical JSON parsing for `v1` transparency leaves and framed leaf
//! bytes.

use super::json_read::{Fields, invalid_shape};
use super::leaf::{TransparencyLeaf, TransparencyLeafKind};
use super::leaf_fields::read_leaf;
use crate::canonical::{CanonicalJson, KeyingHashDomain, parse_canonical_json_within};
use crate::keying::limits::MAX_KEYING_ARTIFACT_VALUES;
use crate::keying::{KeyingResult, KeyingVerificationCode, refuse};

const LABEL: &str = "transparency leaf";
const FRAME_LABEL: &str = "transparency leaf frame";

/// Parses and validates a `v1` transparency leaf payload from JSON text.
///
/// Enforces exact keys, `version == 1`, valid `leafKind`, exact match between
/// the carried `objectKey` and the derived canonical `objectKey`, and all
/// per-kind invariants.
///
/// # Errors
///
/// Refuses with `invalid_shape`, `invalid_domain`, `hash_mismatch`, or
/// `object_mismatch` if the JSON is malformed or violates the leaf contract.
pub fn parse_transparency_leaf(json: &str) -> KeyingResult<TransparencyLeaf> {
    let value = parse_canonical_json_within(json, MAX_KEYING_ARTIFACT_VALUES)?;
    parse_leaf_value(&value)
}

/// Parses and validates a complete domain-framed transparency leaf byte slice
/// (`{"domain":"tearleads.keying.transparency-leaf","payload":{...}}`),
/// additionally verifying exact canonical byte equivalence.
///
/// # Errors
///
/// Refuses with `invalid_shape`, `invalid_domain`, `hash_mismatch`, or
/// `object_mismatch` if the frame is not canonical or violates the contract.
pub fn parse_transparency_leaf_frame(frame_bytes: &[u8]) -> KeyingResult<TransparencyLeaf> {
    let text = std::str::from_utf8(frame_bytes)
        .map_err(|_| invalid_shape("transparency leaf frame must be valid UTF-8"))?;
    let value = parse_canonical_json_within(text, MAX_KEYING_ARTIFACT_VALUES)?;
    let frame = Fields::exact(&value, &["domain", "payload"], FRAME_LABEL)?;
    if frame.text("domain")? != KeyingHashDomain::TransparencyLeaf.as_str() {
        return refuse(
            KeyingVerificationCode::InvalidDomain,
            "transparency leaf frame.domain is unsupported",
        );
    }
    let leaf = parse_leaf_value(frame.required("payload")?)?;
    if leaf.canonical_frame_bytes()?.as_slice() != frame_bytes {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "transparency leaf frame is not in canonical JSON form",
        );
    }
    Ok(leaf)
}

fn parse_leaf_value(value: &CanonicalJson<'_>) -> KeyingResult<TransparencyLeaf> {
    let fields = Fields::of(value, LABEL)?;
    let kind = fields.name("leafKind", TransparencyLeafKind::parse)?;
    let leaf = read_leaf(kind, value)?;
    leaf.validate()?;
    if fields.text("objectKey")? != leaf.object_key() {
        return refuse(
            KeyingVerificationCode::ObjectMismatch,
            "transparency leaf.objectKey does not match canonical object key",
        );
    }
    Ok(leaf)
}
