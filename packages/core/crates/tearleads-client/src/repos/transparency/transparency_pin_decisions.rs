//! Pure dual-pin CAS, equivocation, rollback, and verified-quorum refresh
//! transition state machine for `transparency_log_pins` (`#3771`).

use std::collections::BTreeSet;

use tearleads_core::canonical::{compare_canonical_strings, sort_stable_by};
use tearleads_core::transparency::{
    MAX_TRANSPARENCY_SAFE_INT, MAX_WITNESS_COSIGNATURES, SignedTransparencyCheckpoint,
    UnwitnessedCheckpointQueue, VerifiedWitnessQuorum,
};

use super::transparency_pin_codec::{
    validate_transparency_log_pin_fields, validate_transparency_pin_checkpoint_shapes,
};
use super::transparency_pins::TransparencyLogPin;

/// Compact identity of a verified transparency checkpoint (`treeSize`,
/// `logRoot`, and optional `mapRoot`) used for atomic dual-pin CAS and
/// equal-`treeSize` equivocation detection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransparencyCheckpointFingerprint {
    /// Committed RFC 6962 tree size (`<= MAX_TRANSPARENCY_SAFE_INT`).
    pub tree_size: u64,
    /// 64-character lowercase hex RFC 6962 tree root.
    pub log_root: String,
    /// Optional 64-character lowercase hex Option A+/B verifiable map root.
    pub map_root: Option<String>,
}

impl TransparencyCheckpointFingerprint {
    /// Extracts the `(treeSize, logRoot, mapRoot)` identity from a checkpoint.
    #[must_use]
    pub fn of(checkpoint: &SignedTransparencyCheckpoint) -> Self {
        Self {
            tree_size: checkpoint.unsigned.tree_size,
            log_root: checkpoint.unsigned.log_root.clone(),
            map_root: checkpoint.unsigned.map_root.clone(),
        }
    }

    fn check_equal_size_match(&self, other: &Self, context: &str) -> Result<(), String> {
        if self.tree_size == other.tree_size
            && (self.log_root != other.log_root || self.map_root != other.map_root)
        {
            return Err(format!(
                "{context}: treeSize {} disagrees on logRoot or mapRoot",
                self.tree_size
            ));
        }
        Ok(())
    }
}

/// Durable dual-pin snapshot captured when an online request began, compared
/// atomically against SQLite before advancing `transparency_log_pins`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ExpectedTransparencyPin {
    /// Expected `latest_seen_checkpoint` fingerprint (`None` if unpinned).
    pub seen: Option<TransparencyCheckpointFingerprint>,
    /// Expected `latest_witnessed_checkpoint` fingerprint (`None` if unwitnessed).
    pub witnessed: Option<TransparencyCheckpointFingerprint>,
}

impl ExpectedTransparencyPin {
    /// Captures the CAS snapshot of an existing (or absent) durable pin.
    #[must_use]
    pub fn from_pin(pin: Option<&TransparencyLogPin>) -> Self {
        let Some(pin) = pin else {
            return Self::default();
        };
        Self {
            seen: Some(TransparencyCheckpointFingerprint::of(
                &pin.latest_seen_checkpoint,
            )),
            witnessed: pin
                .latest_witnessed_checkpoint
                .as_ref()
                .map(TransparencyCheckpointFingerprint::of),
        }
    }
}

/// Verified candidate witnessed checkpoint paired with its
/// [`VerifiedWitnessQuorum`] from `verify_witness_quorum`.
///
/// Any unpinned, invalid, duplicate, or far-future cosignatures still attached
/// on `checkpoint` are stripped using `quorum` before persisting, and equal-size
/// quiet-log refreshes compare on the verified `M`-th freshest quorum timestamp.
#[derive(Debug, Clone, Copy)]
pub struct VerifiedCandidateWitnessed<'a> {
    /// Candidate witnessed checkpoint verified by the caller.
    pub checkpoint: &'a SignedTransparencyCheckpoint,
    /// Verified witness quorum over `checkpoint`'s C2SP note body.
    pub quorum: &'a VerifiedWitnessQuorum,
}

/// Which of the two per-log pins regressed during a rollback refusal.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransparencyPinKind {
    /// `latest_seen_checkpoint`.
    Seen,
    /// `latest_witnessed_checkpoint`.
    Witnessed,
}

impl TransparencyPinKind {
    /// Short lowercase tag for error scopes.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Seen => "seen",
            Self::Witnessed => "witnessed",
        }
    }
}

