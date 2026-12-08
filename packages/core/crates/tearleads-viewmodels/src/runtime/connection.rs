//! Server-events WebSocket connection, container-interest binding,
//! organization read-model reconciliation pass, and seed runner state machines.

use super::same_js_number;

/// Server-events WebSocket lifecycle (`serverEventsConnectionState.ts`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum ServerEventsConnectionState {
    /// Not yet started.
    Idle,
    /// Requesting a short-lived WebSocket ticket for `attempt`.
    RequestingTicket {
        /// 1-based attempt number.
        attempt: f64,
    },
    /// Opening socket for `attempt`.
    Opening {
        /// 1-based attempt number.
        attempt: f64,
    },
    /// Open socket for `attempt`, opened at `opened_at_ms`.
    Open {
        /// 1-based attempt number.
        attempt: f64,
        /// Wall-clock open timestamp in ms.
        opened_at_ms: f64,
    },
    /// Waiting for reconnect timer after `attempt` ended.
    Backoff {
        /// 1-based attempt number.
        attempt: f64,
    },
    /// Permanently stopped.
    Stopped,
}

/// Event for [`ServerEventsConnectionState`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum ServerEventsConnectionEvent {
    /// Begin connecting (`attempt = 1`).
    Start,
    /// Ticket fetch or socket creation failed for `attempt`.
    AttemptFailed {
        /// Attempt number.
        attempt: f64,
    },
    /// Socket instance created for `attempt`.
    SocketBound {
        /// Attempt number.
        attempt: f64,
    },
    /// Socket handshake opened for `attempt` at `at_ms`.
    SocketOpened {
        /// Attempt number.
        attempt: f64,
        /// Open timestamp in ms.
        at_ms: f64,
    },
    /// Socket closed, errored, or timed out for `attempt`.
    SocketClosed {
        /// Attempt number.
        attempt: f64,
    },
    /// Backoff retry timer fired for `attempt`.
    Retry {
        /// Attempt number.
        attempt: f64,
    },
    /// Stop connection loop permanently.
    Stop,
}

/// Output of [`transition_server_events_connection`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ServerEventsConnectionTransition {
    /// Resulting connection state.
    pub next: ServerEventsConnectionState,
    /// Whether caller adopts the event's `socket` handle.
    pub use_event_socket: bool,
    /// Whether state changed.
    pub changed: bool,
}

/// Pure transition for the server-events WebSocket connection.
#[must_use]
pub fn transition_server_events_connection(
    state: ServerEventsConnectionState,
    event: ServerEventsConnectionEvent,
) -> ServerEventsConnectionTransition {
    let stay = ServerEventsConnectionTransition {
        next: state,
        use_event_socket: false,
        changed: false,
    };
    match event {
        ServerEventsConnectionEvent::Start => {
            if matches!(state, ServerEventsConnectionState::Idle) {
                ServerEventsConnectionTransition {
                    next: ServerEventsConnectionState::RequestingTicket { attempt: 1.0 },
                    use_event_socket: false,
                    changed: true,
                }
            } else {
                stay
            }
        }
        ServerEventsConnectionEvent::AttemptFailed { attempt } => match state {
            ServerEventsConnectionState::RequestingTicket { attempt: cur }
                if same_js_number(cur, attempt) =>
            {
                ServerEventsConnectionTransition {
                    next: ServerEventsConnectionState::Backoff { attempt },
                    use_event_socket: false,
                    changed: true,
                }
            }
            _ => stay,
        },
        ServerEventsConnectionEvent::SocketBound { attempt } => match state {
            ServerEventsConnectionState::RequestingTicket { attempt: cur }
                if same_js_number(cur, attempt) =>
            {
                ServerEventsConnectionTransition {
                    next: ServerEventsConnectionState::Opening { attempt },
                    use_event_socket: true,
                    changed: true,
                }
            }
            _ => stay,
        },
        ServerEventsConnectionEvent::SocketOpened { attempt, at_ms } => match state {
            ServerEventsConnectionState::Opening { attempt: cur }
                if same_js_number(cur, attempt) =>
            {
                ServerEventsConnectionTransition {
                    next: ServerEventsConnectionState::Open {
                        attempt,
                        opened_at_ms: at_ms,
                    },
                    use_event_socket: false,
                    changed: true,
                }
            }
            _ => stay,
        },
        ServerEventsConnectionEvent::SocketClosed { attempt } => match state {
            ServerEventsConnectionState::Opening { attempt: cur }
            | ServerEventsConnectionState::Open { attempt: cur, .. }
                if same_js_number(cur, attempt) =>
            {
                ServerEventsConnectionTransition {
                    next: ServerEventsConnectionState::Backoff { attempt },
                    use_event_socket: false,
                    changed: true,
                }
            }
            _ => stay,
        },
        ServerEventsConnectionEvent::Retry { attempt } => match state {
            ServerEventsConnectionState::Backoff { attempt: cur }
                if same_js_number(cur, attempt) =>
            {
                ServerEventsConnectionTransition {
                    next: ServerEventsConnectionState::RequestingTicket {
                        attempt: attempt + 1.0,
                    },
                    use_event_socket: false,
                    changed: true,
                }
            }
            _ => stay,
        },
        ServerEventsConnectionEvent::Stop => {
            if matches!(state, ServerEventsConnectionState::Stopped) {
                stay
            } else {
                ServerEventsConnectionTransition {
                    next: ServerEventsConnectionState::Stopped,
                    use_event_socket: false,
                    changed: true,
                }
            }
        }
    }
}

