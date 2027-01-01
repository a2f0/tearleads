//! Wire data types and strict canonical-JSON parser/encoder for the unified
//! multi-log Gate 3 `transparencyProof` response envelope and outbound
//! `knownCheckpoints` request map (`#3771`).

use std::borrow::Cow;
use std::collections::BTreeSet;

use super::c2sp::validate_c2sp_origin;
use super::checkpoint::SignedTransparencyCheckpoint;
use super::checkpoint_parse::parse_signed_transparency_checkpoint_value;
use super::json_read::{Fields, invalid_shape};
use super::leaf::{MAX_TRANSPARENCY_SAFE_INT, TransparencyLeaf, TransparencyLeafKind};
use super::leaf_parse::parse_transparency_leaf;
use super::leaf_validate::safe_u64_to_f64;
use super::{MAX_CONSISTENCY_PROOF_LEN, MAX_INCLUSION_PATH_LEN};
use crate::canonical::{CanonicalJson, StringMap, parse_canonical_json_within, sort_stable_by};
use crate::encode_lower_hex;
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
const MAX_CANONICAL_LEAF_JSON_BYTES: usize = 4_096;
const INCLUSION_REQUIRED_KEYS: [&str; 3] = ["auditPath", "leafHash", "leafIndex"];
const INCLUSION_ALLOWED_KEYS: [&str; 4] =
    ["auditPath", "canonicalLeafJson", "leafHash", "leafIndex"];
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
        let sizes = Fields::exact(entry_val, &KNOWN_ENTRY_KEYS, KNOWN_ENTRY_LABEL)?;
        let item = KnownLogCheckpoint {
            log_id: log_id.as_ref().to_owned(),
            seen_tree_size: sizes.count("seenTreeSize")?,
            witnessed_tree_size: sizes.count("witnessedTreeSize")?,
        };
        item.validate()?;
        out.push(item);
    }
    sort_stable_by(&mut out, |left, right| left.log_id.cmp(&right.log_id));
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
    /// Optional canonical UTF-8 JSON preimage of the logged `v1` leaf payload.
    /// Callers MUST verify hash binding via [`Self::verified_leaf`] before
    /// reading any field.
    pub canonical_leaf_json: Option<String>,
}

impl TransparencyInclusionProofEntry {
    /// Parses `canonical_leaf_json` (if present), validates all leaf invariants,
    /// and verifies `RFC6962LeafHash(canonical_frame(leaf)) == self.leaf_hash`.
    ///
    /// # Errors
    ///
    /// Refuses with `hash_mismatch` if the preimage does not hash to `leaf_hash`,
    /// or `invalid_shape`/`invalid_domain`/`object_mismatch` if malformed.
    pub fn verified_leaf(&self) -> KeyingResult<Option<TransparencyLeaf>> {
        let Some(raw) = &self.canonical_leaf_json else {
            return Ok(None);
        };
        let leaf = parse_transparency_leaf(raw)?;
        let recomputed = encode_lower_hex(&leaf.leaf_hash()?);
        if recomputed != self.leaf_hash {
            return refuse(
                KeyingVerificationCode::HashMismatch,
                "transparency inclusion canonicalLeafJson hash does not match leafHash",
            );
        }
        Ok(Some(leaf))
    }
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

/// Pre-verified canonical leaf index built once per
/// [`TransparencyProofEnvelope`] so callers resolve `prev_hash` hints and
/// compact obligations in `O(N log N)` total time without re-parsing or
/// re-hashing carried `canonicalLeafJson` entries on every lookup.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedEnvelopeLeafIndex {
    entries: Vec<(String, String, TransparencyLeaf)>,
    prev_hash_by_key: StringMap<Option<String>>,
}

fn prev_hash_lookup_key(kind: TransparencyLeafKind, commitment_hash: &str) -> String {
    let mut key = String::with_capacity(kind.as_str().len() + 1 + commitment_hash.len());
    key.push_str(kind.as_str());
    key.push('\0');
    key.push_str(commitment_hash);
    key
}

impl VerifiedEnvelopeLeafIndex {
    /// Returns every `(log_id, leaf_hash, verified_leaf)` entry carried by the
    /// envelope.
    #[must_use]
    pub fn entries(&self) -> &[(String, String, TransparencyLeaf)] {
        &self.entries
    }

    /// Looks up `prev_hash` for a verified carried leaf matching
    /// `(expected_kind, commitment_hash)` in `O(log N)` time.
    #[must_use]
    pub fn prev_hash_for(
        &self,
        expected_kind: TransparencyLeafKind,
        commitment_hash: &str,
    ) -> Option<Option<&str>> {
        let key = prev_hash_lookup_key(expected_kind, commitment_hash);
        self.prev_hash_by_key.get(&key).map(Option::as_deref)
    }
}

