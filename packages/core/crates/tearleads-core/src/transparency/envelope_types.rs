//! Domain types for unified multi-log Gate 3 proof envelope verification.

use std::collections::{BTreeMap, BTreeSet};

use super::c2sp::{C2spCheckpointNote, validate_c2sp_origin};
use super::checkpoint::{SignedTransparencyCheckpoint, check_checkpoint_pair_equivocation};
use super::envelope_parse::{
    LogProofBundle, MAX_ENVELOPE_INCLUSIONS, MAX_ENVELOPE_LOGS, TransparencyInclusionProofEntry,
    TransparencyProofEnvelope,
};
use super::frame::{digest_from_hex, rfc6962_empty_tree_hash};
use super::freshness::{TransparencyFreshnessStatus, UnwitnessedCheckpointQueue};
use super::leaf::{MAX_TRANSPARENCY_SAFE_INT, TransparencyLeaf};
use super::manifest::{GenesisSnapshotAnchor, TransparencyTrustManifest, TrustedTransparencyLog};
use super::witness::VerifiedWitnessQuorum;
use super::{Digest, MAX_INCLUSION_PATH_LEN, Refusal, RefusalCode};
use crate::keying::{KeyingRefusal, KeyingResult, KeyingVerificationCode, refuse};

/// Compact `(treeSize, logRoot, mapRoot)` anchor for a pinned checkpoint or
/// genesis snapshot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransparencyPinAnchor {
    /// Committed tree size (`<= MAX_TRANSPARENCY_SAFE_INT`).
    pub tree_size: u64,
    /// 64-character lowercase hex RFC 6962 tree root.
    pub log_root: String,
    /// Optional 64-character lowercase hex Option A+/B verifiable map root.
    pub map_root: Option<String>,
}

impl TransparencyPinAnchor {
    /// Builds an anchor from a verified [`SignedTransparencyCheckpoint`].
    #[must_use]
    pub fn from_checkpoint(checkpoint: &SignedTransparencyCheckpoint) -> Self {
        Self {
            tree_size: checkpoint.unsigned.tree_size,
            log_root: checkpoint.unsigned.log_root.clone(),
            map_root: checkpoint.unsigned.map_root.clone(),
        }
    }

    /// Builds an anchor from a pinned [`GenesisSnapshotAnchor`].
    #[must_use]
    pub fn from_genesis(genesis: &GenesisSnapshotAnchor) -> Self {
        Self {
            tree_size: genesis.tree_size,
            log_root: genesis.log_root.clone(),
            map_root: None,
        }
    }

    /// Validates anchor bounds and hashes and converts to a [`C2spCheckpointNote`].
    ///
    /// # Errors
    ///
    /// Refuses with `invalid_shape` or `hash_mismatch`.
    pub fn to_note(&self, log_id: &str) -> KeyingResult<C2spCheckpointNote> {
        validate_c2sp_origin(log_id)?;
        if self.tree_size > MAX_TRANSPARENCY_SAFE_INT {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "transparency pin anchor treeSize exceeds safe integer bound",
            );
        }
        let log_root = digest_from_hex(&self.log_root).ok_or_else(|| {
            KeyingRefusal::verification(
                KeyingVerificationCode::HashMismatch,
                "transparency pin anchor logRoot must be 64-character lowercase hex",
            )
        })?;
        if self.tree_size == 0 && log_root != rfc6962_empty_tree_hash() {
            return refuse(
                KeyingVerificationCode::HashMismatch,
                "empty transparency pin anchor logRoot must equal RFC 6962 empty tree hash",
            );
        }
        let map_root = match self.map_root.as_deref() {
            Some(hex) => Some(digest_from_hex(hex).ok_or_else(|| {
                KeyingRefusal::verification(
                    KeyingVerificationCode::HashMismatch,
                    "transparency pin anchor mapRoot must be 64-character lowercase hex",
                )
            })?),
            None => None,
        };
        Ok(C2spCheckpointNote {
            origin: log_id.to_owned(),
            tree_size: self.tree_size,
            log_root,
            map_root,
        })
    }
}

/// Client's captured per-`logId` dual-pin state and unwitnessed suffix queue
/// before verifying a server proof bundle.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ExpectedLogPinAnchor {
    /// Captured `latest_seen_checkpoint` anchor (`None` if unpinned).
    pub seen: Option<TransparencyPinAnchor>,
    /// Captured `latest_witnessed_checkpoint` anchor (`None` if unwitnessed).
    pub witnessed: Option<TransparencyPinAnchor>,
    /// Durable `unwitnessed_checkpoints` queue captured alongside the pins.
    pub unwitnessed_queue: UnwitnessedCheckpointQueue,
}