/// WebSocket container-interest binding phase (`containerInterestBindingMachine.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContainerInterestBindingStatus {
    /// Bound to scope; no `known_containers` frame sent yet.
    AwaitingTree,
    /// At least one `known_containers` frame sent for the bound scope.
    Declared,
    /// Opening `containerStore` failed.
    Unavailable,
    /// Explicitly stopped or closed after scope retirement.
    Stopped,
}

/// Side effect requested by [`transition_container_interest_binding`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContainerInterestBindingEffect {
    /// No host action needed.
    None,
    /// Rebind open socket in place to `nextScope`.
    Rebind,
    /// Close socket so reconnect establishes a fresh server ordering barrier.
    CloseSocket,
    /// Mark interest binding unavailable.
    MarkUnavailable,
}

/// Event for [`ContainerInterestBindingStatus`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContainerInterestBindingEvent {
    /// First `known_containers` frame sent.
    DeclarationSent {
        /// Whether event scope matches bound scope.
        same_scope: bool,
    },
    /// Opening container store failed.
    BindFailed {
        /// Whether event scope matches bound scope.
        same_scope: bool,
    },
    /// Domain scope retired.
    ScopeRetired {
        /// Whether retired scope matches bound scope.
        same_scope: bool,
        /// Whether replacement scope differs from bound scope.
        next_scope_differs: bool,
        /// Whether caller allows in-place rebinding.
        can_rebind: bool,
        /// Whether socket is currently open.
        socket_open: bool,
    },
    /// Stop binding unconditionally.
    Stop,
}

/// Output of [`transition_container_interest_binding`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ContainerInterestBindingTransition {
    /// Next binding status.
    pub status: ContainerInterestBindingStatus,
    /// Host effect to perform.
    pub effect: ContainerInterestBindingEffect,
    /// Whether caller adopts `nextScope`.
    pub use_next_scope: bool,
    /// Whether state changed.
    pub changed: bool,
}

/// Pure transition for WebSocket container-interest binding.
#[must_use]
pub fn transition_container_interest_binding(
    status: ContainerInterestBindingStatus,
    event: ContainerInterestBindingEvent,
) -> ContainerInterestBindingTransition {
    let stay = ContainerInterestBindingTransition {
        status,
        effect: ContainerInterestBindingEffect::None,
        use_next_scope: false,
        changed: false,
    };
    if matches!(event, ContainerInterestBindingEvent::Stop) {
        return ContainerInterestBindingTransition {
            status: ContainerInterestBindingStatus::Stopped,
            effect: ContainerInterestBindingEffect::None,
            use_next_scope: false,
            changed: true,
        };
    }
    match status {
        ContainerInterestBindingStatus::Stopped => stay,
        ContainerInterestBindingStatus::Unavailable => match event {
            ContainerInterestBindingEvent::ScopeRetired {
                same_scope: true,
                next_scope_differs,
                can_rebind,
                socket_open,
            } => retired_before_declaration(next_scope_differs, can_rebind, socket_open),
            _ => stay,
        },
        ContainerInterestBindingStatus::AwaitingTree => match event {
            ContainerInterestBindingEvent::DeclarationSent { same_scope: true } => {
                ContainerInterestBindingTransition {
                    status: ContainerInterestBindingStatus::Declared,
                    effect: ContainerInterestBindingEffect::None,
                    use_next_scope: false,
                    changed: true,
                }
            }
            ContainerInterestBindingEvent::BindFailed { same_scope: true } => {
                ContainerInterestBindingTransition {
                    status: ContainerInterestBindingStatus::Unavailable,
                    effect: ContainerInterestBindingEffect::MarkUnavailable,
                    use_next_scope: false,
                    changed: true,
                }
            }
            ContainerInterestBindingEvent::ScopeRetired {
                same_scope: true,
                next_scope_differs,
                can_rebind,
                socket_open,
            } => retired_before_declaration(next_scope_differs, can_rebind, socket_open),
            _ => stay,
        },
        ContainerInterestBindingStatus::Declared => match event {
            ContainerInterestBindingEvent::ScopeRetired {
                same_scope: true, ..
            } => ContainerInterestBindingTransition {
                status: ContainerInterestBindingStatus::Stopped,
                effect: ContainerInterestBindingEffect::CloseSocket,
                use_next_scope: false,
                changed: true,
            },
            _ => stay,
        },
    }
}

