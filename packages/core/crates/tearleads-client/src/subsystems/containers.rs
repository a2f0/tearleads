//! Container hydration, reconnect refresh backoff, tree catch-up vouching, and
//! shared connect-attempt wait state machines.

use super::same_js_number;

/// Initial reconnect refresh backoff delay in milliseconds.
pub const RECONNECT_FIRST_DELAY_MS: f64 = 1_000.0;
/// Maximum reconnect refresh backoff delay in milliseconds.
pub const RECONNECT_MAX_RETRY_MS: f64 = 60_000.0;
/// Proof refusal threshold before deferring reconnect refresh.
pub const RECONNECT_PROOF_REFUSAL_LIMIT: u32 = 3;

/// Shared connect-attempt wait state (`connectAttemptWaitMachine.ts`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum ConnectAttemptWaitState {
    /// No request waiting or yielded.
    None,
    /// Holding a request until connect attempt `attempt` settles.
    Waiting {
        /// Monotonic connect attempt number.
        attempt: f64,
    },
    /// Yielded to acknowledged work; released only if acknowledgement is lost.
    Yielded,
}

/// Event for [`ConnectAttemptWaitState`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum ConnectAttemptWaitEvent {
    /// Hold a new request if `pending_connect_attempt` is in flight; else release immediately.
    Hold {
        /// Current pending connect attempt, if any.
        pending_connect_attempt: Option<f64>,
    },
    /// Yield a request behind acknowledged work.
    Yield,
    /// Observe connection state while waiting.
    Observe {
        /// Pending connect attempt, if any.
        pending_connect_attempt: Option<f64>,
        /// Whether acknowledged work is owed or already done.
        acknowledged: bool,
    },
    /// Acknowledged work completed.
    Covered,
    /// Acknowledged work lost before completing.
    AcknowledgementLost,
    /// Reset connection scope.
    Reset,
}

/// Which request (if any) a connect-attempt wait transition releases.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnectAttemptReleaseSource {
    /// Nothing released.
    None,
    /// Release the request carried by the `Hold` event.
    EventRequest,
    /// Release the request previously held by the state.
    StateRequest,
}

/// Result of one [`ConnectAttemptWaitState`] transition.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ConnectAttemptWaitTransition {
    /// Resulting state.
    pub next: ConnectAttemptWaitState,
    /// Whether the new state adopts the request from the event (`Hold`/`Yield`).
    pub use_event_request: bool,
    /// Released request source, if any.
    pub release_source: ConnectAttemptReleaseSource,
    /// Whether state changed.
    pub changed: bool,
}

impl ConnectAttemptWaitTransition {
    const fn stay(state: ConnectAttemptWaitState) -> Self {
        Self {
            next: state,
            use_event_request: false,
            release_source: ConnectAttemptReleaseSource::None,
            changed: false,
        }
    }

    const fn move_to(
        next: ConnectAttemptWaitState,
        use_event_request: bool,
        release_source: ConnectAttemptReleaseSource,
    ) -> Self {
        Self {
            next,
            use_event_request,
            release_source,
            changed: true,
        }
    }
}

