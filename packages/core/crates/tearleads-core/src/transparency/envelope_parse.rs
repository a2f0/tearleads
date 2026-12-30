//! Wire data types and strict canonical-JSON parser/encoder for the unified
//! multi-log Gate 3 `transparencyProof` response envelope and outbound
//! `knownCheckpoints` request map (`#3771`).

use std::borrow::Cow;
use std::collections::BTreeSet;

use super::c2sp::validate_c2sp_origin;
use super::checkpoint::SignedTransparencyCheckpoint;
use super::checkpoint_parse::parse_signed_transparency_checkpoint_value;
use super::frame::digest_from_hex;
use super::json_read::{expect_exact_object, read_hash, read_non_negative_u64, read_string};
use super::leaf::MAX_TRANSPARENCY_SAFE_INT;
use super::leaf_validate::safe_u64_to_f64;
use super::{MAX_CONSISTENCY_PROOF_LEN, MAX_INCLUSION_PATH_LEN};
use crate::canonical::{CanonicalJson, CanonicalObject, parse_canonical_json_within};
use crate::keying::limits::MAX_KEYING_ARTIFACT_VALUES;
use crate::keying::{Draft, KeyingResult, KeyingVerificationCode, canonical_text, refuse};

/// Hard cap on distinct log proof bundles carried in one `transparencyProof`
/// envelope or `knownCheckpoints` request map.
pub const MAX_ENVELOPE_LOGS: usize = 64;

/// Hard cap on deduplicated inclusion proofs carried in one `LogProofBundle`.
pub const MAX_ENVELOPE_INCLUSIONS: usize = 1_024;

const MAX_ENVELOPE_JSON_VALUES: usize = 65_536;

const ENVELOPE_LABEL: &str = "transparency proof envelope";
const BUNDLE_LABEL: &str = "transparency log proof bundle";
const INCLUSION_LABEL: &str = "transparency inclusion proof entry";
const KNOWN_ENTRY_LABEL: &str = "known transparency checkpoint";

const ENVELOPE_KEYS: [&str; 1] = ["logs"];
const BUNDLE_KEYS: [&str; 7] = [
    "clientConsistencyProof",
    "clientWitnessConsistencyProof",
    "currentCheckpoint",
    "inclusions",
    "logId",
    "witnessConsistencyProof",
    "witnessedCheckpoint",
];
const INCLUSION_KEYS: [&str; 3] = ["auditPath", "leafHash", "leafIndex"];
const KNOWN_ENTRY_KEYS: [&str; 2] = ["seenTreeSize", "witnessedTreeSize"];

/// Per-`logId` known checkpoint sizes sent by clients in `knownCheckpoints`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KnownLogCheckpoint {
    /// Schema-less C2SP log origin (`transparency.tearleads.com/v1/...`).
    pub log_id: String,
    /// Client's captured `latest_seen_checkpoint.treeSize` (`0` if unpinned).
    pub seen_tree_size: u64,
    /// Client's captured `latest_witnessed_checkpoint.treeSize` (`0` if unwitnessed).
    pub witnessed_tree_size: u64,
}

impl KnownLogCheckpoint {
    /// Validates origin format, safe-integer bounds, and
    /// `witnessed_tree_size <= seen_tree_size`.
    ///
    /// # Errors
    ///
    /// Refuses with `invalid_shape` on malformed origin or bounds.
    pub fn validate(&self) -> KeyingResult<()> {
        validate_c2sp_origin(&self.log_id)?;
        if self.seen_tree_size > MAX_TRANSPARENCY_SAFE_INT
            || self.witnessed_tree_size > MAX_TRANSPARENCY_SAFE_INT
        {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "known transparency checkpoint treeSize exceeds safe integer bound",
            );
        }
        if self.witnessed_tree_size > self.seen_tree_size {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "known transparency checkpoint witnessedTreeSize cannot exceed seenTreeSize",
            );
        }
        Ok(())
    }
}

/// Encodes `known` checkpoints as the canonical JSON `knownCheckpoints` map
/// (`{ "<logId>": { "seenTreeSize": ..., "witnessedTreeSize": ... } }`).
///
/// # Errors
///
/// Refuses with `invalid_shape` or `duplicate_entry` on invalid or duplicate entries.
pub fn encode_known_checkpoints_json(known: &[KnownLogCheckpoint]) -> KeyingResult<String> {
    if known.len() > MAX_ENVELOPE_LOGS {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "knownCheckpoints exceeds maximum log count of 64",
        );
    }
    let mut seen_ids = BTreeSet::new();
    let mut entries = Vec::with_capacity(known.len());
    for entry in known {
        entry.validate()?;
        if !seen_ids.insert(entry.log_id.as_str()) {
            return refuse(
                KeyingVerificationCode::DuplicateEntry,
                "knownCheckpoints contains duplicate logId",
            );
        }
        entries.push((
            Cow::Borrowed(entry.log_id.as_str()),
            Draft::object([
                ("seenTreeSize", safe_u64_to_f64(entry.seen_tree_size).into()),
                (
                    "witnessedTreeSize",
                    safe_u64_to_f64(entry.witnessed_tree_size).into(),
                ),
            ]),
        ));
    }
    canonical_text(Draft::Object(entries))
}