const fn retired_before_declaration(
    next_scope_differs: bool,
    can_rebind: bool,
    socket_open: bool,
) -> ContainerInterestBindingTransition {
    if next_scope_differs && can_rebind && socket_open {
        ContainerInterestBindingTransition {
            status: ContainerInterestBindingStatus::AwaitingTree,
            effect: ContainerInterestBindingEffect::Rebind,
            use_next_scope: true,
            changed: true,
        }
    } else {
        ContainerInterestBindingTransition {
            status: ContainerInterestBindingStatus::Stopped,
            effect: ContainerInterestBindingEffect::CloseSocket,
            use_next_scope: false,
            changed: true,
        }
    }
}

/// Organization read-model reconciliation pass status (`organizationReadModelPassMachine.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReconciliationPassStatus {
    /// Pass queued, not yet started.
    Queued,
    /// Checking whether a read is owed.
    Checking,
    /// Reading the organization projection.
    Reading,
}

/// Snapshot of a reconciliation pass.
#[derive(Debug, Clone, Copy, PartialEq)]
#[allow(
    clippy::struct_excessive_bools,
    reason = "mirrors explicit ReconciliationPassState flags"
)]
pub struct ReconciliationPassSnapshot {
    /// Current phase.
    pub status: ReconciliationPassStatus,
    /// Unconditional follow-up requested.
    pub demanded: bool,
    /// Next read must wait behind SDK reconciliation barrier.
    pub requires_sdk_barrier: bool,
    /// 1-based iteration count (0 while queued).
    pub iteration: f64,
    /// Whether `Checking` consumed a demand bit.
    pub owes_read: bool,
    /// Whether `Reading` consumed the SDK barrier.
    pub use_sdk_barrier: bool,
}

/// Event for [`ReconciliationPassSnapshot`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum ReconciliationPassEvent {
    /// Merge new demand/barrier flags; adopt scope if still queued.
    Requested {
        /// Demanded flag.
        demanded: bool,
        /// SDK barrier flag.
        requires_sdk_barrier: bool,
        /// Whether event scope matches current scope.
        same_scope: bool,
    },
    /// Start next checking iteration.
    IterationStarted,
    /// Begin reading for `iteration`.
    ReadStarted {
        /// Iteration number.
        iteration: f64,
    },
    /// Scope changed during `iteration`.
    ScopeOvertaken {
        /// Whether a valid current scope still exists.
        current_scope_exists: bool,
        /// Iteration number.
        iteration: f64,
    },
}

/// Output of [`transition_reconciliation_pass`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ReconciliationPassTransition {
    /// Next snapshot.
    pub next: ReconciliationPassSnapshot,
    /// Whether caller adopts the event's scope object.
    pub use_event_scope: bool,
    /// Whether state changed.
    pub changed: bool,
}

/// Pure transition for an organization read-model reconciliation pass.
#[must_use]
pub fn transition_reconciliation_pass(
    snap: ReconciliationPassSnapshot,
    event: ReconciliationPassEvent,
) -> ReconciliationPassTransition {
    match event {
        ReconciliationPassEvent::Requested {
            demanded,
            requires_sdk_barrier,
            same_scope,
        } => ReconciliationPassTransition {
            next: ReconciliationPassSnapshot {
                demanded: snap.demanded || demanded,
                requires_sdk_barrier: snap.requires_sdk_barrier || requires_sdk_barrier,
                ..snap
            },
            use_event_scope: snap.status == ReconciliationPassStatus::Queued && !same_scope,
            changed: true,
        },
        ReconciliationPassEvent::IterationStarted => ReconciliationPassTransition {
            next: ReconciliationPassSnapshot {
                status: ReconciliationPassStatus::Checking,
                demanded: false,
                requires_sdk_barrier: snap.requires_sdk_barrier,
                iteration: if snap.status == ReconciliationPassStatus::Queued {
                    1.0
                } else {
                    snap.iteration + 1.0
                },
                owes_read: snap.demanded,
                use_sdk_barrier: false,
            },
            use_event_scope: true,
            changed: true,
        },
        ReconciliationPassEvent::ReadStarted { iteration } => {
            if snap.status != ReconciliationPassStatus::Checking
                || !same_js_number(snap.iteration, iteration)
            {
                return ReconciliationPassTransition {
                    next: snap,
                    use_event_scope: false,
                    changed: false,
                };
            }
            ReconciliationPassTransition {
                next: ReconciliationPassSnapshot {
                    status: ReconciliationPassStatus::Reading,
                    demanded: snap.demanded,
                    requires_sdk_barrier: false,
                    iteration: snap.iteration,
                    owes_read: false,
                    use_sdk_barrier: snap.requires_sdk_barrier,
                },
                use_event_scope: false,
                changed: true,
            }
        }
        ReconciliationPassEvent::ScopeOvertaken {
            current_scope_exists,
            iteration,
        } => {
            if snap.status == ReconciliationPassStatus::Queued
                || !same_js_number(snap.iteration, iteration)
            {
                return ReconciliationPassTransition {
                    next: snap,
                    use_event_scope: false,
                    changed: false,
                };
            }
            ReconciliationPassTransition {
                next: ReconciliationPassSnapshot {
                    demanded: snap.demanded || current_scope_exists,
                    ..snap
                },
                use_event_scope: false,
                changed: true,
            }
        }
    }
}