/// Pure transition for the shared connect-attempt wait gate.
#[must_use]
pub fn transition_connect_attempt_wait(
    state: ConnectAttemptWaitState,
    event: ConnectAttemptWaitEvent,
) -> ConnectAttemptWaitTransition {
    match event {
        ConnectAttemptWaitEvent::Hold {
            pending_connect_attempt,
        } => {
            if !matches!(state, ConnectAttemptWaitState::None) {
                return ConnectAttemptWaitTransition::stay(state);
            }
            match pending_connect_attempt {
                None => ConnectAttemptWaitTransition {
                    next: ConnectAttemptWaitState::None,
                    use_event_request: false,
                    release_source: ConnectAttemptReleaseSource::EventRequest,
                    changed: false,
                },
                Some(attempt) => ConnectAttemptWaitTransition::move_to(
                    ConnectAttemptWaitState::Waiting { attempt },
                    true,
                    ConnectAttemptReleaseSource::None,
                ),
            }
        }
        ConnectAttemptWaitEvent::Yield => {
            if matches!(state, ConnectAttemptWaitState::None) {
                ConnectAttemptWaitTransition::move_to(
                    ConnectAttemptWaitState::Yielded,
                    true,
                    ConnectAttemptReleaseSource::None,
                )
            } else {
                ConnectAttemptWaitTransition::stay(state)
            }
        }
        ConnectAttemptWaitEvent::Observe {
            pending_connect_attempt,
            acknowledged,
        } => {
            let ConnectAttemptWaitState::Waiting { attempt } = state else {
                return ConnectAttemptWaitTransition::stay(state);
            };
            if pending_connect_attempt.is_some_and(|pending| same_js_number(pending, attempt)) {
                return ConnectAttemptWaitTransition::stay(state);
            }
            if acknowledged {
                ConnectAttemptWaitTransition::move_to(
                    ConnectAttemptWaitState::Yielded,
                    false,
                    ConnectAttemptReleaseSource::None,
                )
            } else {
                ConnectAttemptWaitTransition::move_to(
                    ConnectAttemptWaitState::None,
                    false,
                    ConnectAttemptReleaseSource::StateRequest,
                )
            }
        }
        ConnectAttemptWaitEvent::Covered => {
            if matches!(state, ConnectAttemptWaitState::Yielded) {
                ConnectAttemptWaitTransition::move_to(
                    ConnectAttemptWaitState::None,
                    false,
                    ConnectAttemptReleaseSource::None,
                )
            } else {
                ConnectAttemptWaitTransition::stay(state)
            }
        }
        ConnectAttemptWaitEvent::AcknowledgementLost => {
            if matches!(state, ConnectAttemptWaitState::Yielded) {
                ConnectAttemptWaitTransition::move_to(
                    ConnectAttemptWaitState::None,
                    false,
                    ConnectAttemptReleaseSource::StateRequest,
                )
            } else {
                ConnectAttemptWaitTransition::stay(state)
            }
        }
        ConnectAttemptWaitEvent::Reset => match state {
            ConnectAttemptWaitState::Waiting { .. } => ConnectAttemptWaitTransition::move_to(
                ConnectAttemptWaitState::None,
                false,
                ConnectAttemptReleaseSource::StateRequest,
            ),
            ConnectAttemptWaitState::Yielded => ConnectAttemptWaitTransition::move_to(
                ConnectAttemptWaitState::None,
                false,
                ConnectAttemptReleaseSource::None,
            ),
            ConnectAttemptWaitState::None => ConnectAttemptWaitTransition::stay(state),
        },
    }
}

/// Reconnect container refresh state (`reconnectRefreshMachine.ts`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum ReconnectRefreshState {
    /// No refresh owed.
    Idle,
    /// Deferred after unexpected failure or proof-refusal cap.
    Deferred,
    /// Store disposed; terminal.
    Disposed,
    /// Ready to start a crawl.
    Pending {
        /// Current retry backoff delay in ms.
        delay_ms: f64,
        /// Consecutive proof refusals.
        refusals: u32,
    },
    /// Active crawl in flight.
    Crawling {
        /// Current retry backoff delay in ms.
        delay_ms: f64,
        /// Consecutive proof refusals.
        refusals: u32,
    },
    /// Waiting for retry timer to fire.
    Backoff {
        /// Current retry backoff delay in ms.
        delay_ms: f64,
        /// Consecutive proof refusals.
        refusals: u32,
    },
}

/// Outcome of a reconnect crawl.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReconnectRefreshOutcome {
    /// Every queued lane completed.
    Complete,
    /// Partial progress; retry with reset refusal count.
    Retry,
    /// Proof refusal; increments refusal counter up to cap.
    Refused,
    /// SQLite busy refusal; retries without changing refusal counter.
    Busy,
    /// Unexpected error; defer until next acknowledgement or runtime change.
    UnexpectedFailure,
}

/// Event for [`ReconnectRefreshState`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReconnectRefreshEvent {
    /// Server-events connection acknowledged.
    Acknowledged,
    /// Runtime changed (identity/database reset).
    RuntimeChanged,
    /// Store disposed.
    Disposed,
    /// Crawl started with a new crawl token.
    Start,
    /// Active crawl finished.
    Finish {
        /// Whether event crawl matches current crawl token.
        same_crawl: bool,
        /// Crawl outcome.
        outcome: ReconnectRefreshOutcome,
    },
    /// Backoff retry timer fired.
    Retry {
        /// Whether timer crawl matches current crawl token.
        same_crawl: bool,
    },
}

/// Outcome of one [`ReconnectRefreshState`] transition.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ReconnectRefreshTransition {
    /// Resulting state.
    pub next: ReconnectRefreshState,
    /// Whether caller adopts the `Start` event's crawl token.
    pub use_event_crawl: bool,
    /// Whether state changed.
    pub changed: bool,
}

