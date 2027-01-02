//! Device-reset gate, root container bootstrap, provisioned system-container
//! pull, and system bootstrap state machines.

/// Maximum root-lane listings sent by one provisioned system-container poll.
pub const PROVISIONED_PULL_LISTING_LIMIT: u32 = 2;
/// Maximum interval ticks allowed before abandoning a provisioned pull.
pub const PROVISIONED_PULL_TICK_LIMIT: u32 = 40;

/// Page-level device reset gate (`deviceResetGateState.ts`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeviceResetGateState {
    /// Waiting for the app-pages lock before mounting the app.
    Joining,
    /// App-pages lock acquired; normal rendering permitted.
    Ready,
    /// Device wipe in progress.
    Resetting,
    /// Device wipe failed with diagnostic message.
    Failed {
        /// Failure detail.
        message: String,
    },
    /// Another page requested or completed a reset; block mounting.
    ResetElsewhere,
}

/// Event for [`DeviceResetGateState`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeviceResetGateEvent {
    /// App-pages lock was acquired; `reset_requested` tells whether a wipe waited.
    PageLockHeld {
        /// Whether a reset was requested while joining.
        reset_requested: bool,
    },
    /// Local wipe finished; rejoin like a fresh page.
    ResetCompleted,
    /// Local wipe failed.
    ResetFailed {
        /// Error message.
        message: String,
    },
}

/// Pure transition for [`DeviceResetGateState`]. Returns `(next, changed)`.
#[must_use]
pub fn transition_device_reset_gate(
    state: DeviceResetGateState,
    event: DeviceResetGateEvent,
) -> (DeviceResetGateState, bool) {
    use DeviceResetGateEvent as Event;
    use DeviceResetGateState as State;

    let next = match (state, event) {
        (State::Joining, Event::PageLockHeld { reset_requested }) => {
            if reset_requested {
                State::ResetElsewhere
            } else {
                State::Ready
            }
        }
        (State::Resetting, Event::ResetCompleted) => State::Joining,
        (State::Resetting, Event::ResetFailed { message }) => State::Failed { message },
        (state, _) => return (state, false),
    };
    (next, true)
}

/// Root container bootstrap phase (`rootBootstrapMachine.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RootBootstrapStatus {
    /// No bootstrap attempt held.
    Idle,
    /// Bootstrap running for the held attempt.
    Running,
    /// Paused after SQLite busy refusal behind another tab's transaction.
    WaitingBusy,
    /// Finished for the held attempt so identical inputs never re-bootstrap.
    Settled,
}

/// Event for [`RootBootstrapStatus`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RootBootstrapEvent {
    /// Start bootstrapping for new inputs.
    Start,
    /// Provider still needs a root container for the held attempt.
    Wanted {
        /// Whether event attempt equals state attempt.
        same_attempt: bool,
    },
    /// Root container appeared, DB went away, or provider unmounted.
    Lapse,
    /// Signing key went away; restart session.
    Reset,
    /// Bootstrap settled cleanly.
    Settled {
        /// Whether event attempt equals running attempt.
        same_attempt: bool,
    },
    /// Bootstrap hit SQLite busy refusal.
    Busy {
        /// Whether event attempt equals running attempt.
        same_attempt: bool,
    },
    /// Bootstrap failed non-busily.
    Failed {
        /// Whether event attempt equals running attempt.
        same_attempt: bool,
    },
    /// Busy pause timer elapsed.
    BusyPauseEnded {
        /// Whether event attempt equals waiting attempt.
        same_attempt: bool,
    },
}

/// Output of [`transition_root_bootstrap`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RootBootstrapTransition {
    /// Next status.
    pub status: RootBootstrapStatus,
    /// Whether `Running` is still wanted.
    pub wanted: bool,
    /// Whether caller adopts the event's attempt object.
    pub use_event_attempt: bool,
    /// Whether state changed.
    pub changed: bool,
}

/// Pure transition for root container bootstrap.
#[must_use]
pub fn transition_root_bootstrap(
    status: RootBootstrapStatus,
    wanted: bool,
    event: RootBootstrapEvent,
) -> RootBootstrapTransition {
    use RootBootstrapEvent as Event;
    use RootBootstrapStatus as Status;

    let next = match (status, event) {
        (_, Event::Start) | (Status::WaitingBusy, Event::BusyPauseEnded { same_attempt: true }) => {
            Some((Status::Running, true))
        }
        (Status::Running, Event::Wanted { same_attempt: true }) if !wanted => {
            Some((Status::Running, true))
        }
        (Status::Running, Event::Lapse) => Some((Status::Running, false)),
        (Status::Running, Event::Settled { same_attempt: true }) => Some((Status::Settled, false)),
        (Status::Running, Event::Busy { same_attempt: true }) if wanted => {
            Some((Status::WaitingBusy, false))
        }
        (_, Event::Reset)
        | (Status::WaitingBusy, Event::Lapse)
        | (
            Status::Running,
            Event::Busy { same_attempt: true } | Event::Failed { same_attempt: true },
        ) => Some((Status::Idle, false)),
        _ => None,
    };
    let changed = next.is_some();
    let (status, wanted) = next.unwrap_or((status, wanted));
    RootBootstrapTransition {
        status,
        wanted,
        use_event_attempt: matches!(event, Event::Start),
        changed,
    }
}

