//! Sans-I/O reconciliation state machines for shared refresh, unacknowledged
//! periodic catch-up, and owed discovery resumption.
//!
//! Aligned with `formal/tla/document-sync/DiscoveryLaneResumption.tla` and
//! `formal/tla/local-trust/UnacknowledgedInput.tla`.
//!
//! ### `SharedRefreshState` transition table
//! | state    | event    | next                                   |
//! | -------- | -------- | -------------------------------------- |
//! | queued   | joined   | queued(waiters + 1)                    |
//! | running  | joined   | running(waiters + 1)                   |
//! | queued   | withdrew | queued(waiters - 1), or stopping at 0  |
//! | running  | withdrew | running(waiters - 1), or stopping at 0 |
//! | queued   | started  | running(waiters)                       |
//! | stopping | started  | stopping (never runs)                  |
//! | any      | settled  | settled                                |
//!
//! ### `UnacknowledgedCatchUpState` transition table
//! | state     | event                        | next          | effect   |
//! | --------- | ---------------------------- | ------------- | -------- |
//! | stopped   | start(eligible)              | scheduled     | schedule |
//! | stopped   | start(!eligible)             | idle          | none     |
//! | idle      | evaluate(eligible)           | scheduled     | schedule |
//! | idle      | sweep-started                | running       | none     |
//! | scheduled | evaluate(!eligible)          | idle          | cancel   |
//! | scheduled | sweep-started                | running       | cancel   |
//! | scheduled | timer-fired(eligible)        | running       | run      |
//! | scheduled | timer-fired(!eligible)       | idle          | none     |
//! | scheduled | stop                         | stopped       | cancel   |
//! | running   | sweep-settled(same, elig)    | scheduled     | schedule |
//! | running   | sweep-settled(same, !elig)   | idle          | none     |
//!
//! ### `OwedDiscoveryResumeState` transition table
//! | state                    | event                              | next                     | resume |
//! | ------------------------ | ---------------------------------- | ------------------------ | ------ |
//! | awaiting-hydration       | hydrated(ack)                      | done                     | false  |
//! | awaiting-hydration       | hydrated(!ack, Some(a))            | awaiting-ack(a)          | false  |
//! | awaiting-hydration       | hydrated(!ack, None)               | done                     | true   |
//! | awaiting-ack(a)          | runtime(same pending attempt a)    | unchanged                | false  |
//! | awaiting-ack(a)          | runtime(settled, ack)              | done                     | false  |
//! | awaiting-ack(a)          | runtime(ended/replaced, !ack)      | done                     | true   |
//! | any                      | reset                              | awaiting-hydration       | false  |

/// Lifecycle state of a shared reconciliation refresh.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SharedRefreshState {
    /// Queued behind an earlier refresh with `waiters` callers waiting.
    Queued {
        /// Number of active callers.
        waiters: u32,
    },
    /// Actively running with `waiters` callers waiting.
    Running {
        /// Number of active callers.
        waiters: u32,
    },
    /// Every caller withdrew; stops at the next safe boundary.
    Stopping,
    /// Completed and settled.
    Settled,
}

/// Event driving [`transition_shared_refresh`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SharedRefreshEvent {
    /// Another caller joined this refresh.
    Joined,
    /// One caller withdrew via its abort signal.
    Withdrew,
    /// Queued refresh began executing.
    Started,
    /// Refresh finished.
    Settled,
}

/// Pure transition for [`SharedRefreshState`].
#[must_use]
pub const fn transition_shared_refresh(
    state: SharedRefreshState,
    event: SharedRefreshEvent,
) -> SharedRefreshState {
    match event {
        SharedRefreshEvent::Joined => match state {
            SharedRefreshState::Queued { waiters } => SharedRefreshState::Queued {
                waiters: waiters.saturating_add(1),
            },
            SharedRefreshState::Running { waiters } => SharedRefreshState::Running {
                waiters: waiters.saturating_add(1),
            },
            SharedRefreshState::Stopping | SharedRefreshState::Settled => state,
        },
        SharedRefreshEvent::Withdrew => match state {
            SharedRefreshState::Queued { waiters } => {
                if waiters <= 1 {
                    SharedRefreshState::Stopping
                } else {
                    SharedRefreshState::Queued {
                        waiters: waiters - 1,
                    }
                }
            }
            SharedRefreshState::Running { waiters } => {
                if waiters <= 1 {
                    SharedRefreshState::Stopping
                } else {
                    SharedRefreshState::Running {
                        waiters: waiters - 1,
                    }
                }
            }
            SharedRefreshState::Stopping | SharedRefreshState::Settled => state,
        },
        SharedRefreshEvent::Started => match state {
            SharedRefreshState::Queued { waiters } => SharedRefreshState::Running { waiters },
            _ => state,
        },
        SharedRefreshEvent::Settled => SharedRefreshState::Settled,
    }
}