/// Closed pure transition outcome for advancing a `transparency_log_pins` row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransparencyPinAdvanceDecision {
    /// Request or candidate inputs violate syntactic/domain invariants.
    InvalidInput(String),
    /// Equal-`treeSize` `logRoot` or `mapRoot` conflict detected against either
    /// the captured request pin or the durable SQLite pin.
    Equivocation {
        /// Description of the conflicting tree size and roots.
        detail: String,
    },
    /// Candidate regressed below the captured request pin (or dropped a pinned
    /// witnessed checkpoint).
    Rollback {
        /// Whether `seen` or `witnessed` regressed.
        kind: TransparencyPinKind,
        /// Higher pinned tree size.
        stored_tree_size: u64,
        /// Lower candidate tree size.
        candidate_tree_size: u64,
    },
    /// A concurrent local request advanced the durable pin since `expected` was
    /// captured; caller must re-verify consistency against the durable pin or
    /// retry without recording a false security incident.
    ConcurrentPinAdvance,
    /// Transition is valid and CAS matched; persist this next pin state.
    Commit(Box<TransparencyLogPin>),
}

fn nth_freshest_witness_timestamp(
    checkpoint: &SignedTransparencyCheckpoint,
    required_witnesses: usize,
) -> Option<u64> {
    if required_witnesses == 0 {
        return None;
    }
    let mut best_by_witness: Vec<(&str, u64)> = Vec::new();
    for cosig in &checkpoint.witness_cosignatures {
        if let Some((_, ts)) = best_by_witness
            .iter_mut()
            .find(|(id, _)| *id == cosig.witness_id.as_str())
        {
            *ts = (*ts).max(cosig.timestamp_unix_seconds);
        } else {
            best_by_witness.push((cosig.witness_id.as_str(), cosig.timestamp_unix_seconds));
        }
    }
    if best_by_witness.len() < required_witnesses {
        return None;
    }
    let mut timestamps: Vec<u64> = best_by_witness.into_iter().map(|(_, ts)| ts).collect();
    sort_stable_by(&mut timestamps, |left, right| right.cmp(left));
    timestamps.get(required_witnesses - 1).copied()
}

fn sanitize_and_validate_witnessed(
    candidate: VerifiedCandidateWitnessed<'_>,
) -> Result<SignedTransparencyCheckpoint, String> {
    let quorum = candidate.quorum;
    let checkpoint_note = candidate
        .checkpoint
        .unsigned
        .validate()
        .map_err(|err| err.to_string())?;
    if checkpoint_note != quorum.note {
        return Err(
            "verified witness quorum note does not match candidate witnessed checkpoint".to_owned(),
        );
    }
    if quorum.required_witnesses == 0
        || quorum.verified_witnesses.len() < quorum.required_witnesses
        || quorum.verified_witnesses.len() > MAX_WITNESS_COSIGNATURES
    {
        return Err("verified witness quorum violates threshold or size bounds".to_owned());
    }
    let mut witness_ids = BTreeSet::new();
    let mut timestamps = Vec::with_capacity(quorum.verified_witnesses.len());
    for verified in &quorum.verified_witnesses {
        if !witness_ids.insert(verified.witness_id.as_str()) {
            return Err("verified witness quorum contains duplicate witnessId".to_owned());
        }
        let expected_wire = verified.to_witness_cosignature();
        if !candidate
            .checkpoint
            .witness_cosignatures
            .contains(&expected_wire)
        {
            return Err(
                "verified witness quorum entry does not match candidate witnessed checkpoint"
                    .to_owned(),
            );
        }
        timestamps.push(verified.timestamp_unix_seconds);
    }
    sort_stable_by(&mut timestamps, |left, right| right.cmp(left));
    if timestamps.get(quorum.required_witnesses - 1).copied()
        != Some(quorum.quorum_timestamp_unix_seconds)
    {
        return Err(
            "verified witness quorum timestamp disagrees with verified witnesses".to_owned(),
        );
    }
    Ok(quorum.strip_unverified_cosignatures(candidate.checkpoint))
}

fn check_candidate_equivocation(
    expected: &ExpectedTransparencyPin,
    existing: Option<&TransparencyLogPin>,
    cand_seen: &TransparencyCheckpointFingerprint,
    cand_wit: Option<&TransparencyCheckpointFingerprint>,
) -> Result<(), String> {
    if let Some(wit) = cand_wit {
        cand_seen.check_equal_size_match(wit, "candidate seen vs witnessed")?;
    }
    let check_against =
        |label: &str, fp: &TransparencyCheckpointFingerprint| -> Result<(), String> {
            fp.check_equal_size_match(cand_seen, label)?;
            if let Some(wit) = cand_wit {
                fp.check_equal_size_match(wit, label)?;
            }
            Ok(())
        };
    if let Some(exp_seen) = &expected.seen {
        check_against("captured seen pin", exp_seen)?;
    }
    if let Some(exp_wit) = &expected.witnessed {
        check_against("captured witnessed pin", exp_wit)?;
    }
    if let Some(stored) = existing {
        check_against(
            "durable seen pin",
            &TransparencyCheckpointFingerprint::of(&stored.latest_seen_checkpoint),
        )?;
        if let Some(stored_wit) = &stored.latest_witnessed_checkpoint {
            check_against(
                "durable witnessed pin",
                &TransparencyCheckpointFingerprint::of(stored_wit),
            )?;
        }
    }
    Ok(())
}

