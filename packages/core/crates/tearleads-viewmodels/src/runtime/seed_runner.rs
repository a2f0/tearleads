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

/// Pure transition for [`SeedRunnerState`]. Returns `(next, changed)`.
#[must_use]
pub fn transition_seed_runner(
    state: SeedRunnerState,
    event: SeedRunnerEvent,
) -> (SeedRunnerState, bool) {
    use SeedRunnerEvent as Event;
    use SeedRunnerState as State;

    let next = match (state, event) {
        (
            State::Idle | State::Completed { .. } | State::Cancelled { .. } | State::Failed { .. },
            Event::Start { kind, run_id, step },
        ) => State::Running {
            kind,
            run_id,
            step,
            completed: None,
            total: None,
        },
        (
            State::Running { kind, run_id, .. },
            Event::Progress {
                run_id: of,
                step,
                completed,
                total,
            },
        ) if same_js_number(run_id, of) => State::Running {
            kind,
            run_id,
            step,
            completed,
            total,
        },
        (
            State::Running {
                kind,
                run_id,
                step,
                completed,
                total,
            },
            Event::Cancel { run_id: of },
        )
        | (
            State::Cancelling { kind, run_id, .. },
            Event::Progress {
                run_id: of,
                step,
                completed,
                total,
            },
        ) if same_js_number(run_id, of) => State::Cancelling {
            kind,
            run_id,
            step,
            completed,
            total,
        },

        (
            State::Running { run_id, .. }
            | State::Cancelling { run_id, .. }
            | State::Settling { run_id },
            Event::IdentityChanged,
        ) => State::Settling { run_id },
        (
            State::Completed { .. } | State::Cancelled { .. } | State::Failed { .. },
            Event::IdentityChanged | Event::Reset,
        ) => State::Idle,

        // The run of an earlier identity ends without a result.
        (
            State::Settling { run_id },
            Event::Complete { run_id: of, .. }
            | Event::Cancelled { run_id: of, .. }
            | Event::Fail { run_id: of, .. },
        ) if same_js_number(run_id, of) => State::Idle,
        (
            State::Running { kind, run_id, .. } | State::Cancelling { kind, run_id, .. },
            Event::Complete {
                run_id: of,
                summary,
                details,
            },
        ) if same_js_number(run_id, of) => State::Completed {
            kind,
            summary,
            details,
        },
        (
            State::Running { kind, run_id, .. } | State::Cancelling { kind, run_id, .. },
            Event::Cancelled {
                run_id: of,
                summary,
            },
        ) if same_js_number(run_id, of) => State::Cancelled { kind, summary },
        (
            State::Running { kind, run_id, .. } | State::Cancelling { kind, run_id, .. },
            Event::Fail { run_id: of, error },
        ) if same_js_number(run_id, of) => State::Failed { kind, error },
        (state, _) => return (state, false),
    };
    (next, true)
}
