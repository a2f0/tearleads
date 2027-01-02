//! Reconnect refresh backoff and tree catch-up state machines.

/// Initial reconnect refresh backoff delay in milliseconds.
pub const RECONNECT_FIRST_DELAY_MS: f64 = 1_000.0;
/// Maximum reconnect refresh backoff delay in milliseconds.
pub const RECONNECT_MAX_RETRY_MS: f64 = 60_000.0;
/// Proof refusal threshold before deferring reconnect refresh.
pub const RECONNECT_PROOF_REFUSAL_LIMIT: u32 = 3;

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
