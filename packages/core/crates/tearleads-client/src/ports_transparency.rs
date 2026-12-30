//! Tape-replay transparency pin capture and verification state carried by
//! step-driven [`super::HttpPort`] implementations.

use std::collections::BTreeMap;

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