/// Periodic catch-up scheduler state while realtime is unacknowledged.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnacknowledgedCatchUpState {
    /// Service stopped.
    Stopped,
    /// Running but ineligible for periodic polling.
    Idle,
    /// Periodic catch-up timer is armed.
    Scheduled,
    /// A sweep tagged with `run_id` is in flight.
    Running {
        /// Identifier of the current sweep run.
        run_id: u64,
    },
}

/// Event driving [`transition_unacknowledged_catch_up`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnacknowledgedCatchUpEvent {
    /// Service started.
    Start {
        /// Whether periodic polling is currently eligible.
        eligible: bool,
    },
    /// Eligibility inputs changed.
    Evaluate {
        /// Whether periodic polling is currently eligible.
        eligible: bool,
    },
    /// An external or periodic sweep started.
    SweepStarted {
        /// Run identifier.
        run_id: u64,
    },
    /// Scheduled polling timer fired.
    TimerFired {
        /// Whether periodic polling is still eligible.
        eligible: bool,
        /// Fresh run identifier to use if eligible.
        run_id: u64,
    },
    /// Sweep `run_id` settled.
    SweepSettled {
        /// Whether periodic polling is currently eligible.
        eligible: bool,
        /// Settled run identifier.
        run_id: u64,
    },
    /// Service stopped.
    Stop,
}

/// Side effect emitted by [`transition_unacknowledged_catch_up`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnacknowledgedCatchUpEffect {
    /// No timer or sweep action needed.
    None,
    /// Arm the periodic catch-up timer.
    Schedule,
    /// Cancel any armed timer.
    Cancel,
    /// Run one catch-up sweep now.
    Run,
}

const fn schedule_or_idle(
    eligible: bool,
) -> (UnacknowledgedCatchUpState, UnacknowledgedCatchUpEffect) {
    if eligible {
        (
            UnacknowledgedCatchUpState::Scheduled,
            UnacknowledgedCatchUpEffect::Schedule,
        )
    } else {
        (
            UnacknowledgedCatchUpState::Idle,
            UnacknowledgedCatchUpEffect::None,
        )
    }
}

/// Pure transition for [`UnacknowledgedCatchUpState`].
#[must_use]
pub const fn transition_unacknowledged_catch_up(
    state: UnacknowledgedCatchUpState,
    event: UnacknowledgedCatchUpEvent,
) -> (UnacknowledgedCatchUpState, UnacknowledgedCatchUpEffect) {
    if matches!(event, UnacknowledgedCatchUpEvent::Stop) {
        let effect = if matches!(state, UnacknowledgedCatchUpState::Scheduled) {
            UnacknowledgedCatchUpEffect::Cancel
        } else {
            UnacknowledgedCatchUpEffect::None
        };
        return (UnacknowledgedCatchUpState::Stopped, effect);
    }

    match state {
        UnacknowledgedCatchUpState::Stopped => match event {
            UnacknowledgedCatchUpEvent::Start { eligible } => schedule_or_idle(eligible),
            _ => (state, UnacknowledgedCatchUpEffect::None),
        },
        UnacknowledgedCatchUpState::Idle => match event {
            UnacknowledgedCatchUpEvent::Evaluate { eligible } => schedule_or_idle(eligible),
            UnacknowledgedCatchUpEvent::SweepStarted { run_id } => (
                UnacknowledgedCatchUpState::Running { run_id },
                UnacknowledgedCatchUpEffect::None,
            ),
            _ => (state, UnacknowledgedCatchUpEffect::None),
        },
        UnacknowledgedCatchUpState::Scheduled => match event {
            UnacknowledgedCatchUpEvent::Evaluate { eligible } => {
                if eligible {
                    (state, UnacknowledgedCatchUpEffect::None)
                } else {
                    (
                        UnacknowledgedCatchUpState::Idle,
                        UnacknowledgedCatchUpEffect::Cancel,
                    )
                }
            }
            UnacknowledgedCatchUpEvent::SweepStarted { run_id } => (
                UnacknowledgedCatchUpState::Running { run_id },
                UnacknowledgedCatchUpEffect::Cancel,
            ),
            UnacknowledgedCatchUpEvent::TimerFired { eligible, run_id } => {
                if eligible {
                    (
                        UnacknowledgedCatchUpState::Running { run_id },
                        UnacknowledgedCatchUpEffect::Run,
                    )
                } else {
                    (
                        UnacknowledgedCatchUpState::Idle,
                        UnacknowledgedCatchUpEffect::None,
                    )
                }
            }
            _ => (state, UnacknowledgedCatchUpEffect::None),
        },
        UnacknowledgedCatchUpState::Running { run_id: active } => match event {
            UnacknowledgedCatchUpEvent::SweepStarted { run_id } => (
                UnacknowledgedCatchUpState::Running { run_id },
                UnacknowledgedCatchUpEffect::None,
            ),
            UnacknowledgedCatchUpEvent::SweepSettled { eligible, run_id } if active == run_id => {
                schedule_or_idle(eligible)
            }
            _ => (state, UnacknowledgedCatchUpEffect::None),
        },
    }
}

