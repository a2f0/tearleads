//! Pure canonical JSON codecs, invariant validation, and dual-pin CAS
//! transition decisions for `transparency_log_pins` (`#3771`).
//!
//! Shared between the SQLite repository (`repos::transparency_pins`) and `.tbu`
//! v19 security-anchor backup merge (`backup::anchors_transparency`).

use tearleads_core::canonical::compare_canonical_strings;
use tearleads_core::keying::is_canonical_signed_at;
use tearleads_core::transparency::{
    MAX_TRANSPARENCY_SAFE_INT, SignedTransparencyCheckpoint, UnwitnessedCheckpointQueue,
    check_checkpoint_pair_equivocation, parse_canonical_signed_transparency_checkpoint,
    validate_c2sp_origin,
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

/// Strictly parses a canonical JSON `SignedTransparencyCheckpoint`.
#[inline(never)]
pub(crate) fn parse_canonical_checkpoint_json(
    json: &str,
) -> Result<SignedTransparencyCheckpoint, &'static str> {
    parse_canonical_signed_transparency_checkpoint(json)
        .map_err(|_| "invalid transparency checkpoint JSON")
}

/// Strictly parses a canonical JSON `unwitnessed_checkpoints_json` array into
/// an [`UnwitnessedCheckpointQueue`].
#[inline(never)]
pub(crate) fn parse_unwitnessed_checkpoint_queue_json(
    json: &str,
) -> Result<UnwitnessedCheckpointQueue, &'static str> {
    UnwitnessedCheckpointQueue::from_canonical_json(json)
        .map_err(|_| "invalid unwitnessed_checkpoints_json")
}

/// Encodes an [`UnwitnessedCheckpointQueue`] as canonical JSON.
#[inline(never)]
pub(crate) fn encode_unwitnessed_checkpoint_queue_json(
    queue: &UnwitnessedCheckpointQueue,
) -> Result<String, &'static str> {
    queue
        .to_canonical_json()
        .map_err(|_| "failed to encode unwitnessed checkpoint queue")
}

/// Validates all cross-field invariants on a `transparency_log_pins` record and
/// returns the validated `(seen_note, witnessed_note)` pair.
#[inline(never)]
pub(crate) fn validate_transparency_log_pin_fields(
    log_id: &str,
    seen: &SignedTransparencyCheckpoint,
    witnessed: Option<&SignedTransparencyCheckpoint>,
    queue: &UnwitnessedCheckpointQueue,
    updated_at: &str,
) -> Result<
    (
        tearleads_core::transparency::C2spCheckpointNote,
        Option<tearleads_core::transparency::C2spCheckpointNote>,
    ),
    &'static str,
> {
    validate_c2sp_origin(log_id).map_err(|_| "invalid transparency log pin")?;
    if !is_canonical_signed_at(updated_at) {
        return Err("invalid transparency log pin");
    }
    let seen_note = seen
        .unsigned
        .validate()
        .map_err(|_| "invalid transparency log pin")?;
    if seen.unsigned.log_id != log_id {
        return Err("invalid transparency log pin");
    }
    let witnessed_note = match witnessed {
        Some(wit) => {
            let wit_note = wit
                .unsigned
                .validate()
                .map_err(|_| "invalid transparency log pin")?;
            if wit.unsigned.log_id != log_id || wit.unsigned.tree_size > seen.unsigned.tree_size {
                return Err("invalid transparency log pin");
            }
            check_checkpoint_pair_equivocation(&seen_note, &wit_note)
                .map_err(|_| "invalid transparency log pin")?;
            Some(wit_note)
        }
        None => None,
    };
    let witnessed_floor = witnessed.map_or(0, |w| w.unsigned.tree_size);
    for entry in queue.entries() {
        if entry.tree_size > MAX_TRANSPARENCY_SAFE_INT
            || entry.first_seen_unix_seconds > MAX_TRANSPARENCY_SAFE_INT
            || entry.tree_size <= witnessed_floor
            || entry.tree_size > seen.unsigned.tree_size
        {
            return Err("invalid transparency log pin");
        }
    }
    Ok((seen_note, witnessed_note))
}

