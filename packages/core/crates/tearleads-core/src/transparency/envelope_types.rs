//! Domain types for unified multi-log Gate 3 proof envelope verification.

use std::collections::BTreeMap;

use super::c2sp::{C2spCheckpointNote, validate_c2sp_origin};
use super::checkpoint::{SignedTransparencyCheckpoint, check_checkpoint_pair_equivocation};
use super::frame::{digest_from_hex, rfc6962_empty_tree_hash};
use super::freshness::{TransparencyFreshnessStatus, UnwitnessedCheckpointQueue};
use super::leaf::MAX_TRANSPARENCY_SAFE_INT;
use super::manifest::{GenesisSnapshotAnchor, TrustedTransparencyLog};
use super::verify::rfc6962_verify_consistency;
use super::witness::VerifiedWitnessQuorum;
use super::{
    Checkpoint, ConsistencyProof, Digest, MAX_CONSISTENCY_PROOF_LEN, Refusal, RefusalCode,
};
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

pub(super) fn verify_checkpoint_pair_consistency_digests(
    trusted_log: &TrustedTransparencyLog,
    previous: &C2spCheckpointNote,
    current: &C2spCheckpointNote,
    node_hashes: &[Digest],
) -> KeyingResult<()> {
    if previous.origin != trusted_log.log_id || current.origin != trusted_log.log_id {
        return refuse(
            KeyingVerificationCode::ObjectMismatch,
            "consistency proof checkpoint origin does not match pinned trusted log",
        );
    }
    check_checkpoint_pair_equivocation(previous, current)?;
    if previous.tree_size > current.tree_size {
        return refuse(
            KeyingVerificationCode::Rollback,
            "transparency checkpoint regressed below pinned treeSize",
        );
    }
    let prev_cp = Checkpoint {
        log_id: &previous.origin,
        tree_size: previous.tree_size,
        root_hash: previous.log_root,
    };
    let curr_cp = Checkpoint {
        log_id: &current.origin,
        tree_size: current.tree_size,
        root_hash: current.log_root,
    };
    let proof = ConsistencyProof {
        previous_tree_size: previous.tree_size,
        tree_size: current.tree_size,
        node_hashes,
    };
    rfc6962_verify_consistency(&prev_cp, &curr_cp, &proof).map_err(map_tree_refusal)
}

/// Verifies directional RFC 6962 consistency (`previous -> current`) and exact
/// equal-`treeSize` `(logRoot, mapRoot)` equality for two checkpoint notes on
/// `trusted_log`.
///
/// # Errors
///
/// Refuses with `object_mismatch`, `equivocation`, `rollback`,
/// `invalid_shape`, `missing_dependency`, or `hash_mismatch`.
pub fn verify_checkpoint_pair_consistency(
    trusted_log: &TrustedTransparencyLog,
    previous: &C2spCheckpointNote,
    current: &C2spCheckpointNote,
    consistency_proof_hex: &[String],
) -> KeyingResult<()> {
    let node_hashes = parse_digest_slice(
        consistency_proof_hex,
        MAX_CONSISTENCY_PROOF_LEN,
        "transparency consistency proof",
    )?;
    verify_checkpoint_pair_consistency_digests(trusted_log, previous, current, &node_hashes)
}

/// Verifies a bridge RFC 6962 consistency proof between `min(a, b)` and
/// `max(a, b)` (checking exact `(logRoot, mapRoot)` equality when equal-size),
/// used to reconcile a concurrent durable pin advance without overwriting pins
/// solely from `requestPin -> response`.
///
/// # Errors
///
/// Refuses with `object_mismatch`, `equivocation`, `invalid_shape`,
/// `missing_dependency`, or `hash_mismatch`.
pub fn verify_bridge_consistency(
    trusted_log: &TrustedTransparencyLog,
    a: &C2spCheckpointNote,
    b: &C2spCheckpointNote,
    consistency_proof_hex: &[String],
) -> KeyingResult<()> {
    let (older, newer) = if a.tree_size <= b.tree_size {
        (a, b)
    } else {
        (b, a)
    };
    verify_checkpoint_pair_consistency(trusted_log, older, newer, consistency_proof_hex)
}

/// Verifies RFC 6962 consistency from a pinned `GenesisSnapshotAnchor` to
/// `target_note` comparing ONLY `logRoot` at `genesisTreeSize` (genesis anchors
/// do not commit a `mapRoot`, so Option A+/B checkpoints at `genesisTreeSize`
/// with `mapRoot: Some` are valid).
fn verify_genesis_consistency_digests(
    trusted_log: &TrustedTransparencyLog,
    genesis: &GenesisSnapshotAnchor,
    target_note: &C2spCheckpointNote,
    node_hashes: &[Digest],
) -> KeyingResult<()> {
    let genesis_root = digest_from_hex(&genesis.log_root).ok_or_else(|| {
        KeyingRefusal::verification(
            KeyingVerificationCode::HashMismatch,
            "genesisSnapshotAnchor.logRoot must be 64-character lowercase hex",
        )
    })?;
    let prev_cp = Checkpoint {
        log_id: &trusted_log.log_id,
        tree_size: genesis.tree_size,
        root_hash: genesis_root,
    };
    let curr_cp = Checkpoint {
        log_id: &target_note.origin,
        tree_size: target_note.tree_size,
        root_hash: target_note.log_root,
    };
    let proof = ConsistencyProof {
        previous_tree_size: genesis.tree_size,
        tree_size: target_note.tree_size,
        node_hashes,
    };
    rfc6962_verify_consistency(&prev_cp, &curr_cp, &proof).map_err(map_tree_refusal)
}

pub(super) fn check_floor_consistency_digests(
    trusted_log: &TrustedTransparencyLog,
    expected_pin: Option<&C2spCheckpointNote>,
    target_note: &C2spCheckpointNote,
    node_hashes: &[Digest],
) -> KeyingResult<()> {
    if let Some(pin) = expected_pin {
        if pin.tree_size > 0 {
            return verify_checkpoint_pair_consistency_digests(
                trusted_log,
                pin,
                target_note,
                node_hashes,
            );
        }
    } else if trusted_log.genesis_anchor.tree_size > 0 {
        return verify_genesis_consistency_digests(
            trusted_log,
            &trusted_log.genesis_anchor,
            target_note,
            node_hashes,
        );
    }
    if !node_hashes.is_empty() {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "transparency consistency proof from empty tree must be empty",
        );
    }
    Ok(())
}