/// Caller policy controlling strictness of inclusion target and freshness.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct TransparencyVerificationPolicy {
    /// When `true` (e.g. `.tlproof` export), every required leaf MUST prove
    /// inclusion directly in `witnessedCheckpoint` (zero unwitnessed-suffix
    /// risk). When `false`, inclusion is verified in `currentCheckpoint`.
    pub require_witnessed_inclusion: bool,
    /// When `false` (default for online key-seeding reads), witness lag past
    /// `MAX_CHECKPOINT_AGE_SECONDS` (24h) fails closed.
    pub allow_expired_freshness: bool,
}

impl TransparencyVerificationPolicy {
    /// Strict `.tlproof`-style policy requiring direct inclusion in
    /// `witnessedCheckpoint` and fresh/degraded (`<= 24h`) witness lag.
    #[must_use]
    pub const fn strict_witnessed() -> Self {
        Self {
            require_witnessed_inclusion: true,
            allow_expired_freshness: false,
        }
    }
}

/// Verified inclusion position of one required [`TransparencyLeaf`].
///
/// The `(log_id, tree_size, leaf_index)` triple matches the columns reserved in
/// `document_verified_attribution` (`#4643` Phase 1).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedLeafInclusion {
    /// Authoritative `logId` proving this leaf.
    pub log_id: String,
    /// 64-character lowercase hex RFC 6962 leaf hash.
    pub leaf_hash: String,
    /// Verified checkpoint `treeSize` against which inclusion was proven.
    pub tree_size: u64,
    /// Zero-based leaf index in that tree.
    pub leaf_index: u64,
    /// Whether `leaf_index < witnessedCheckpoint.treeSize`.
    pub included_in_witnessed: bool,
}

/// Output of verifying one [`LogProofBundle`] against a pinned
/// [`TrustedTransparencyLog`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedLogProofBundle {
    /// Pinned `logId`.
    pub log_id: String,
    /// Verified `currentCheckpoint` (with unverified wire cosignatures stripped).
    pub current_checkpoint: SignedTransparencyCheckpoint,
    /// Verified `witnessedCheckpoint` (retaining ONLY verified pinned witness
    /// cosignatures from `verified_quorum`).
    pub witnessed_checkpoint: SignedTransparencyCheckpoint,
    /// Cryptographically verified witness quorum bound to `witnessed_checkpoint`.
    pub verified_quorum: VerifiedWitnessQuorum,
    /// Dual-timer freshness outcome (`Fresh`, `Degraded`, or `Expired`).
    pub freshness: TransparencyFreshnessStatus,
    /// Projected bounded unwitnessed queue after observing
    /// `(current_checkpoint, witnessed_checkpoint)` at `now_unix_seconds`.
    pub projected_unwitnessed_queue: UnwitnessedCheckpointQueue,
    /// Verified inclusion coordinates for the required leaves on this log.
    pub verified_leaves: Vec<VerifiedLeafInclusion>,
}

/// Output of verifying a unified multi-log [`TransparencyProofEnvelope`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedTransparencyProofEnvelope {
    /// Verified per-`logId` bundles keyed by `logId`.
    pub bundles: BTreeMap<String, VerifiedLogProofBundle>,
    /// Verified inclusion coordinates in the exact order of `required_leaves`.
    pub verified_leaves: Vec<VerifiedLeafInclusion>,
}

/// Typed classification of a proof-envelope failure so engine callers can
/// record durable `security_incidents` strictly on proven security violations
/// (equivocation, rollback, or failed consistency proofs) without string
/// matching.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransparencyProofFailureKind {
    /// Equal-`treeSize` `logRoot` or `mapRoot` conflict.
    Equivocation,
    /// Candidate checkpoint regressed below pinned `treeSize`.
    Rollback,
    /// An RFC 9162 consistency proof failed to bind two checkpoints.
    ConsistencyFailed,
    /// Any other structural, signature, quorum, inclusion, or freshness refusal.
    Other,
}

/// Structured error returned by [`super::envelope::verify_transparency_proof_envelope_detailed`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransparencyProofError {
    /// Offending `logId`, when the failure is attributable to a specific log.
    pub log_id: Option<String>,
    /// Typed failure category.
    pub kind: TransparencyProofFailureKind,
    /// Underlying keying verification refusal.
    pub refusal: KeyingRefusal,
}

impl TransparencyProofError {
    pub(super) fn new(
        log_id: Option<String>,
        kind: TransparencyProofFailureKind,
        refusal: KeyingRefusal,
    ) -> Self {
        Self {
            log_id,
            kind,
            refusal,
        }
    }