fn validate_advance_inputs(
    existing: Option<&TransparencyLogPin>,
    expected: &ExpectedTransparencyPin,
    candidate_seen: &SignedTransparencyCheckpoint,
    candidate_witnessed: Option<VerifiedCandidateWitnessed<'_>>,
    now_unix_seconds: u64,
    updated_at: &str,
) -> Result<Option<(SignedTransparencyCheckpoint, usize, u64)>, String> {
    if now_unix_seconds > MAX_TRANSPARENCY_SAFE_INT {
        return Err("now_unix_seconds exceeds MAX_TRANSPARENCY_SAFE_INT".to_owned());
    }
    if expected.seen.is_none() && expected.witnessed.is_some() {
        return Err("expected witnessed pin cannot be set without an expected seen pin".to_owned());
    }
    if let (Some(exp_seen), Some(exp_wit)) = (&expected.seen, &expected.witnessed)
        && exp_wit.tree_size > exp_seen.tree_size
    {
        return Err("expected witnessed treeSize cannot exceed expected seen treeSize".to_owned());
    }
    let sanitized_witnessed = match candidate_witnessed {
        Some(cand_wit) => Some((
            sanitize_and_validate_witnessed(cand_wit)?,
            cand_wit.quorum.required_witnesses,
            cand_wit.quorum.quorum_timestamp_unix_seconds,
        )),
        None => None,
    };
    let log_id = &candidate_seen.unsigned.log_id;
    let _ = validate_transparency_pin_checkpoint_shapes(
        log_id,
        candidate_seen,
        sanitized_witnessed.as_ref().map(|(cp, _, _)| cp),
        updated_at,
    )
    .map_err(str::to_owned)?;
    if let Some(stored) = existing
        && stored.log_id != *log_id
    {
        return Err("existing pin log_id does not match candidate_seen logId".to_owned());
    }
    Ok(sanitized_witnessed)
}

fn check_candidate_rollback(
    expected: &ExpectedTransparencyPin,
    cand_seen: &TransparencyCheckpointFingerprint,
    cand_wit: Option<&TransparencyCheckpointFingerprint>,
) -> Option<TransparencyPinAdvanceDecision> {
    if let Some(exp_seen) = &expected.seen
        && cand_seen.tree_size < exp_seen.tree_size
    {
        return Some(TransparencyPinAdvanceDecision::Rollback {
            kind: TransparencyPinKind::Seen,
            stored_tree_size: exp_seen.tree_size,
            candidate_tree_size: cand_seen.tree_size,
        });
    }
    if let Some(exp_wit) = &expected.witnessed {
        match cand_wit {
            None => {
                return Some(TransparencyPinAdvanceDecision::Rollback {
                    kind: TransparencyPinKind::Witnessed,
                    stored_tree_size: exp_wit.tree_size,
                    candidate_tree_size: 0,
                });
            }
            Some(wit_fp) if wit_fp.tree_size < exp_wit.tree_size => {
                return Some(TransparencyPinAdvanceDecision::Rollback {
                    kind: TransparencyPinKind::Witnessed,
                    stored_tree_size: exp_wit.tree_size,
                    candidate_tree_size: wit_fp.tree_size,
                });
            }
            Some(_) => {}
        }
    }
    None
}

