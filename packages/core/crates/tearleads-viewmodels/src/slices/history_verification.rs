//! Pure `SliceId::DocumentHistory` signed-upload verification state machine
//! (`documentHistoryVerificationMachine.ts`).

use crate::runtime::same_js_number;

/// Peer/counter version frontier entry (`DocumentHistoryVersion`).
#[derive(Debug, Clone, PartialEq)]
pub struct DocHistoryVersionEntry {
    /// Peer identifier.
    pub peer_id: String,
    /// Lamport/operation counter for `peer_id`.
    pub counter: f64,
}

/// Set-equality check for two [`DocHistoryVersionEntry`] slices.
///
/// Uses a linear reverse scan rather than building a temporary map because
/// document version frontiers carry one entry per editing peer (typically a
/// small set), avoiding an extra `BTreeMap`/`StringMap` monomorphization in
/// WASM while preserving last-write-wins lookup semantics on `left`.
#[must_use]
pub fn is_same_history_version(
    left: &[DocHistoryVersionEntry],
    right: &[DocHistoryVersionEntry],
) -> bool {
    if left.len() != right.len() {
        return false;
    }
    right.iter().all(|entry| {
        left.iter()
            .rev()
            .find(|candidate| candidate.peer_id == entry.peer_id)
            .is_some_and(|candidate| same_js_number(candidate.counter, entry.counter))
    })
}

/// State for `documentHistoryVerificationMachine.ts`.
#[derive(Debug, Clone, PartialEq)]
pub enum DocHistoryVerificationState {
    /// No check requested.
    Idle,
    /// Verification check is running for `capture_version`.
    Checking {
        /// Run tag.
        run: f64,
        /// Newest version of the capture being verified.
        capture_version: Vec<DocHistoryVersionEntry>,
    },
    /// Capture verified against signed server uploads.
    Verified {
        /// Run tag.
        run: f64,
    },
    /// Operation mismatch detected (JS holds the signed replay to close on exit).
    Mismatch {
        /// Run tag.
        run: f64,
    },
    /// No verdict reached.
    Unavailable {
        /// Run tag.
        run: f64,
        /// Unavailability reason string.
        reason: String,
        /// Unreachable content-key epoch when `reason == "epoch_key_unreachable"`.
        content_key_epoch: Option<f64>,
    },
    /// Check threw an unexpected error.
    Failed {
        /// Run tag.
        run: f64,
        /// Error message.
        message: String,
    },
}

/// Classification of the settled SDK verification result.
#[derive(Debug, Clone, PartialEq)]
pub enum DocHistoryVerificationResult {
    /// Database was not ready (`null`).
    Null,
    /// Unavailable with a plain reason string.
    UnavailablePlain {
        /// Reason string.
        reason: String,
    },
    /// Unavailable due to an unreachable content-key epoch.
    UnavailableEpochUnreachable {
        /// Missing epoch number.
        content_key_epoch: f64,
    },
    /// Verified verdict carrying the local version verified against.
    Verified {
        /// Local version frontier observed by the verifier.
        local_version: Vec<DocHistoryVersionEntry>,
    },
    /// Mismatch verdict carrying the local version verified against.
    Mismatch {
        /// Local version frontier observed by the verifier.
        local_version: Vec<DocHistoryVersionEntry>,
    },
}

/// Event for [`DocHistoryVerificationState`].
#[derive(Debug, Clone, PartialEq)]
pub enum DocHistoryVerificationEvent {
    /// Start a new verification run.
    Requested {
        /// Run tag.
        run: f64,
    },
    /// Progress update for `run`.
    Progressed {
        /// Run tag.
        run: f64,
    },
    /// Verification settled for `run`.
    Settled {
        /// Run tag.
        run: f64,
        /// Classified result.
        result: DocHistoryVerificationResult,
    },
    /// Verification threw an error for `run`.
    Failed {
        /// Run tag.
        run: f64,
        /// Error message.
        message: String,
    },
    /// Capture was closed or replaced.
    CaptureChanged,
}

/// Side effect the caller runs when entering the returned verification state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DocHistoryVerificationEffect {
    /// Abort the run previously held by the state (`state.run`).
    AbortStateRun,
    /// Close the signed replay previously held by the state (`state.signed`).
    CloseStateSigned,
    /// Close the signed replay carried by the rejected/outdated event (`event.result.signed`).
    CloseEventSigned,
}

/// Transition step for [`DocHistoryVerificationState`].
#[derive(Debug, Clone, PartialEq)]
pub struct DocHistoryVerificationStep {
    /// Resulting state.
    pub state: DocHistoryVerificationState,
    /// Effects to run on entering `state`.
    pub effects: Vec<DocHistoryVerificationEffect>,
    /// Copy `event.progress` into the `checking` state.
    pub use_event_progress: bool,
    /// Copy `event.result` report (and `signed` if mismatch) into the settled state.
    pub use_event_result: bool,
    /// Whether the state reference changed.
    pub changed: bool,
}

fn leave_effects(state: &DocHistoryVerificationState) -> Vec<DocHistoryVerificationEffect> {
    match state {
        DocHistoryVerificationState::Checking { .. } => {
            vec![DocHistoryVerificationEffect::AbortStateRun]
        }
        DocHistoryVerificationState::Mismatch { .. } => {
            vec![DocHistoryVerificationEffect::CloseStateSigned]
        }
        _ => Vec::new(),
    }
}