    /// Classifies `refusal` directly when not coming from a consistency stage.
    pub(super) fn from_refusal(log_id: Option<String>, refusal: KeyingRefusal) -> Self {
        let kind = match refusal.kind {
            crate::keying::KeyingRefusalKind::Verification(
                KeyingVerificationCode::Equivocation,
            ) => TransparencyProofFailureKind::Equivocation,
            crate::keying::KeyingRefusalKind::Verification(KeyingVerificationCode::Rollback) => {
                TransparencyProofFailureKind::Rollback
            }
            _ => TransparencyProofFailureKind::Other,
        };
        Self::new(log_id, kind, refusal)
    }

    /// Classifies a failure originating from cryptographic RFC 9162 consistency
    /// verification (after syntactic proof-hash parsing succeeded): only
    /// `Equivocation`, `Rollback`, and root `HashMismatch` are proven security
    /// violations; missing/truncated/extra-node shapes map to `Other`.
    pub(super) fn from_consistency_refusal(log_id: String, refusal: KeyingRefusal) -> Self {
        let kind = match refusal.kind {
            crate::keying::KeyingRefusalKind::Verification(
                KeyingVerificationCode::Equivocation,
            ) => TransparencyProofFailureKind::Equivocation,
            crate::keying::KeyingRefusalKind::Verification(KeyingVerificationCode::Rollback) => {
                TransparencyProofFailureKind::Rollback
            }
            crate::keying::KeyingRefusalKind::Verification(
                KeyingVerificationCode::HashMismatch,
            ) => TransparencyProofFailureKind::ConsistencyFailed,
            _ => TransparencyProofFailureKind::Other,
        };
        Self::new(Some(log_id), kind, refusal)
    }

    /// Whether this failure is a proven security violation requiring a durable
    /// `security_incidents` record.
    #[must_use]
    pub const fn is_security_violation(&self) -> bool {
        matches!(
            self.kind,
            TransparencyProofFailureKind::Equivocation
                | TransparencyProofFailureKind::Rollback
                | TransparencyProofFailureKind::ConsistencyFailed
        )
    }
}

impl From<TransparencyProofError> for KeyingRefusal {
    fn from(value: TransparencyProofError) -> Self {
        value.refusal
    }
}

pub(super) fn map_tree_refusal(refusal: Refusal) -> KeyingRefusal {
    let code = match refusal.code {
        RefusalCode::Equivocation => KeyingVerificationCode::Equivocation,
        RefusalCode::HashMismatch => KeyingVerificationCode::HashMismatch,
        RefusalCode::InvalidShape => KeyingVerificationCode::InvalidShape,
        RefusalCode::MissingDependency => KeyingVerificationCode::MissingDependency,
        RefusalCode::ObjectMismatch => KeyingVerificationCode::ObjectMismatch,
        RefusalCode::Rollback => KeyingVerificationCode::Rollback,
    };
    KeyingRefusal::verification(code, refusal.message)
}

pub(super) fn parse_digest_slice(
    hashes: &[String],
    max_len: usize,
    label: &str,
) -> KeyingResult<Vec<Digest>> {
    if hashes.len() > max_len {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{label} exceeds maximum length of {max_len}"),
        );
    }
    let mut out = Vec::with_capacity(hashes.len());
    for hex in hashes {
        let digest = digest_from_hex(hex).ok_or_else(|| {
            KeyingRefusal::verification(
                KeyingVerificationCode::HashMismatch,
                format!("{label} entry must be 64-character lowercase hex"),
            )
        })?;
        out.push(digest);
    }
    Ok(out)
}

pub(super) fn parse_expected_anchors(
    trusted_log: &TrustedTransparencyLog,
    expected: &ExpectedLogPinAnchor,
) -> KeyingResult<(Option<C2spCheckpointNote>, Option<C2spCheckpointNote>)> {
    if expected.seen.is_none() && expected.witnessed.is_some() {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "expected witnessed pin cannot be set without an expected seen pin",
        );
    }
    let seen_note = expected
        .seen
        .as_ref()
        .map(|anchor| anchor.to_note(&trusted_log.log_id))
        .transpose()?;
    let wit_note = expected
        .witnessed
        .as_ref()
        .map(|anchor| anchor.to_note(&trusted_log.log_id))
        .transpose()?;
    let genesis_size = trusted_log.genesis_anchor.tree_size;
    if let Some(seen) = &seen_note {
        if seen.tree_size < genesis_size {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "expected seen pin treeSize is below pinned genesisTreeSize",
            );
        }
        if let Some(wit) = &wit_note {
            if wit.tree_size < genesis_size || wit.tree_size > seen.tree_size {
                return refuse(
                    KeyingVerificationCode::InvalidShape,
                    "expected witnessed pin treeSize is out of valid bounds",
                );
            }
            check_checkpoint_pair_equivocation(seen, wit)?;
        }
    }
    Ok((seen_note, wit_note))
}

