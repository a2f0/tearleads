//! Explicit sans-I/O state machine for local document index maintenance
//! (`documentIndexMachine.ts`).
//!
//! Tracks whether an index maintainer is stopped, idle, or running an
//! incremental backfill pass (with at most one coalesced queued pass behind
//! it). Every pass carries a strictly monotonic `pass_id` that is never reset
//! across `Stop` / `Start` cycles so stale results from earlier passes are
//! dropped cleanly.

pub use super::document_index_coordinator::{
    DocumentIndexName, DocumentIndexPassOutcome, DocumentIndexesCoordinator,
    DocumentIndexesSnapshot,
};

/// What the latest pass over a local document index reported. `Ready` comes
/// only from a completed pass; a running one reads as `Indexing`.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum DocumentIndexState {
    /// No pass has reported progress or completion since startup or stop.
    #[default]
    Idle,
    /// An incremental pass is running and publishing progress.
    Indexing {
        /// Number of documents currently indexed at the target version.
        indexed_count: u64,
        /// Total number of hydrated indexable documents.
        total_count: u64,
    },
    /// The latest pass completed cleanly.
    Ready {
        /// Number of documents indexed at the target version.
        indexed_count: u64,
        /// Total number of hydrated indexable documents.
        total_count: u64,
    },
    /// The latest pass failed with an error message.
    Error {
        /// Human-readable error message.
        message: String,
    },
}

/// One local document index snapshot as hosts read it.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct DocumentIndexSnapshot {
    /// Advances when a finished pass may have changed what a query over the
    /// index returns (`force_refresh` or `indexed_this_run > 0`).
    pub revision: u64,
    /// Current observable state of the index.
    pub state: DocumentIndexState,
}

/// Parameters describing a requested backfill pass.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct DocumentIndexPassRequest {
    /// Advance `revision` when the pass finishes, even if it indexed nothing.
    pub force_refresh: bool,
    /// Publish each batch's progress while the pass runs.
    pub report_progress: bool,
}

/// Pass request used when the database becomes ready.
pub const READY_INDEX_PASS: DocumentIndexPassRequest = DocumentIndexPassRequest {
    force_refresh: true,
    report_progress: true,
};

/// Pass request used on explicit refresh or local document saves/deletions.
pub const REFRESH_INDEX_PASS: DocumentIndexPassRequest = DocumentIndexPassRequest {
    force_refresh: true,
    report_progress: false,
};

/// One incremental pass; `pass_id` tags its results so stale ones are dropped.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DocumentIndexPass {
    /// Strictly monotonic identifier never reused across restarts.
    pub pass_id: u64,
    /// Advance `revision` when this pass finishes, even if it indexed nothing.
    pub force_refresh: bool,
    /// Publish each batch's progress while this pass runs.
    pub report_progress: bool,
}

/// Internal lifecycle phase of one index maintainer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum DocumentIndexPhase {
    /// Maintainer is stopped; requests are ignored.
    #[default]
    Stopped,
    /// Maintainer is active with no pass in flight.
    Idle,
    /// A pass is currently running, with at most one merged queued request.
    Running {
        /// Currently running pass.
        pass: DocumentIndexPass,
        /// Coalesced follow-up request waiting behind `pass`.
        queued: Option<DocumentIndexPassRequest>,
    },
}

/// Full state of one local document index state machine.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct DocumentIndexMachineState {
    /// Never reset on stop, so a pass from an earlier start cannot settle a later one.
    pub last_pass_id: u64,
    /// Current execution phase.
    pub phase: DocumentIndexPhase,
    /// Latest observable snapshot for host queries.
    pub snapshot: DocumentIndexSnapshot,
}

impl DocumentIndexMachineState {
    /// Creates the initial stopped state (`INITIAL_DOCUMENT_INDEX_MACHINE_STATE`).
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }
}

