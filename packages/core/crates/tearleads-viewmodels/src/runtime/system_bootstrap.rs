//! System container bootstrap state machine (`systemBootstrapMachine.ts`).

/// System container bootstrap phase (`systemBootstrapMachine.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SystemBootstrapStatus {
    /// Disabled.
    Idle,
    /// Waiting for inputs, contacts wake, or busy pause end.
    Waiting,
    /// Provisioning run in flight.
    Running,
    /// Initial and current target provisioning completed.
    Ready,
    /// Current provisioning run failed.
    Error,
    /// A signed-in run could not learn what the account holds; paused
    /// before asking again.
    AwaitingAccount,
}

/// Event for [`SystemBootstrapStatus`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SystemBootstrapEvent {
    /// Provider disabled.
    Disable,
    /// Required inputs missing.
    InputMissing,
    /// Current target already complete.
    TargetComplete,
    /// Provisioning run started.
    RunStarted,
    /// Current run succeeded.
    RunSucceeded,
    /// Current run finished incomplete.
    RunIncomplete,
    /// Current run hit SQLite busy refusal.
    RunBusy,
    /// Busy pause timer ended.
    BusyPauseEnded,
    /// Contacts persisted while waiting/running.
    ContactsPersisted,
    /// Wake notification consumed.
    WakeConsumed,
    /// Current run failed with an error.
    RunFailed,
    /// Current run could not learn what the account holds.
    RunAccountUnknown,
    /// The pause before asking the account again ended.
    AccountPauseEnded,
    /// Current run superseded by newer inputs.
    RunSuperseded {
        /// Whether no newer input is available to start immediately.
        input_missing: bool,
    },
}

/// Current state snapshot input for [`transition_system_bootstrap`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(clippy::struct_excessive_bools)]
pub struct SystemBootstrapSnapshot {
    /// Current status.
    pub status: SystemBootstrapStatus,
    /// Whether initial bootstrap has completed at least once.
    pub has_completed: bool,
    /// Whether `Waiting` carries an attempt record.
    pub has_attempt: bool,
    /// Whether waiting attempt has `busyRetryPending == true`.
    pub busy_retry_pending: bool,
    /// Whether running or waiting attempt has `wakePending == true`.
    pub wake_pending: bool,
}

/// Output of [`transition_system_bootstrap`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(clippy::struct_excessive_bools)]
pub struct SystemBootstrapTransition {
    /// Next status.
    pub status: SystemBootstrapStatus,
    /// Updated `hasCompleted` latch.
    pub has_completed: bool,
    /// Whether `Waiting` carries an attempt object.
    pub has_attempt: bool,
    /// Whether `busyRetryPending` field is present on the waiting attempt.
    pub has_busy_retry_pending: bool,
    /// Value of `busyRetryPending` when present.
    pub busy_retry_pending: bool,
    /// Value of `wakePending`.
    pub wake_pending: bool,
    /// Whether caller adopts the event's `run` tag.
    pub use_event_run: bool,
    /// Whether caller adopts the event's `error` payload.
    pub use_event_error: bool,
    /// Whether state changed.
    pub changed: bool,
}

const fn stay_transition(snap: SystemBootstrapSnapshot) -> SystemBootstrapTransition {
    SystemBootstrapTransition {
        status: snap.status,
        has_completed: snap.has_completed,
        has_attempt: snap.has_attempt,
        has_busy_retry_pending: snap.busy_retry_pending,
        busy_retry_pending: snap.busy_retry_pending,
        wake_pending: snap.wake_pending,
        use_event_run: false,
        use_event_error: false,
        changed: false,
    }
}

const fn simple_transition(
    status: SystemBootstrapStatus,
    has_completed: bool,
    use_event_run: bool,
    use_event_error: bool,
) -> SystemBootstrapTransition {
    SystemBootstrapTransition {
        status,
        has_completed,
        has_attempt: false,
        has_busy_retry_pending: false,
        busy_retry_pending: false,
        wake_pending: false,
        use_event_run,
        use_event_error,
        changed: true,
    }
}

const fn bootstrap_completed(snap: SystemBootstrapSnapshot) -> bool {
    match snap.status {
        SystemBootstrapStatus::Idle => false,
        SystemBootstrapStatus::Ready => true,
        SystemBootstrapStatus::Waiting
        | SystemBootstrapStatus::Running
        | SystemBootstrapStatus::Error
        | SystemBootstrapStatus::AwaitingAccount => snap.has_completed,
    }
}

const fn bootstrap_waiting(snap: SystemBootstrapSnapshot) -> SystemBootstrapTransition {
    if matches!(snap.status, SystemBootstrapStatus::Waiting) && !snap.has_attempt {
        return stay_transition(snap);
    }
    simple_transition(
        SystemBootstrapStatus::Waiting,
        bootstrap_completed(snap),
        false,
        false,
    )
}