pub(super) fn index_inclusions(
    inclusions: &[TransparencyInclusionProofEntry],
) -> KeyingResult<BTreeMap<&str, (u64, Vec<Digest>)>> {
    if inclusions.len() > MAX_ENVELOPE_INCLUSIONS {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "transparency log proof bundle.inclusions exceeds maximum cap",
        );
    }
    let mut map = BTreeMap::new();
    for entry in inclusions {
        if digest_from_hex(&entry.leaf_hash).is_none() {
            return refuse(
                KeyingVerificationCode::HashMismatch,
                "transparency inclusion proof leafHash must be 64-character lowercase hex",
            );
        }
        if entry.leaf_index > MAX_TRANSPARENCY_SAFE_INT {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "transparency inclusion proof leafIndex exceeds safe integer bound",
            );
        }
        let audit_path = parse_digest_slice(
            &entry.audit_path,
            MAX_INCLUSION_PATH_LEN,
            "transparency inclusion auditPath",
        )?;
        if map
            .insert(entry.leaf_hash.as_str(), (entry.leaf_index, audit_path))
            .is_some()
        {
            return refuse(
                KeyingVerificationCode::DuplicateEntry,
                "transparency log proof bundle contains duplicate inclusion leafHash",
            );
        }
    }
    Ok(map)
}

pub(super) struct EnvelopeRouting<'a> {
    pub(super) bundles_by_log: BTreeMap<&'a str, &'a LogProofBundle>,
    pub(super) leaves_by_log: BTreeMap<&'a str, Vec<(usize, &'a TransparencyLeaf)>>,
    pub(super) missing_required_error: Option<TransparencyProofError>,
}

pub(super) fn collect_envelope_routing<'a>(
    manifest: &'a TransparencyTrustManifest,
    envelope: &'a TransparencyProofEnvelope,
    required_leaves: &'a [TransparencyLeaf],
    required_log_ids: &[&str],
) -> Result<EnvelopeRouting<'a>, TransparencyProofError> {
    let top_err = |err| TransparencyProofError::from_refusal(None, err);
    manifest.validate().map_err(top_err)?;
    if envelope.logs.len() > MAX_ENVELOPE_LOGS {
        return Err(top_err(KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "transparency proof envelope.logs exceeds maximum log count of 64",
        )));
    }

    let mut bundles_by_log: BTreeMap<&str, &LogProofBundle> = BTreeMap::new();
    for bundle in &envelope.logs {
        let _ = manifest
            .resolve_trusted_log(&bundle.log_id)
            .map_err(|err| {
                TransparencyProofError::from_refusal(Some(bundle.log_id.clone()), err)
            })?;
        if bundles_by_log
            .insert(bundle.log_id.as_str(), bundle)
            .is_some()
        {
            return Err(TransparencyProofError::from_refusal(
                Some(bundle.log_id.clone()),
                KeyingRefusal::verification(
                    KeyingVerificationCode::DuplicateEntry,
                    "transparency proof envelope contains duplicate logId bundle",
                ),
            ));
        }
    }

    let mut leaves_by_log: BTreeMap<&str, Vec<(usize, &TransparencyLeaf)>> = BTreeMap::new();
    let mut must_present: BTreeSet<&str> = BTreeSet::new();
    for &log_id in required_log_ids {
        let resolved = manifest
            .resolve_trusted_log(log_id)
            .map_err(|err| TransparencyProofError::from_refusal(Some(log_id.to_owned()), err))?;
        let _ = must_present.insert(resolved.log_id.as_str());
    }
    for (idx, leaf) in required_leaves.iter().enumerate() {
        let authoritative = manifest.authoritative_log_for_leaf(leaf).map_err(top_err)?;
        let _ = must_present.insert(authoritative.log_id.as_str());
        leaves_by_log
            .entry(authoritative.log_id.as_str())
            .or_default()
            .push((idx, leaf));
    }

    let missing_required_error = must_present.into_iter().find_map(|required_log_id| {
        (!bundles_by_log.contains_key(required_log_id)).then(|| {
            TransparencyProofError::from_refusal(
                Some(required_log_id.to_owned()),
                KeyingRefusal::verification(
                    KeyingVerificationCode::MissingDependency,
                    "transparency proof envelope is missing a required authoritative logId bundle",
                ),
            )
        })
    });

    Ok(EnvelopeRouting {
        bundles_by_log,
        leaves_by_log,
        missing_required_error,
    })
}