/// Strictly parses a JSON `knownCheckpoints` map into validated entries ordered
/// by `log_id`.
///
/// # Errors
///
/// Refuses with `invalid_shape` if malformed or over the 64-log cap.
pub fn parse_known_checkpoints_json(json: &str) -> KeyingResult<Vec<KnownLogCheckpoint>> {
    let value = parse_canonical_json_within(json, MAX_KEYING_ARTIFACT_VALUES)?;
    let CanonicalJson::Object(record) = &value else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "knownCheckpoints must be a JSON object",
        );
    };
    if record.entries().len() > MAX_ENVELOPE_LOGS {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "knownCheckpoints exceeds maximum log count of 64",
        );
    }
    let mut out = Vec::with_capacity(record.entries().len());
    for (log_id, entry_val) in record.entries() {
        let entry_obj = expect_exact_object(entry_val, &KNOWN_ENTRY_KEYS, KNOWN_ENTRY_LABEL)?;
        let item = KnownLogCheckpoint {
            log_id: log_id.as_ref().to_owned(),
            seen_tree_size: read_non_negative_u64(entry_obj, "seenTreeSize", KNOWN_ENTRY_LABEL)?,
            witnessed_tree_size: read_non_negative_u64(
                entry_obj,
                "witnessedTreeSize",
                KNOWN_ENTRY_LABEL,
            )?,
        };
        item.validate()?;
        out.push(item);
    }
    out.sort_by(|left, right| left.log_id.cmp(&right.log_id));
    Ok(out)
}

/// One deduplicated RFC 6962 / RFC 9162 inclusion proof entry inside a
/// [`LogProofBundle`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransparencyInclusionProofEntry {
    /// 64-character lowercase hex RFC 6962 leaf hash (`SHA-256(0x00 || frame)`).
    pub leaf_hash: String,
    /// Zero-based index of the leaf in the log.
    pub leaf_index: u64,
    /// Ordered audit path sibling hashes (64-character lowercase hex, `<= 64`).
    pub audit_path: Vec<String>,
}

/// Per-`logId` proof bundle inside a unified multi-log Gate 3
/// [`TransparencyProofEnvelope`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LogProofBundle {
    /// Authoritative `logId` for every leaf proven by this bundle.
    pub log_id: String,
    /// Log-signed checkpoint covering all returned leaves from this log.
    pub current_checkpoint: SignedTransparencyCheckpoint,
    /// Latest witness-cosigned checkpoint from this log.
    pub witnessed_checkpoint: SignedTransparencyCheckpoint,
    /// RFC 9162 consistency proof `witnessedCheckpoint -> currentCheckpoint`.
    pub witness_consistency_proof: Vec<String>,
    /// RFC 9162 consistency proof `expectedSeenPin -> currentCheckpoint`
    /// (or `genesisAnchor -> currentCheckpoint` when unpinned on a non-empty genesis).
    pub client_consistency_proof: Vec<String>,
    /// RFC 9162 consistency proof `expectedWitnessPin -> witnessedCheckpoint`
    /// (or `genesisAnchor -> witnessedCheckpoint` when unpinned on a non-empty genesis).
    pub client_witness_consistency_proof: Vec<String>,
    /// Deduplicated RFC 9162 inclusion proofs keyed by `leaf_hash`.
    pub inclusions: Vec<TransparencyInclusionProofEntry>,
}

/// Unified multi-log Gate 3 `transparencyProof` response envelope.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransparencyProofEnvelope {
    /// Distinct per-`logId` proof bundles (`<= 64`).
    pub logs: Vec<LogProofBundle>,
}

fn read_hex_hash_array(
    record: &CanonicalObject<'_>,
    key: &str,
    max_len: usize,
    label: &str,
) -> KeyingResult<Vec<String>> {
    let Some(CanonicalJson::Array(items)) = record.get(key) else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{label}.{key} must be an array"),
        );
    };
    if items.len() > max_len {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{label}.{key} exceeds maximum length of {max_len}"),
        );
    }
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let CanonicalJson::String(text) = item else {
            return refuse(
                KeyingVerificationCode::HashMismatch,
                format!("{label}.{key} entries must be 64-character lowercase hex hashes"),
            );
        };
        if digest_from_hex(text).is_none() {
            return refuse(
                KeyingVerificationCode::HashMismatch,
                format!("{label}.{key} entries must be 64-character lowercase hex hashes"),
            );
        }
        out.push(text.as_ref().to_owned());
    }
    Ok(out)
}