/// Provisioned system-container poll status (`provisionedPullMachine.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProvisionedPullStatus {
    /// No active effect sequence; retains spent budget.
    Idle,
    /// Re-reading local SQLite before deciding whether to poll.
    Surfacing,
    /// Polling timer active.
    Polling,
    /// All provisioned slots are present.
    Settled,
    /// Listing or tick budget exhausted with slots still missing.
    Abandoned,
}

/// Event for [`ProvisionedPullStatus`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProvisionedPullEvent {
    /// Start a new effect sequence.
    Start,
    /// Cancel the active effect sequence.
    Cancel {
        /// Whether event sequence matches active sequence.
        same_sequence: bool,
    },
    /// Local SQLite re-read finished.
    Surfaced {
        /// Whether event sequence matches active sequence.
        same_sequence: bool,
        /// Whether any provisioned slots are still missing.
        has_missing_slots: bool,
    },
    /// Poll timer fired (or polling began).
    Tick {
        /// Whether event sequence matches active sequence.
        same_sequence: bool,
        /// Whether any provisioned slots are still missing.
        has_missing_slots: bool,
    },
    /// In-flight pull settled.
    PullSettled {
        /// Whether event pull matches the in-flight pull.
        same_pull: bool,
        /// Whether the pull reached the listing path.
        listed: bool,
    },
}

/// Output of [`transition_provisioned_pull`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(
    clippy::struct_excessive_bools,
    reason = "explicit transition flags keep JS object tags outside WASM"
)]
pub struct ProvisionedPullTransition {
    /// Resulting status.
    pub status: ProvisionedPullStatus,
    /// Settled listings count.
    pub listings: u32,
    /// Whether a pull is currently in flight.
    pub has_pull: bool,
    /// Interval ticks consumed.
    pub ticks: u32,
    /// Whether caller adopts the event's `sequence` tag.
    pub use_event_sequence: bool,
    /// Whether caller adopts the event's `pull` tag.
    pub use_event_pull: bool,
    /// Whether caller adopts the event's `missingSlots` list.
    pub use_event_missing_slots: bool,
    /// Whether state changed.
    pub changed: bool,
}

const fn pull_budget_spent(listings: u32, ticks: u32) -> bool {
    listings >= PROVISIONED_PULL_LISTING_LIMIT || ticks >= PROVISIONED_PULL_TICK_LIMIT
}

const fn pull_transition(
    status: ProvisionedPullStatus,
    listings: u32,
    has_pull: bool,
    ticks: u32,
) -> ProvisionedPullTransition {
    ProvisionedPullTransition {
        status,
        listings,
        has_pull,
        ticks,
        use_event_sequence: false,
        use_event_pull: false,
        use_event_missing_slots: false,
        changed: true,
    }
}

const fn settle_or_abandon_pull(
    listings: u32,
    ticks: u32,
    has_missing_slots: bool,
) -> Option<ProvisionedPullTransition> {
    if !has_missing_slots {
        return Some(pull_transition(ProvisionedPullStatus::Settled, 0, false, 0));
    }
    if pull_budget_spent(listings, ticks) {
        return Some(ProvisionedPullTransition {
            use_event_missing_slots: true,
            ..pull_transition(ProvisionedPullStatus::Abandoned, listings, false, 0)
        });
    }
    None
}

/// Pure transition for provisioned system-container polling.
#[must_use]
pub fn transition_provisioned_pull(
    status: ProvisionedPullStatus,
    listings: u32,
    has_pull: bool,
    ticks: u32,
    event: ProvisionedPullEvent,
) -> ProvisionedPullTransition {
    use ProvisionedPullEvent as Event;
    use ProvisionedPullStatus as Status;
    use ProvisionedPullTransition as Transition;

    let enter = |status| pull_transition(status, listings, has_pull, ticks);
    match (status, event) {
        (Status::Settled, Event::Start) => Transition {
            use_event_sequence: true,
            ..pull_transition(Status::Surfacing, 0, false, 0)
        },
        (Status::Idle | Status::Surfacing | Status::Polling, Event::Start) => Transition {
            use_event_sequence: true,
            ..enter(Status::Surfacing)
        },
        (
            Status::Surfacing | Status::Polling,
            Event::Cancel {
                same_sequence: true,
            },
        ) => enter(Status::Idle),
        (
            Status::Surfacing,
            Event::Surfaced {
                same_sequence: true,
                has_missing_slots,
            },
        ) => settle_or_abandon_pull(listings, ticks, has_missing_slots)
            .unwrap_or_else(|| enter(Status::Polling)),
        (
            Status::Polling,
            Event::Tick {
                same_sequence: true,
                has_missing_slots,
            },
        ) => settle_or_abandon_pull(listings, ticks, has_missing_slots).unwrap_or_else(|| {
            Transition {
                use_event_pull: !has_pull,
                ..pull_transition(Status::Polling, listings, true, ticks.saturating_add(1))
            }
        }),
        (
            Status::Idle | Status::Surfacing | Status::Polling,
            Event::PullSettled {
                same_pull: true,
                listed,
            },
        ) if has_pull => {
            let listings = listings.saturating_add(u32::from(listed));
            pull_transition(status, listings, false, ticks)
        }
        _ => Transition {
            changed: false,
            ..enter(status)
        },
    }
}
