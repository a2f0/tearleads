//! Manual dataset seeding state machine (`seedRunnerMachine.ts`).

use super::same_js_number;

/// Seeding dataset kind (`seedRunnerMachine.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SeedActionKind {
    /// Continuity seed dataset.
    Continuity,
    /// Sync-refusal fixture dataset.
    SyncRefusals,
    /// Disaster-recovery fixtures: security incidents and recovery states.
    DisasterRecovery,
}

/// Manual browser seeding run state (`seedRunnerMachine.ts`).
#[derive(Debug, Clone, PartialEq)]
pub enum SeedRunnerState {
    /// Idle.
    Idle,
    /// Seeding run active.
    Running {
        /// Dataset kind.
        kind: SeedActionKind,
        /// Monotonic run identifier.
        run_id: f64,
        /// Current step label.
        step: String,
        /// Completed count if known.
        completed: Option<f64>,
        /// Total count if known.
        total: Option<f64>,
    },
    /// Cancellation requested; waiting for run cleanup.
    Cancelling {
        /// Dataset kind.
        kind: SeedActionKind,
        /// Monotonic run identifier.
        run_id: f64,
        /// Current step label.
        step: String,
        /// Completed count if known.
        completed: Option<f64>,
        /// Total count if known.
        total: Option<f64>,
    },
    /// Aborted by identity change; stays busy until cleanup settles.
    Settling {
        /// Monotonic run identifier.
        run_id: f64,
    },
    /// Finished successfully.
    Completed {
        /// Dataset kind.
        kind: SeedActionKind,
        /// Summary message.
        summary: String,
        /// Detail lines.
        details: Vec<String>,
    },
    /// Cancelled cleanly.
    Cancelled {
        /// Dataset kind.
        kind: SeedActionKind,
        /// Summary message.
        summary: String,
    },
    /// Failed with error.
    Failed {
        /// Dataset kind.
        kind: SeedActionKind,
        /// Error message.
        error: String,
    },
}

/// Event for [`SeedRunnerState`].
#[derive(Debug, Clone, PartialEq)]
pub enum SeedRunnerEvent {
    /// Start a seeding run.
    Start {
        /// Dataset kind.
        kind: SeedActionKind,
        /// Run identifier.
        run_id: f64,
        /// Initial step label.
        step: String,
    },
    /// Update active run progress.
    Progress {
        /// Run identifier.
        run_id: f64,
        /// Current step label.
        step: String,
        /// Completed count.
        completed: Option<f64>,
        /// Total count.
        total: Option<f64>,
    },
    /// Request cancellation of `run_id`.
    Cancel {
        /// Run identifier.
        run_id: f64,
    },
    /// Active identity changed; abort active run into `Settling` or reset to `Idle`.
    IdentityChanged,
    /// Active run completed.
    Complete {
        /// Run identifier.
        run_id: f64,
        /// Summary text.
        summary: String,
        /// Detail lines.
        details: Vec<String>,
    },
    /// Active run settled as cancelled.
    Cancelled {
        /// Run identifier.
        run_id: f64,
        /// Summary text.
        summary: String,
    },
    /// Active run failed.
    Fail {
        /// Run identifier.
        run_id: f64,
        /// Error text.
        error: String,
    },
    /// Clear finished/cancelled/failed state back to `Idle`.
    Reset,
}

const fn seed_busy_run_id(state: &SeedRunnerState) -> Option<f64> {
    match state {
        SeedRunnerState::Running { run_id, .. }
        | SeedRunnerState::Cancelling { run_id, .. }
        | SeedRunnerState::Settling { run_id } => Some(*run_id),
        _ => None,
    }
}

/// Pure transition for [`SeedRunnerState`]. Returns `(next, changed)`.
#[must_use]
pub fn transition_seed_runner(
    state: SeedRunnerState,
    event: SeedRunnerEvent,
) -> (SeedRunnerState, bool) {
    match event {
        SeedRunnerEvent::Start { kind, run_id, step } => {
            if seed_busy_run_id(&state).is_some() {
                (state, false)
            } else {
                (
                    SeedRunnerState::Running {
                        kind,
                        run_id,
                        step,
                        completed: None,
                        total: None,
                    },
                    true,
                )
            }
        }
        SeedRunnerEvent::Progress {
            run_id,
            step,
            completed,
            total,
        } => match state {
            SeedRunnerState::Running {
                kind, run_id: cur, ..
            } if same_js_number(cur, run_id) => (
                SeedRunnerState::Running {
                    kind,
                    run_id: cur,
                    step,
                    completed,
                    total,
                },
                true,
            ),
            SeedRunnerState::Cancelling {
                kind, run_id: cur, ..
            } if same_js_number(cur, run_id) => (
                SeedRunnerState::Cancelling {
                    kind,
                    run_id: cur,
                    step,
                    completed,
                    total,
                },
                true,
            ),
            _ => (state, false),
        },
        SeedRunnerEvent::Cancel { run_id } => match state {
            SeedRunnerState::Running {
                kind,
                run_id: cur,
                step,
                completed,
                total,
            } if same_js_number(cur, run_id) => (
                SeedRunnerState::Cancelling {
                    kind,
                    run_id: cur,
                    step,
                    completed,
                    total,
                },
                true,
            ),
            _ => (state, false),
        },
        SeedRunnerEvent::IdentityChanged => {
            if let Some(run_id) = seed_busy_run_id(&state) {
                (SeedRunnerState::Settling { run_id }, true)
            } else if matches!(state, SeedRunnerState::Idle) {
                (state, false)
            } else {
                (SeedRunnerState::Idle, true)
            }
        }
        SeedRunnerEvent::Reset => {
            if seed_busy_run_id(&state).is_some() || matches!(state, SeedRunnerState::Idle) {
                (state, false)
            } else {
                (SeedRunnerState::Idle, true)
            }
        }
        settlement => transition_seed_settlement(state, settlement),
    }
}

fn transition_seed_settlement(
    state: SeedRunnerState,
    event: SeedRunnerEvent,
) -> (SeedRunnerState, bool) {
    let event_run_id = match &event {
        SeedRunnerEvent::Complete { run_id, .. }
        | SeedRunnerEvent::Cancelled { run_id, .. }
        | SeedRunnerEvent::Fail { run_id, .. } => *run_id,
        _ => return (state, false),
    };
    if let SeedRunnerState::Settling { run_id } = state {
        return if same_js_number(run_id, event_run_id) {
            (SeedRunnerState::Idle, true)
        } else {
            (state, false)
        };
    }
    let active_kind = match state {
        SeedRunnerState::Running { kind, run_id, .. }
        | SeedRunnerState::Cancelling { kind, run_id, .. }
            if same_js_number(run_id, event_run_id) =>
        {
            kind
        }
        _ => return (state, false),
    };
    match event {
        SeedRunnerEvent::Complete {
            summary, details, ..
        } => (
            SeedRunnerState::Completed {
                kind: active_kind,
                summary,
                details,
            },
            true,
        ),
        SeedRunnerEvent::Cancelled { summary, .. } => (
            SeedRunnerState::Cancelled {
                kind: active_kind,
                summary,
            },
            true,
        ),
        SeedRunnerEvent::Fail { error, .. } => (
            SeedRunnerState::Failed {
                kind: active_kind,
                error,
            },
            true,
        ),
        _ => (state, false),
    }
}