fn parse_inclusion_entry(
    value: &CanonicalJson<'_>,
) -> KeyingResult<TransparencyInclusionProofEntry> {
    let rec = expect_exact_object(value, &INCLUSION_KEYS, INCLUSION_LABEL)?;
    Ok(TransparencyInclusionProofEntry {
        leaf_hash: read_hash(rec, "leafHash", INCLUSION_LABEL)?,
        leaf_index: read_non_negative_u64(rec, "leafIndex", INCLUSION_LABEL)?,
        audit_path: read_hex_hash_array(rec, "auditPath", MAX_INCLUSION_PATH_LEN, INCLUSION_LABEL)?,
    })
}

fn parse_log_proof_bundle_value(value: &CanonicalJson<'_>) -> KeyingResult<LogProofBundle> {
    let rec = expect_exact_object(value, &BUNDLE_KEYS, BUNDLE_LABEL)?;
    let log_id = read_string(rec, "logId", BUNDLE_LABEL)?;
    validate_c2sp_origin(&log_id)?;
    let Some(current_val) = rec.get("currentCheckpoint") else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "transparency log proof bundle.currentCheckpoint is required",
        );
    };
    let Some(witnessed_val) = rec.get("witnessedCheckpoint") else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "transparency log proof bundle.witnessedCheckpoint is required",
        );
    };
    let current_checkpoint = parse_signed_transparency_checkpoint_value(current_val)?;
    let witnessed_checkpoint = parse_signed_transparency_checkpoint_value(witnessed_val)?;
    let witness_consistency_proof = read_hex_hash_array(
        rec,
        "witnessConsistencyProof",
        MAX_CONSISTENCY_PROOF_LEN,
        BUNDLE_LABEL,
    )?;
    let client_consistency_proof = read_hex_hash_array(
        rec,
        "clientConsistencyProof",
        MAX_CONSISTENCY_PROOF_LEN,
        BUNDLE_LABEL,
    )?;
    let client_witness_consistency_proof = read_hex_hash_array(
        rec,
        "clientWitnessConsistencyProof",
        MAX_CONSISTENCY_PROOF_LEN,
        BUNDLE_LABEL,
    )?;
    let Some(CanonicalJson::Array(raw_inclusions)) = rec.get("inclusions") else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "transparency log proof bundle.inclusions must be an array",
        );
    };
    if raw_inclusions.len() > MAX_ENVELOPE_INCLUSIONS {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "transparency log proof bundle.inclusions exceeds maximum cap",
        );
    }
    let mut inclusions = Vec::with_capacity(raw_inclusions.len());
    for item in raw_inclusions {
        inclusions.push(parse_inclusion_entry(item)?);
    }
    Ok(LogProofBundle {
        log_id,
        current_checkpoint,
        witnessed_checkpoint,
        witness_consistency_proof,
        client_consistency_proof,
        client_witness_consistency_proof,
        inclusions,
    })
}

/// Strictly parses a unified multi-log Gate 3 [`TransparencyProofEnvelope`]
/// from JSON.
///
/// # Errors
///
/// Refuses with `invalid_shape`, `invalid_domain`, `hash_mismatch`, or
/// `signature_mismatch`.
pub fn parse_transparency_proof_envelope(json: &str) -> KeyingResult<TransparencyProofEnvelope> {
    let value = parse_canonical_json_within(json, MAX_ENVELOPE_JSON_VALUES)?;
    parse_transparency_proof_envelope_value(&value)
}

pub(crate) fn parse_transparency_proof_envelope_value(
    value: &CanonicalJson<'_>,
) -> KeyingResult<TransparencyProofEnvelope> {
    let rec = expect_exact_object(value, &ENVELOPE_KEYS, ENVELOPE_LABEL)?;
    let Some(CanonicalJson::Array(items)) = rec.get("logs") else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "transparency proof envelope.logs must be an array",
        );
    };
    if items.len() > MAX_ENVELOPE_LOGS {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "transparency proof envelope.logs exceeds maximum log count of 64",
        );
    }
    let mut logs = Vec::with_capacity(items.len());
    for item in items {
        logs.push(parse_log_proof_bundle_value(item)?);
    }
    Ok(TransparencyProofEnvelope { logs })
}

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
            inclusions.push(Draft::object([
                ("auditPath", draft_hash_array(&entry.audit_path)),
                ("leafHash", entry.leaf_hash.as_str().into()),
                ("leafIndex", safe_u64_to_f64(entry.leaf_index).into()),
            ]));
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