const fn transition_waiting_attempt_event(
    snap: SystemBootstrapSnapshot,
    event: SystemBootstrapEvent,
    same_run: bool,
) -> SystemBootstrapTransition {
    match event {
        SystemBootstrapEvent::BusyPauseEnded
            if matches!(snap.status, SystemBootstrapStatus::Waiting)
                && snap.has_attempt
                && same_run
                && snap.busy_retry_pending =>
        {
            SystemBootstrapTransition {
                status: SystemBootstrapStatus::Waiting,
                has_completed: snap.has_completed,
                has_attempt: true,
                has_busy_retry_pending: true,
                busy_retry_pending: false,
                wake_pending: snap.wake_pending,
                use_event_run: false,
                use_event_error: false,
                changed: true,
            }
        }
        SystemBootstrapEvent::ContactsPersisted => {
            let matching = match snap.status {
                SystemBootstrapStatus::Running => same_run,
                SystemBootstrapStatus::Waiting => snap.has_attempt && same_run,
                _ => false,
            };
            if !matching || snap.wake_pending {
                stay_transition(snap)
            } else {
                SystemBootstrapTransition {
                    status: snap.status,
                    has_completed: snap.has_completed,
                    has_attempt: matches!(snap.status, SystemBootstrapStatus::Waiting),
                    has_busy_retry_pending: snap.busy_retry_pending,
                    busy_retry_pending: snap.busy_retry_pending,
                    wake_pending: true,
                    use_event_run: false,
                    use_event_error: false,
                    changed: true,
                }
            }
        }
        SystemBootstrapEvent::WakeConsumed
            if matches!(snap.status, SystemBootstrapStatus::Waiting)
                && snap.has_attempt
                && same_run
                && snap.wake_pending =>
        {
            SystemBootstrapTransition {
                status: SystemBootstrapStatus::Waiting,
                has_completed: snap.has_completed,
                has_attempt: true,
                has_busy_retry_pending: false,
                busy_retry_pending: false,
                wake_pending: false,
                use_event_run: true,
                use_event_error: false,
                changed: true,
            }
        }
        _ => stay_transition(snap),
    }
}

/// Pure transition for system container bootstrap.
#[must_use]
pub const fn transition_system_bootstrap(
    snap: SystemBootstrapSnapshot,
    event: SystemBootstrapEvent,
    same_run: bool,
) -> SystemBootstrapTransition {
    let is_current_run = matches!(snap.status, SystemBootstrapStatus::Running) && same_run;
    match event {
        SystemBootstrapEvent::Disable => {
            if matches!(snap.status, SystemBootstrapStatus::Idle) {
                stay_transition(snap)
            } else {
                simple_transition(SystemBootstrapStatus::Idle, false, false, false)
            }
        }
        SystemBootstrapEvent::InputMissing => {
            if matches!(snap.status, SystemBootstrapStatus::Running) {
                stay_transition(snap)
            } else {
                bootstrap_waiting(snap)
            }
        }
        SystemBootstrapEvent::TargetComplete => {
            if matches!(snap.status, SystemBootstrapStatus::Ready) {
                stay_transition(snap)
            } else {
                simple_transition(SystemBootstrapStatus::Ready, true, false, false)
            }
        }
        SystemBootstrapEvent::RunStarted => {
            if is_current_run {
                stay_transition(snap)
            } else {
                simple_transition(
                    SystemBootstrapStatus::Running,
                    bootstrap_completed(snap),
                    true,
                    false,
                )
            }
        }
        SystemBootstrapEvent::RunSucceeded => {
            if is_current_run {
                simple_transition(SystemBootstrapStatus::Ready, true, false, false)
            } else {
                stay_transition(snap)
            }
        }
        SystemBootstrapEvent::RunIncomplete if is_current_run => SystemBootstrapTransition {
            status: SystemBootstrapStatus::Waiting,
            has_completed: snap.has_completed,
            has_attempt: true,
            has_busy_retry_pending: false,
            busy_retry_pending: false,
            wake_pending: snap.wake_pending,
            use_event_run: true,
            use_event_error: false,
            changed: true,
        },
        SystemBootstrapEvent::RunBusy if is_current_run => SystemBootstrapTransition {
            status: SystemBootstrapStatus::Waiting,
            has_completed: snap.has_completed,
            has_attempt: true,
            has_busy_retry_pending: true,
            busy_retry_pending: true,
            wake_pending: snap.wake_pending,
            use_event_run: true,
            use_event_error: false,
            changed: true,
        },
        SystemBootstrapEvent::RunAccountUnknown if is_current_run => simple_transition(
            SystemBootstrapStatus::AwaitingAccount,
            snap.has_completed,
            true,
            false,
        ),
        // Only the pause the state is in may end it: a timer left over from
        // an earlier pause carries another run.
        SystemBootstrapEvent::AccountPauseEnded
            if matches!(snap.status, SystemBootstrapStatus::AwaitingAccount) && same_run =>
        {
            simple_transition(
                SystemBootstrapStatus::Waiting,
                snap.has_completed,
                false,
                false,
            )
        }
        SystemBootstrapEvent::RunFailed if is_current_run => simple_transition(
            SystemBootstrapStatus::Error,
            snap.has_completed,
            false,
            true,
        ),
        SystemBootstrapEvent::RunSuperseded { input_missing }
            if is_current_run && input_missing =>
        {
            bootstrap_waiting(snap)
        }
        other => transition_waiting_attempt_event(snap, other, same_run),
    }
}