/// Evaluates an atomic dual-pin CAS advance for `transparency_log_pins`.
///
/// Order of checks:
/// 1. Validate candidate checkpoints, verified witness quorum, `expected` pin
///    shape, `updated_at`, and `now_unix_seconds`, stripping any unverified
///    cosignatures from `candidate_witnessed`.
/// 2. Refuse equal-`treeSize` `(logRoot, mapRoot)` equivocation against
///    `candidate_seen`/`candidate_witnessed`, `expected`, and `existing`
///    (equivocation is never masked as `InvalidInput` or a CAS retry).
/// 3. Refuse rollback relative to `expected` (or dropping a pinned witnessed
///    checkpoint) before checking `candidate_witnessed <= candidate_seen` so a
///    rolled-back `seen` paired with an unregressed `witnessed` still reports
///    `Rollback`.
/// 4. Refuse malformed `candidate_witnessed.treeSize > candidate_seen.treeSize`.
/// 5. Refuse with [`TransparencyPinAdvanceDecision::ConcurrentPinAdvance`] if
///    `existing` no longer matches `expected`.
/// 6. Advance pins monotonically (refreshing quiet-log cosignatures in place
///    without downgrading the verified `M`-th freshest quorum timestamp) and
///    update the bounded unwitnessed queue.
#[must_use]
pub fn decide_transparency_pin_advance(
    existing: Option<&TransparencyLogPin>,
    expected: &ExpectedTransparencyPin,
    candidate_seen: &SignedTransparencyCheckpoint,
    candidate_witnessed: Option<VerifiedCandidateWitnessed<'_>>,
    now_unix_seconds: u64,
    updated_at: &str,
) -> TransparencyPinAdvanceDecision {
    let sanitized_witnessed = match validate_advance_inputs(
        existing,
        expected,
        candidate_seen,
        candidate_witnessed,
        now_unix_seconds,
        updated_at,
    ) {
        Ok(sanitized) => sanitized,
        Err(reason) => return TransparencyPinAdvanceDecision::InvalidInput(reason),
    };

    let cand_seen_fp = TransparencyCheckpointFingerprint::of(candidate_seen);
    let cand_wit_fp = sanitized_witnessed
        .as_ref()
        .map(|(cp, _, _)| TransparencyCheckpointFingerprint::of(cp));

    if let Err(detail) =
        check_candidate_equivocation(expected, existing, &cand_seen_fp, cand_wit_fp.as_ref())
    {
        return TransparencyPinAdvanceDecision::Equivocation { detail };
    }
    if let Some(rollback) = check_candidate_rollback(expected, &cand_seen_fp, cand_wit_fp.as_ref())
    {
        return rollback;
    }
    if let Some(wit_fp) = &cand_wit_fp
        && wit_fp.tree_size > cand_seen_fp.tree_size
    {
        return TransparencyPinAdvanceDecision::InvalidInput(
            "candidate witnessed treeSize cannot exceed candidate seen treeSize".to_owned(),
        );
    }
    if ExpectedTransparencyPin::from_pin(existing) != *expected {
        return TransparencyPinAdvanceDecision::ConcurrentPinAdvance;
    }

    let next_seen = match existing {
        Some(stored)
            if stored.latest_seen_checkpoint.unsigned.tree_size
                == candidate_seen.unsigned.tree_size
                && compare_canonical_strings(
                    &candidate_seen.unsigned.issued_at,
                    &stored.latest_seen_checkpoint.unsigned.issued_at,
                )
                .is_lt() =>
        {
            stored.latest_seen_checkpoint.clone()
        }
        _ => {
            let mut sanitized_seen = candidate_seen.clone();
            // Witness cosignatures are persisted only on `latest_witnessed_checkpoint`
            // after quorum verification; strip any unverified wire entries on `seen`.
            sanitized_seen.witness_cosignatures.clear();
            sanitized_seen
        }
    };
    let next_witnessed = match (
        existing.and_then(|p| p.latest_witnessed_checkpoint.as_ref()),
        sanitized_witnessed,
    ) {
        (Some(stored_wit), Some((cand_wit, required_witnesses, cand_quorum_ts)))
            if stored_wit.unsigned.tree_size == cand_wit.unsigned.tree_size
                && nth_freshest_witness_timestamp(stored_wit, required_witnesses)
                    .is_some_and(|stored_ts| cand_quorum_ts < stored_ts) =>
        {
            Some(stored_wit.clone())
        }
        (_, Some((cand_wit, _, _))) => Some(cand_wit),
        (_, None) => None,
    };

    let mut next_queue = existing.map_or_else(UnwitnessedCheckpointQueue::new, |pin| {
        pin.unwitnessed_checkpoints.clone()
    });
    let next_witnessed_size = next_witnessed
        .as_ref()
        .map_or(0, |wit| wit.unsigned.tree_size);
    next_queue.record(
        next_seen.unsigned.tree_size,
        next_witnessed_size,
        now_unix_seconds,
    );

    let log_id = &candidate_seen.unsigned.log_id;
    if let Err(reason) = validate_transparency_log_pin_fields(
        log_id,
        &next_seen,
        next_witnessed.as_ref(),
        &next_queue,
        updated_at,
    ) {
        return TransparencyPinAdvanceDecision::InvalidInput(reason.to_owned());
    }

    TransparencyPinAdvanceDecision::Commit(Box::new(TransparencyLogPin {
        log_id: log_id.clone(),
        latest_seen_checkpoint: next_seen,
        latest_witnessed_checkpoint: next_witnessed,
        unwitnessed_checkpoints: next_queue,
        updated_at: updated_at.to_owned(),
    }))
}