fn dropped_effects(result: &DocHistoryVerificationResult) -> Vec<DocHistoryVerificationEffect> {
    if matches!(result, DocHistoryVerificationResult::Mismatch { .. }) {
        vec![DocHistoryVerificationEffect::CloseEventSigned]
    } else {
        Vec::new()
    }
}

fn verification_unchanged(
    state: DocHistoryVerificationState,
    effects: Vec<DocHistoryVerificationEffect>,
) -> DocHistoryVerificationStep {
    DocHistoryVerificationStep {
        state,
        effects,
        use_event_progress: false,
        use_event_result: false,
        changed: false,
    }
}

/// Pure transition for `documentHistoryVerificationMachine.ts`.
#[must_use]
pub fn transition_document_history_verification(
    state: DocHistoryVerificationState,
    event: DocHistoryVerificationEvent,
) -> DocHistoryVerificationStep {
    match event {
        DocHistoryVerificationEvent::Requested { run } => {
            let effects = leave_effects(&state);
            DocHistoryVerificationStep {
                state: DocHistoryVerificationState::Checking {
                    run,
                    capture_version: Vec::new(),
                },
                effects,
                use_event_progress: false,
                use_event_result: false,
                changed: true,
            }
        }
        DocHistoryVerificationEvent::Progressed { run: ev_run } => {
            if matches!(
                state,
                DocHistoryVerificationState::Checking { run, .. } if same_js_number(run, ev_run)
            ) {
                DocHistoryVerificationStep {
                    state,
                    effects: Vec::new(),
                    use_event_progress: true,
                    use_event_result: false,
                    changed: true,
                }
            } else {
                verification_unchanged(state, Vec::new())
            }
        }
        DocHistoryVerificationEvent::Settled {
            run: ev_run,
            result,
        } => match state {
            DocHistoryVerificationState::Checking {
                run,
                capture_version,
            } if same_js_number(run, ev_run) => settle_running_check(run, &capture_version, result),
            other => verification_unchanged(other, dropped_effects(&result)),
        },
        DocHistoryVerificationEvent::Failed {
            run: ev_run,
            message,
        } => {
            if matches!(
                state,
                DocHistoryVerificationState::Checking { run, .. } if same_js_number(run, ev_run)
            ) {
                DocHistoryVerificationStep {
                    state: DocHistoryVerificationState::Failed {
                        run: ev_run,
                        message,
                    },
                    effects: Vec::new(),
                    use_event_progress: false,
                    use_event_result: false,
                    changed: true,
                }
            } else {
                verification_unchanged(state, Vec::new())
            }
        }
        DocHistoryVerificationEvent::CaptureChanged => {
            if matches!(state, DocHistoryVerificationState::Idle) {
                verification_unchanged(state, Vec::new())
            } else {
                let effects = leave_effects(&state);
                DocHistoryVerificationStep {
                    state: DocHistoryVerificationState::Idle,
                    effects,
                    use_event_progress: false,
                    use_event_result: false,
                    changed: true,
                }
            }
        }
    }
}

fn settle_running_check(
    run: f64,
    capture_version: &[DocHistoryVersionEntry],
    result: DocHistoryVerificationResult,
) -> DocHistoryVerificationStep {
    match result {
        DocHistoryVerificationResult::Null => DocHistoryVerificationStep {
            state: DocHistoryVerificationState::Unavailable {
                run,
                reason: "interrupted".to_owned(),
                content_key_epoch: None,
            },
            effects: Vec::new(),
            use_event_progress: false,
            use_event_result: false,
            changed: true,
        },
        DocHistoryVerificationResult::UnavailablePlain { reason } => DocHistoryVerificationStep {
            state: DocHistoryVerificationState::Unavailable {
                run,
                reason,
                content_key_epoch: None,
            },
            effects: Vec::new(),
            use_event_progress: false,
            use_event_result: false,
            changed: true,
        },
        DocHistoryVerificationResult::UnavailableEpochUnreachable { content_key_epoch } => {
            DocHistoryVerificationStep {
                state: DocHistoryVerificationState::Unavailable {
                    run,
                    reason: "epoch_key_unreachable".to_owned(),
                    content_key_epoch: Some(content_key_epoch),
                },
                effects: Vec::new(),
                use_event_progress: false,
                use_event_result: false,
                changed: true,
            }
        }
        DocHistoryVerificationResult::Verified { local_version } => {
            if !is_same_history_version(&local_version, capture_version) {
                return DocHistoryVerificationStep {
                    state: DocHistoryVerificationState::Unavailable {
                        run,
                        reason: "capture_outdated".to_owned(),
                        content_key_epoch: None,
                    },
                    effects: Vec::new(),
                    use_event_progress: false,
                    use_event_result: false,
                    changed: true,
                };
            }
            DocHistoryVerificationStep {
                state: DocHistoryVerificationState::Verified { run },
                effects: Vec::new(),
                use_event_progress: false,
                use_event_result: true,
                changed: true,
            }
        }
        DocHistoryVerificationResult::Mismatch { local_version } => {
            if !is_same_history_version(&local_version, capture_version) {
                return DocHistoryVerificationStep {
                    state: DocHistoryVerificationState::Unavailable {
                        run,
                        reason: "capture_outdated".to_owned(),
                        content_key_epoch: None,
                    },
                    effects: vec![DocHistoryVerificationEffect::CloseEventSigned],
                    use_event_progress: false,
                    use_event_result: false,
                    changed: true,
                };
            }
            DocHistoryVerificationStep {
                state: DocHistoryVerificationState::Mismatch { run },
                effects: Vec::new(),
                use_event_progress: false,
                use_event_result: true,
                changed: true,
            }
        }
    }
}