impl TransparencyProofEnvelope {
    /// Parses and cryptographically verifies every carried `canonicalLeafJson`
    /// entry in the envelope once, returning an indexed lookup table.
    ///
    /// # Errors
    ///
    /// Refuses with `hash_mismatch` or shape error when any carried
    /// `canonicalLeafJson` disagrees with its `leafHash` or fails parsing.
    pub fn verify_canonical_leaves(&self) -> KeyingResult<VerifiedEnvelopeLeafIndex> {
        let mut entries = Vec::new();
        let mut prev_hash_by_key = StringMap::new();
        for bundle in &self.logs {
            for entry in &bundle.inclusions {
                if let Some(leaf) = entry.verified_leaf()? {
                    let key = prev_hash_lookup_key(leaf.kind(), leaf.commitment_hash());
                    if !prev_hash_by_key.contains_key(&key) {
                        let _ = prev_hash_by_key.insert(key, leaf.prev_hash().map(str::to_owned));
                    }
                    entries.push((bundle.log_id.clone(), entry.leaf_hash.clone(), leaf));
                }
            }
        }
        Ok(VerifiedEnvelopeLeafIndex {
            entries,
            prev_hash_by_key,
        })
    }
}

fn parse_inclusion_entry(
    value: &CanonicalJson<'_>,
) -> KeyingResult<TransparencyInclusionProofEntry> {
    let entry = Fields::of(value, INCLUSION_LABEL)?;
    if !entry.has_all(&INCLUSION_REQUIRED_KEYS) || !entry.has_only(&INCLUSION_ALLOWED_KEYS) {
        return Err(invalid_shape(format!(
            "{INCLUSION_LABEL} contains missing or unknown keys"
        )));
    }
    let canonical_leaf_json = match entry.get("canonicalLeafJson") {
        None => None,
        Some(_) => Some(entry.text("canonicalLeafJson")?),
    };
    if canonical_leaf_json
        .as_ref()
        .is_some_and(|json| json.len() > MAX_CANONICAL_LEAF_JSON_BYTES)
    {
        return Err(invalid_shape(
            "transparency inclusion canonicalLeafJson exceeds maximum length",
        ));
    }
    Ok(TransparencyInclusionProofEntry {
        leaf_hash: entry.hash("leafHash")?,
        leaf_index: entry.count("leafIndex")?,
        audit_path: entry.hashes("auditPath", MAX_INCLUSION_PATH_LEN)?,
        canonical_leaf_json,
    })
}

fn parse_log_proof_bundle_value(
    value: &CanonicalJson<'_>,
    max_inclusions_per_log: usize,
) -> KeyingResult<LogProofBundle> {
    let bundle = Fields::exact(value, &BUNDLE_KEYS, BUNDLE_LABEL)?;
    let log_id = bundle.text("logId")?;
    validate_c2sp_origin(&log_id)?;
    let current_val = bundle.required("currentCheckpoint")?;
    let witnessed_val = bundle.required("witnessedCheckpoint")?;
    let current_checkpoint = parse_signed_transparency_checkpoint_value(current_val)?;
    let witnessed_checkpoint = parse_signed_transparency_checkpoint_value(witnessed_val)?;
    let consistency = |key| bundle.hashes(key, MAX_CONSISTENCY_PROOF_LEN);
    let witness_consistency_proof = consistency("witnessConsistencyProof")?;
    let client_consistency_proof = consistency("clientConsistencyProof")?;
    let client_witness_consistency_proof = consistency("clientWitnessConsistencyProof")?;
    let inclusions = bundle
        .items("inclusions", max_inclusions_per_log, format_args!("cap"))?
        .iter()
        .map(parse_inclusion_entry)
        .collect::<KeyingResult<Vec<_>>>()?;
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

/// Strictly parses a unified multi-log Gate 3 [`TransparencyProofEnvelope`].
///
/// # Errors
/// Refuses with `invalid_shape`, `invalid_domain`, `hash_mismatch`, or `signature_mismatch`.
pub fn parse_transparency_proof_envelope(json: &str) -> KeyingResult<TransparencyProofEnvelope> {
    let value = parse_canonical_json_within(json, MAX_ENVELOPE_JSON_VALUES)?;
    parse_transparency_proof_envelope_value(&value)
}

pub(crate) fn parse_transparency_proof_envelope_value(
    value: &CanonicalJson<'_>,
) -> KeyingResult<TransparencyProofEnvelope> {
    parse_transparency_proof_envelope_value_with_cap(value, MAX_ENVELOPE_INCLUSIONS)
}

pub(crate) fn parse_transparency_proof_envelope_value_with_cap(
    value: &CanonicalJson<'_>,
    max_inclusions_per_log: usize,
) -> KeyingResult<TransparencyProofEnvelope> {
    let envelope = Fields::exact(value, &ENVELOPE_KEYS, ENVELOPE_LABEL)?;
    let limit = format_args!("log count of {MAX_ENVELOPE_LOGS}");
    let logs = envelope
        .items("logs", MAX_ENVELOPE_LOGS, limit)?
        .iter()
        .map(|item| parse_log_proof_bundle_value(item, max_inclusions_per_log))
        .collect::<KeyingResult<Vec<_>>>()?;
    Ok(TransparencyProofEnvelope { logs })
}
