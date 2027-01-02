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

/// Enters `status` without an attempt, and without anything that an attempt waits for.
const fn enter(status: SystemBootstrapStatus, has_completed: bool) -> SystemBootstrapTransition {
    SystemBootstrapTransition {
        status,
        has_completed,
        has_attempt: false,
        has_busy_retry_pending: false,
        busy_retry_pending: false,
        wake_pending: false,
        use_event_run: false,
        use_event_error: false,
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
    enter(SystemBootstrapStatus::Waiting, bootstrap_completed(snap))
}

/// Pure transition for system container bootstrap.
#[must_use]
pub const fn transition_system_bootstrap(
    snap: SystemBootstrapSnapshot,
    event: SystemBootstrapEvent,
    same_run: bool,
) -> SystemBootstrapTransition {
    use SystemBootstrapEvent as Event;
    use SystemBootstrapStatus as Status;
    use SystemBootstrapTransition as Transition;

    let has_completed = snap.has_completed;
    let is_current_run = matches!(snap.status, Status::Running) && same_run;
    let attempt_waits = matches!(snap.status, Status::Waiting) && snap.has_attempt && same_run;
    match event {
        Event::Disable if !matches!(snap.status, Status::Idle) => enter(Status::Idle, false),
        Event::InputMissing if !matches!(snap.status, Status::Running) => bootstrap_waiting(snap),
        Event::RunSuperseded {
            input_missing: true,
        } if is_current_run => bootstrap_waiting(snap),
        Event::TargetComplete if !matches!(snap.status, Status::Ready) => {
            enter(Status::Ready, true)
        }
        Event::RunSucceeded if is_current_run => enter(Status::Ready, true),
        Event::RunStarted if !is_current_run => Transition {
            use_event_run: true,
            ..enter(Status::Running, bootstrap_completed(snap))
        },
        Event::RunIncomplete if is_current_run => Transition {
            has_attempt: true,
            wake_pending: snap.wake_pending,
            use_event_run: true,
            ..enter(Status::Waiting, has_completed)
        },
        Event::RunBusy if is_current_run => Transition {
            has_attempt: true,
            has_busy_retry_pending: true,
            busy_retry_pending: true,
            wake_pending: snap.wake_pending,
            use_event_run: true,
            ..enter(Status::Waiting, has_completed)
        },
        Event::RunAccountUnknown if is_current_run => Transition {
            use_event_run: true,
            ..enter(Status::AwaitingAccount, has_completed)
        },
        // Only the pause the state is in may end it: a timer left over from
        // an earlier pause carries another run.
        Event::AccountPauseEnded if matches!(snap.status, Status::AwaitingAccount) && same_run => {
            enter(Status::Waiting, has_completed)
        }
        Event::RunFailed if is_current_run => Transition {
            use_event_error: true,
            ..enter(Status::Error, has_completed)
        },
        Event::BusyPauseEnded if attempt_waits && snap.busy_retry_pending => Transition {
            has_attempt: true,
            has_busy_retry_pending: true,
            wake_pending: snap.wake_pending,
            ..enter(Status::Waiting, has_completed)
        },
        Event::ContactsPersisted if (is_current_run || attempt_waits) && !snap.wake_pending => {
            Transition {
                has_attempt: attempt_waits,
                wake_pending: true,
                changed: true,
                ..stay_transition(snap)
            }
        }
        Event::WakeConsumed if attempt_waits && snap.wake_pending => Transition {
            has_attempt: true,
            use_event_run: true,
            ..enter(Status::Waiting, has_completed)
        },
        _ => stay_transition(snap),
    }
}