/// Typed events driving [`transition_document_index`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DocumentIndexEvent {
    /// Start maintaining this index (`Stopped -> Idle`).
    Start,
    /// Stop maintaining this index and reset snapshot state to `Idle`.
    Stop,
    /// Request a new incremental pass (or merge into the queued follow-up).
    Request(DocumentIndexPassRequest),
    /// Incremental progress reported by an in-flight pass.
    Progress {
        /// Pass identifier that produced this update.
        pass_id: u64,
        /// Count of indexed documents so far.
        indexed_count: u64,
        /// Total indexable documents.
        total_count: u64,
    },
    /// Pass finished cleanly.
    Completed {
        /// Pass identifier that completed.
        pass_id: u64,
        /// Count of indexed documents after the pass.
        indexed_count: u64,
        /// Documents newly indexed during this pass.
        indexed_this_run: u64,
        /// Total indexable documents.
        total_count: u64,
    },
    /// Pass failed with a non-abort error.
    Failed {
        /// Pass identifier that failed.
        pass_id: u64,
        /// Human-readable error message.
        message: String,
    },
    /// Pass ended without a result (aborted or database closed).
    Abandoned {
        /// Pass identifier that was abandoned.
        pass_id: u64,
    },
}

/// Side effect emitted by [`transition_document_index`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DocumentIndexEffect {
    /// No host work required.
    None,
    /// Begin running the specified pass.
    Begin(DocumentIndexPass),
}

/// Output of one [`transition_document_index`] step.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentIndexTransition {
    /// Next machine state.
    pub state: DocumentIndexMachineState,
    /// Effect to execute on entering the next state.
    pub effect: DocumentIndexEffect,
    /// `true` iff `state.snapshot` changed relative to the prior state.
    pub snapshot_changed: bool,
}

fn unchanged(state: DocumentIndexMachineState) -> DocumentIndexTransition {
    DocumentIndexTransition {
        state,
        effect: DocumentIndexEffect::None,
        snapshot_changed: false,
    }
}

fn update_snapshot(
    current: &DocumentIndexSnapshot,
    next_state: DocumentIndexState,
    next_revision: u64,
) -> (DocumentIndexSnapshot, bool) {
    if current.revision == next_revision && current.state == next_state {
        (current.clone(), false)
    } else {
        (
            DocumentIndexSnapshot {
                revision: next_revision,
                state: next_state,
            },
            true,
        )
    }
}

fn begin_pass(
    state: &DocumentIndexMachineState,
    request: DocumentIndexPassRequest,
    snapshot: DocumentIndexSnapshot,
    snapshot_changed: bool,
) -> DocumentIndexTransition {
    let pass_id = state.last_pass_id.saturating_add(1);
    let pass = DocumentIndexPass {
        pass_id,
        force_refresh: request.force_refresh,
        report_progress: request.report_progress,
    };
    DocumentIndexTransition {
        state: DocumentIndexMachineState {
            last_pass_id: pass_id,
            phase: DocumentIndexPhase::Running { pass, queued: None },
            snapshot,
        },
        effect: DocumentIndexEffect::Begin(pass),
        snapshot_changed,
    }
}

fn settle(
    state: &DocumentIndexMachineState,
    queued: Option<DocumentIndexPassRequest>,
    snapshot: DocumentIndexSnapshot,
    snapshot_changed: bool,
) -> DocumentIndexTransition {
    if let Some(next_req) = queued {
        return begin_pass(state, next_req, snapshot, snapshot_changed);
    }
    DocumentIndexTransition {
        state: DocumentIndexMachineState {
            last_pass_id: state.last_pass_id,
            phase: DocumentIndexPhase::Idle,
            snapshot,
        },
        effect: DocumentIndexEffect::None,
        snapshot_changed,
    }
}

fn merge_requests(
    queued: Option<DocumentIndexPassRequest>,
    incoming: DocumentIndexPassRequest,
) -> DocumentIndexPassRequest {
    match queued {
        None => incoming,
        Some(existing) => DocumentIndexPassRequest {
            force_refresh: existing.force_refresh || incoming.force_refresh,
            report_progress: existing.report_progress || incoming.report_progress,
        },
    }
}