const FIRST_ATTEMPT: ReconnectRefreshState = ReconnectRefreshState::Pending {
    delay_ms: RECONNECT_FIRST_DELAY_MS,
    refusals: 0,
};

/// Pure transition for reconnect container refresh backoff.
#[must_use]
pub fn transition_reconnect_refresh(
    state: ReconnectRefreshState,
    event: ReconnectRefreshEvent,
) -> ReconnectRefreshTransition {
    let stay = ReconnectRefreshTransition {
        next: state,
        use_event_crawl: false,
        changed: false,
    };
    if matches!(state, ReconnectRefreshState::Disposed) {
        return stay;
    }
    match event {
        ReconnectRefreshEvent::Disposed => ReconnectRefreshTransition {
            next: ReconnectRefreshState::Disposed,
            use_event_crawl: false,
            changed: true,
        },
        ReconnectRefreshEvent::RuntimeChanged => {
            if matches!(state, ReconnectRefreshState::Idle) {
                stay
            } else {
                ReconnectRefreshTransition {
                    next: FIRST_ATTEMPT,
                    use_event_crawl: false,
                    changed: true,
                }
            }
        }
        ReconnectRefreshEvent::Acknowledged => ReconnectRefreshTransition {
            next: FIRST_ATTEMPT,
            use_event_crawl: false,
            changed: true,
        },
        ReconnectRefreshEvent::Start => match state {
            ReconnectRefreshState::Pending { delay_ms, refusals } => ReconnectRefreshTransition {
                next: ReconnectRefreshState::Crawling { delay_ms, refusals },
                use_event_crawl: true,
                changed: true,
            },
            _ => stay,
        },
        ReconnectRefreshEvent::Finish {
            same_crawl,
            outcome,
        } => {
            let ReconnectRefreshState::Crawling { delay_ms, refusals } = state else {
                return stay;
            };
            if !same_crawl {
                return stay;
            }
            let next = match outcome {
                ReconnectRefreshOutcome::Complete => ReconnectRefreshState::Idle,
                ReconnectRefreshOutcome::UnexpectedFailure => ReconnectRefreshState::Deferred,
                ReconnectRefreshOutcome::Busy => {
                    ReconnectRefreshState::Backoff { delay_ms, refusals }
                }
                ReconnectRefreshOutcome::Retry => ReconnectRefreshState::Backoff {
                    delay_ms,
                    refusals: 0,
                },
                ReconnectRefreshOutcome::Refused => {
                    let next_refusals = refusals.saturating_add(1);
                    if next_refusals >= RECONNECT_PROOF_REFUSAL_LIMIT {
                        ReconnectRefreshState::Deferred
                    } else {
                        ReconnectRefreshState::Backoff {
                            delay_ms,
                            refusals: next_refusals,
                        }
                    }
                }
            };
            ReconnectRefreshTransition {
                next,
                use_event_crawl: false,
                changed: true,
            }
        }
        ReconnectRefreshEvent::Retry { same_crawl } => {
            let ReconnectRefreshState::Backoff { delay_ms, refusals } = state else {
                return stay;
            };
            if !same_crawl {
                return stay;
            }
            ReconnectRefreshTransition {
                next: ReconnectRefreshState::Pending {
                    delay_ms: (delay_ms * 2.0).min(RECONNECT_MAX_RETRY_MS),
                    refusals,
                },
                use_event_crawl: false,
                changed: true,
            }
        }
    }
}

/// Tree catch-up vouching status (`treeCatchUpMachine.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TreeCatchUpStatus {
    /// No acknowledged connection yet.
    None,
    /// Crawl owed by an acknowledged connection.
    Owed,
    /// Crawl listed every queued lane; vouches for unserved document lanes.
    Complete,
    /// Crawl did not complete every queued lane.
    Incomplete,
}

/// Pure transition for tree catch-up vouching. Returns `(next, changed)`.
#[must_use]
pub fn transition_tree_catch_up(
    state: TreeCatchUpStatus,
    is_owed_event: bool,
    complete: bool,
) -> (TreeCatchUpStatus, bool) {
    if is_owed_event {
        return (TreeCatchUpStatus::Owed, true);
    }
    match state {
        TreeCatchUpStatus::Owed => {
            let next = if complete {
                TreeCatchUpStatus::Complete
            } else {
                TreeCatchUpStatus::Incomplete
            };
            (next, true)
        }
        TreeCatchUpStatus::Incomplete if complete => (TreeCatchUpStatus::Complete, true),
        _ => (state, false),
    }
}