/// State deciding when startup resumes document lanes left owed by an earlier boot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OwedDiscoveryResumeState {
    /// Waiting for local hydration to complete.
    AwaitingHydration,
    /// Waiting for connect attempt `attempt` to either acknowledge or end.
    AwaitingAcknowledgement {
        /// Connect attempt generation being awaited.
        attempt: u64,
    },
    /// Owed discovery resume was handed off or triggered.
    Done,
}

/// Event driving [`transition_owed_discovery_resume`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OwedDiscoveryResumeEvent {
    /// Local tree hydrated.
    Hydrated {
        /// Whether realtime acknowledgement is already latched.
        acknowledged: bool,
        /// Active connect attempt generation, if one is in flight.
        pending_connect_attempt: Option<u64>,
    },
    /// Runtime observed connection state change.
    Runtime {
        /// Whether realtime acknowledgement is latched.
        acknowledged: bool,
        /// Active connect attempt generation, if one is in flight.
        pending_connect_attempt: Option<u64>,
    },
    /// Scope rotated or reset.
    Reset,
}

/// Pure transition for [`OwedDiscoveryResumeState`], returning `(next_state, resume)`.
#[must_use]
pub const fn transition_owed_discovery_resume(
    state: OwedDiscoveryResumeState,
    event: OwedDiscoveryResumeEvent,
) -> (OwedDiscoveryResumeState, bool) {
    match event {
        OwedDiscoveryResumeEvent::Reset => (OwedDiscoveryResumeState::AwaitingHydration, false),
        OwedDiscoveryResumeEvent::Hydrated {
            acknowledged,
            pending_connect_attempt,
        } => {
            if !matches!(state, OwedDiscoveryResumeState::AwaitingHydration) {
                return (state, false);
            }
            if acknowledged {
                return (OwedDiscoveryResumeState::Done, false);
            }
            match pending_connect_attempt {
                Some(attempt) => (
                    OwedDiscoveryResumeState::AwaitingAcknowledgement { attempt },
                    false,
                ),
                None => (OwedDiscoveryResumeState::Done, true),
            }
        }
        OwedDiscoveryResumeEvent::Runtime {
            acknowledged,
            pending_connect_attempt,
        } => {
            let OwedDiscoveryResumeState::AwaitingAcknowledgement { attempt } = state else {
                return (state, false);
            };
            // Matches `connectAttemptWaitMachine.observe`: while the same connect
            // attempt is still pending, stay waiting regardless of `acknowledged`.
            if matches!(pending_connect_attempt, Some(pending) if pending == attempt) {
                return (state, false);
            }
            if acknowledged {
                (OwedDiscoveryResumeState::Done, false)
            } else {
                (OwedDiscoveryResumeState::Done, true)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_refresh_unacknowledged_and_owed_discovery_follow_tables() {
        let q1 = transition_shared_refresh(
            SharedRefreshState::Queued { waiters: 0 },
            SharedRefreshEvent::Joined,
        );
        let r1 = transition_shared_refresh(q1, SharedRefreshEvent::Started);
        assert_eq!(r1, SharedRefreshState::Running { waiters: 1 });
        assert_eq!(
            transition_shared_refresh(r1, SharedRefreshEvent::Withdrew),
            SharedRefreshState::Stopping
        );

        let (u1, e1) = transition_unacknowledged_catch_up(
            UnacknowledgedCatchUpState::Stopped,
            UnacknowledgedCatchUpEvent::Start { eligible: true },
        );
        assert_eq!(u1, UnacknowledgedCatchUpState::Scheduled);
        assert_eq!(e1, UnacknowledgedCatchUpEffect::Schedule);
        let (u2, e2) = transition_unacknowledged_catch_up(
            u1,
            UnacknowledgedCatchUpEvent::TimerFired {
                eligible: true,
                run_id: 7,
            },
        );
        assert_eq!(u2, UnacknowledgedCatchUpState::Running { run_id: 7 });
        assert_eq!(e2, UnacknowledgedCatchUpEffect::Run);

        let (o1, r_o1) = transition_owed_discovery_resume(
            OwedDiscoveryResumeState::AwaitingHydration,
            OwedDiscoveryResumeEvent::Hydrated {
                acknowledged: false,
                pending_connect_attempt: Some(3),
            },
        );
        assert!(!r_o1);
        assert_eq!(
            o1,
            OwedDiscoveryResumeState::AwaitingAcknowledgement { attempt: 3 }
        );
        // Same pending attempt stays waiting even if `acknowledged` is true.
        let (o_same, r_same) = transition_owed_discovery_resume(
            o1,
            OwedDiscoveryResumeEvent::Runtime {
                acknowledged: true,
                pending_connect_attempt: Some(3),
            },
        );
        assert!(!r_same);
        assert_eq!(o_same, o1);
        let (o2, r_o2) = transition_owed_discovery_resume(
            o1,
            OwedDiscoveryResumeEvent::Runtime {
                acknowledged: false,
                pending_connect_attempt: Some(4),
            },
        );
        assert!(r_o2);
        assert_eq!(o2, OwedDiscoveryResumeState::Done);
    }
}