fn transition_pass_event(
    state: DocumentIndexMachineState,
    event: DocumentIndexEvent,
) -> DocumentIndexTransition {
    let DocumentIndexPhase::Running { pass, queued } = state.phase else {
        return unchanged(state);
    };
    match event {
        DocumentIndexEvent::Progress {
            pass_id,
            indexed_count,
            total_count,
        } => {
            if pass.pass_id != pass_id || !pass.report_progress {
                return unchanged(state);
            }
            let next_state = match &state.snapshot.state {
                DocumentIndexState::Ready { .. } if indexed_count >= total_count => {
                    state.snapshot.state.clone()
                }
                _ => DocumentIndexState::Indexing {
                    indexed_count,
                    total_count,
                },
            };
            let (snapshot, snapshot_changed) =
                update_snapshot(&state.snapshot, next_state, state.snapshot.revision);
            DocumentIndexTransition {
                state: DocumentIndexMachineState { snapshot, ..state },
                effect: DocumentIndexEffect::None,
                snapshot_changed,
            }
        }
        DocumentIndexEvent::Completed {
            pass_id,
            indexed_count,
            indexed_this_run,
            total_count,
        } => {
            if pass.pass_id != pass_id {
                return unchanged(state);
            }
            let advances = pass.force_refresh || indexed_this_run > 0;
            let next_revision = state.snapshot.revision.saturating_add(u64::from(advances));
            let (snapshot, snapshot_changed) = update_snapshot(
                &state.snapshot,
                DocumentIndexState::Ready {
                    indexed_count,
                    total_count,
                },
                next_revision,
            );
            settle(&state, queued, snapshot, snapshot_changed)
        }
        DocumentIndexEvent::Failed { pass_id, message } => {
            if pass.pass_id != pass_id {
                return unchanged(state);
            }
            let (snapshot, snapshot_changed) = update_snapshot(
                &state.snapshot,
                DocumentIndexState::Error { message },
                state.snapshot.revision,
            );
            settle(&state, queued, snapshot, snapshot_changed)
        }
        DocumentIndexEvent::Abandoned { pass_id } => {
            if pass.pass_id != pass_id {
                return unchanged(state);
            }
            let (snapshot, snapshot_changed) =
                if matches!(state.snapshot.state, DocumentIndexState::Indexing { .. }) {
                    update_snapshot(
                        &state.snapshot,
                        DocumentIndexState::Idle,
                        state.snapshot.revision,
                    )
                } else {
                    (state.snapshot.clone(), false)
                };
            settle(&state, queued, snapshot, snapshot_changed)
        }
        _ => unchanged(state),
    }
}

/// Pure explicit state transition for one local document index maintainer.
///
/// Exact Rust port of `transitionDocumentIndex` in
/// `packages/client-sdk/src/client/deviceFirst/documentIndexMachine.ts`.
#[must_use]
pub fn transition_document_index(
    state: DocumentIndexMachineState,
    event: DocumentIndexEvent,
) -> DocumentIndexTransition {
    match event {
        DocumentIndexEvent::Start => {
            if matches!(state.phase, DocumentIndexPhase::Stopped) {
                DocumentIndexTransition {
                    state: DocumentIndexMachineState {
                        phase: DocumentIndexPhase::Idle,
                        ..state
                    },
                    effect: DocumentIndexEffect::None,
                    snapshot_changed: false,
                }
            } else {
                unchanged(state)
            }
        }
        DocumentIndexEvent::Stop => {
            if matches!(state.phase, DocumentIndexPhase::Stopped) {
                return unchanged(state);
            }
            let (snapshot, snapshot_changed) = update_snapshot(
                &state.snapshot,
                DocumentIndexState::Idle,
                state.snapshot.revision,
            );
            DocumentIndexTransition {
                state: DocumentIndexMachineState {
                    last_pass_id: state.last_pass_id,
                    phase: DocumentIndexPhase::Stopped,
                    snapshot,
                },
                effect: DocumentIndexEffect::None,
                snapshot_changed,
            }
        }
        DocumentIndexEvent::Request(request) => match state.phase {
            DocumentIndexPhase::Stopped => unchanged(state),
            DocumentIndexPhase::Idle => {
                let snap = state.snapshot.clone();
                begin_pass(&state, request, snap, false)
            }
            DocumentIndexPhase::Running { pass, queued } => DocumentIndexTransition {
                state: DocumentIndexMachineState {
                    phase: DocumentIndexPhase::Running {
                        pass,
                        queued: Some(merge_requests(queued, request)),
                    },
                    ..state
                },
                effect: DocumentIndexEffect::None,
                snapshot_changed: false,
            },
        },
        other => transition_pass_event(state, other),
    }
}
