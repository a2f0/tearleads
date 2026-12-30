//! Tape-replay transparency pin capture and verification state carried by
//! step-driven [`super::HttpPort`] implementations.

use std::collections::BTreeMap;

use tearleads_core::canonical::StringMap;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use crate::repos::transparency_pins::TransparencyLogPin;

/// Replay lookup mode for [`TransparencyStepTape`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum TransparencyTapeMode {
    /// Strict positional replay for deterministic sequential tapes
    /// (`StepHttpPort::Tape`).
    #[default]
    Positional,
    /// Per-key replay for request-matched replays (`StepHttpPort::Answered`),
    /// where earlier settled items may be skipped on subsequent passes.
    Keyed,
}

/// Recorded incident-recording status mirrored onto a taped
/// `TransparencySecurityViolation` replay entry while inside its originating
/// savepoint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RecordedIncidentStatus {
    /// Recorded inside the originating savepoint with deterministic incident id.
    Recorded(String),
    /// In-savepoint recording failed and must be retried outside the savepoint.
    Failed(String),
}

/// Closed durability state for a taped `TransparencySecurityViolation`
/// incident across savepoint rollbacks and replays.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TapedIncidentDurability {
    /// First-pass recording ran inside the current pass's savepoint; promotes
    /// to [`Self::Durable`] if `Recorded(id)` commits, or to
    /// [`Self::RolledBack`] when the savepoint aborts or the in-savepoint write
    /// failed.
    InSavepoint(RecordedIncidentStatus),
    /// The originating savepoint rolled back (or the initial write failed) and
    /// no durable outside-savepoint write has succeeded yet. Always retried on
    /// subsequent passes, including when a later pass commits.
    RolledBack,
    /// Durably persisted to `security_incidents` with its real deterministic
    /// `incident_id`; later rollbacks and replays must not write it again.
    Durable(String),
    /// Skipped or pruned at retention cap (`NotRetained`).
    NotRetained,
}

/// Recorded `TransparencySecurityViolation` outcome replayed on subsequent tape
/// passes without re-running verification or duplicating `security_incidents`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecordedTransparencyViolation {
    /// Underlying keying refusal.
    pub refusal: KeyingRefusal,
    /// Authoritative `logId` where the violation occurred.
    pub log_id: String,
    /// Optional organization scope recorded with the incident.
    pub organization_id: Option<String>,
    /// Keying verification refusal code (`rollback`, `equivocation`, etc.).
    pub code: KeyingVerificationCode,
    /// Evidence hashes captured during enforcement.
    pub evidence_hashes: StringMap<String>,
    /// Closed durability state across savepoint rollbacks and replays.
    pub durability: TapedIncidentDurability,
}

/// Recorded transparency-pin capture and enforcement replay state for one
/// tape-replayed HTTP step (`StepHttpPort::Tape` / `StepHttpPort::Answered`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransparencyTapeStepState {
    /// Captured before sending the request; not yet verified against a response.
    Pending,
    /// Verified and committed on a prior tape pass along with the verified
    /// monotonic pins produced by that step (replayed via monotonic merge +
    /// `on_verified` without re-running CAS against live pins).
    Verified(Vec<TransparencyLogPin>),
    /// Observed a concurrent pin advance on a prior tape pass and retried.
    ConcurrentPinAdvance(Vec<String>),
    /// Witness freshness exceeded the 24h fail-closed ceiling on a prior pass
    /// (monotonic pins already persisted; replay the same expiry error without
    /// re-running CAS against the advanced live pin).
    FreshnessExpired(String),
    /// Non-violation transparency proof refusal observed on a prior pass.
    Refused(Box<KeyingRefusal>),
    /// Proven rollback/equivocation/consistency violation observed on a prior
    /// pass (replayed without re-verifying or incrementing `occurrence_count`).
    SecurityViolation(Box<RecordedTransparencyViolation>),
}

/// Per-step snapshot of durable `transparency_log_pins` recorded on a tape
/// [`super::HttpPort`] so concurrent pin advances do not diverge replay digests
/// or trigger false rollbacks when replaying already-verified steps.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransparencyTapeSnapshot {
    /// Logical request key (e.g. `"/auth/user-identity/{userId}"`).
    pub key: String,
    /// Sorted `(log_id, captured_pin)` rows observed when this step started.
    pub captured_pins: Vec<(String, Option<TransparencyLogPin>)>,
    /// Replay outcome recorded when the step's HTTP response was first verified.
    pub state: TransparencyTapeStepState,
}

/// Cursor-tracked log of [`TransparencyTapeSnapshot`]s carried by a
/// tape-replaying [`super::HttpPort`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TransparencyStepTape {
    /// Positional vs. keyed lookup mode.
    pub mode: TransparencyTapeMode,
    /// Snapshots recorded in exact capture order across the workflow.
    pub snapshots: Vec<TransparencyTapeSnapshot>,
    /// Replay cursor within `snapshots` for `Positional` mode.
    pub cursor: usize,
    /// Per-key occurrence cursor for `Keyed` mode (reset at the start of each pass).
    key_cursors: BTreeMap<String, usize>,
}

impl TransparencyStepTape {
    /// Creates a positional tape starting at cursor `0`.
    #[must_use]
    pub fn positional(snapshots: Vec<TransparencyTapeSnapshot>) -> Self {
        Self {
            mode: TransparencyTapeMode::Positional,
            snapshots,
            cursor: 0,
            key_cursors: BTreeMap::new(),
        }
    }

    /// Creates a keyed tape with fresh per-key pass cursors.
    #[must_use]
    pub fn keyed(snapshots: Vec<TransparencyTapeSnapshot>) -> Self {
        Self {
            mode: TransparencyTapeMode::Keyed,
            snapshots,
            cursor: 0,
            key_cursors: BTreeMap::new(),
        }
    }

    /// Returns the next recorded `(slot, snapshot)` for `key` during replay.
    pub fn replay_next(&mut self, key: &str) -> Option<(usize, TransparencyTapeSnapshot)> {
        match self.mode {
            TransparencyTapeMode::Positional => {
                let slot = self.cursor;
                let snapshot = self.snapshots.get(slot)?;
                if snapshot.key != key {
                    return None;
                }
                self.cursor += 1;
                Some((slot, snapshot.clone()))
            }
            TransparencyTapeMode::Keyed => {
                let occurrence = self.key_cursors.entry(key.to_owned()).or_insert(0);
                let mut seen = 0_usize;
                for (slot, snapshot) in self.snapshots.iter().enumerate() {
                    if snapshot.key == key {
                        if seen == *occurrence {
                            *occurrence += 1;
                            return Some((slot, snapshot.clone()));
                        }
                        seen += 1;
                    }
                }
                None
            }
        }
    }

    /// Appends a freshly captured snapshot and returns its slot index.
    pub fn record_next(&mut self, snapshot: TransparencyTapeSnapshot) -> usize {
        let slot = self.snapshots.len();
        if self.mode == TransparencyTapeMode::Keyed {
            *self.key_cursors.entry(snapshot.key.clone()).or_insert(0) += 1;
        }
        self.snapshots.push(snapshot);
        if self.mode == TransparencyTapeMode::Positional {
            self.cursor = self.snapshots.len();
        }
        slot
    }

    /// Updates the replay state recorded for `slot`.
    pub fn set_state(&mut self, slot: usize, state: TransparencyTapeStepState) {
        if let Some(entry) = self.snapshots.get_mut(slot) {
            entry.state = state;
        }
    }
}