fn max_cosignature_timestamp(checkpoint: &SignedTransparencyCheckpoint) -> Option<u64> {
    checkpoint
        .witness_cosignatures
        .iter()
        .map(|cosig| cosig.timestamp_unix_seconds)
        .max()
}

fn check_candidate_equivocation(
    expected: &ExpectedTransparencyPin,
    existing: Option<&TransparencyLogPin>,
    cand_seen: &TransparencyCheckpointFingerprint,
    cand_wit: Option<&TransparencyCheckpointFingerprint>,
) -> Result<(), String> {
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
    candidate_witnessed: Option<&SignedTransparencyCheckpoint>,
    now_unix_seconds: u64,
    updated_at: &str,
) -> Result<(), String> {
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
    let log_id = &candidate_seen.unsigned.log_id;
    let empty_queue = UnwitnessedCheckpointQueue::new();
    let _ = validate_transparency_log_pin_fields(
        log_id,
        candidate_seen,
        candidate_witnessed,
        &empty_queue,
        updated_at,
    )
    .map_err(str::to_owned)?;
    if let Some(stored) = existing
        && stored.log_id != *log_id
    {
        return Err("existing pin log_id does not match candidate_seen logId".to_owned());
    }
    Ok(())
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
/// 1. Validate candidate checkpoints, `expected` pin shape, `updated_at`, and
///    `now_unix_seconds`.
/// 2. Refuse equal-`treeSize` `(logRoot, mapRoot)` equivocation against BOTH
///    `expected` and `existing` (equivocation is never masked as a CAS retry).
/// 3. Refuse rollback relative to `expected` (or dropping a pinned witnessed
///    checkpoint).
/// 4. Refuse with [`TransparencyPinAdvanceDecision::ConcurrentPinAdvance`] if
///    `existing` no longer matches `expected`.
/// 5. Advance pins monotonically (refreshing quiet-log cosignatures in place
///    without downgrading timestamps) and update the bounded unwitnessed queue.
#[must_use]
pub fn decide_transparency_pin_advance(
    existing: Option<&TransparencyLogPin>,
    expected: &ExpectedTransparencyPin,
    candidate_seen: &SignedTransparencyCheckpoint,
    candidate_witnessed: Option<&SignedTransparencyCheckpoint>,
    now_unix_seconds: u64,
    updated_at: &str,
) -> TransparencyPinAdvanceDecision {
    if let Err(reason) = validate_advance_inputs(
        existing,
        expected,
        candidate_seen,
        candidate_witnessed,
        now_unix_seconds,
        updated_at,
    ) {
        return TransparencyPinAdvanceDecision::InvalidInput(reason);
    }

    let cand_seen_fp = TransparencyCheckpointFingerprint::of(candidate_seen);
    let cand_wit_fp = candidate_witnessed.map(TransparencyCheckpointFingerprint::of);

    if let Err(detail) =
        check_candidate_equivocation(expected, existing, &cand_seen_fp, cand_wit_fp.as_ref())
    {
        return TransparencyPinAdvanceDecision::Equivocation { detail };
    }
    if let Some(rollback) = check_candidate_rollback(expected, &cand_seen_fp, cand_wit_fp.as_ref())
    {
        return rollback;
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
        _ => candidate_seen.clone(),
    };
    let next_witnessed = match (
        existing.and_then(|p| p.latest_witnessed_checkpoint.as_ref()),
        candidate_witnessed,
    ) {
        (Some(stored_wit), Some(cand_wit))
            if stored_wit.unsigned.tree_size == cand_wit.unsigned.tree_size
                && max_cosignature_timestamp(cand_wit) < max_cosignature_timestamp(stored_wit) =>
        {
            Some(stored_wit.clone())
        }
        (_, Some(cand_wit)) => Some(cand_wit.clone()),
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
