//! Connection, container-interest binding, reconciliation pass, and seed runner
//! RPC handlers for `tearleads.viewmodels.v1.RuntimeViewModelService`.

use tearleads_proto::viewmodels::v1::{
    ContainerInterestBindingEffect as ProtoBindingEffect,
    ContainerInterestBindingEventKind as ProtoBindingEvent,
    ContainerInterestBindingStatus as ProtoBindingStatus,
    ReconciliationPassEventKind as ProtoPassEvent, ReconciliationPassStatus as ProtoPassStatus,
    SeedActionKind as ProtoSeedKind, SeedRunnerEventKind as ProtoSeedEvent,
    SeedRunnerStatus as ProtoSeedStatus, ServerEventsConnectionEventKind as ProtoConnEvent,
    ServerEventsConnectionStatus as ProtoConnStatus, TransitionContainerInterestBindingRequest,
    TransitionContainerInterestBindingResponse, TransitionReconciliationPassRequest,
    TransitionReconciliationPassResponse, TransitionSeedRunnerRequest,
    TransitionSeedRunnerResponse, TransitionServerEventsConnectionRequest,
    TransitionServerEventsConnectionResponse,
};

use crate::ViewModelError;
use crate::runtime::connection::{
    ContainerInterestBindingEffect, ContainerInterestBindingEvent, ContainerInterestBindingStatus,
    ReconciliationPassEvent, ReconciliationPassSnapshot, ReconciliationPassStatus,
    ServerEventsConnectionEvent, ServerEventsConnectionState,
    transition_container_interest_binding, transition_reconciliation_pass,
    transition_server_events_connection,
};
use crate::runtime::seed_runner::{
    SeedActionKind, SeedRunnerEvent, SeedRunnerState, transition_seed_runner,
};

fn invalid(msg: &str) -> ViewModelError {
    ViewModelError::InvalidArgument(msg.to_owned())
}

pub(crate) fn handle_server_events_connection(
    req: &TransitionServerEventsConnectionRequest,
) -> Result<TransitionServerEventsConnectionResponse, ViewModelError> {
    let current = match ProtoConnStatus::try_from(req.status) {
        Ok(ProtoConnStatus::Idle) => ServerEventsConnectionState::Idle,
        Ok(ProtoConnStatus::RequestingTicket) => ServerEventsConnectionState::RequestingTicket {
            attempt: req.current_attempt,
        },
        Ok(ProtoConnStatus::Opening) => ServerEventsConnectionState::Opening {
            attempt: req.current_attempt,
        },
        Ok(ProtoConnStatus::Open) => ServerEventsConnectionState::Open {
            attempt: req.current_attempt,
            opened_at_ms: req.current_opened_at_ms,
        },
        Ok(ProtoConnStatus::Backoff) => ServerEventsConnectionState::Backoff {
            attempt: req.current_attempt,
        },
        Ok(ProtoConnStatus::Stopped) => ServerEventsConnectionState::Stopped,
        _ => return Err(invalid("invalid ServerEventsConnectionStatus")),
    };
    let event = match ProtoConnEvent::try_from(req.event_kind) {
        Ok(ProtoConnEvent::Start) => ServerEventsConnectionEvent::Start,
        Ok(ProtoConnEvent::AttemptFailed) => ServerEventsConnectionEvent::AttemptFailed {
            attempt: req.event_attempt,
        },
        Ok(ProtoConnEvent::SocketBound) => ServerEventsConnectionEvent::SocketBound {
            attempt: req.event_attempt,
        },
        Ok(ProtoConnEvent::SocketOpened) => ServerEventsConnectionEvent::SocketOpened {
            attempt: req.event_attempt,
            at_ms: req.event_at_ms,
        },
        Ok(ProtoConnEvent::SocketClosed) => ServerEventsConnectionEvent::SocketClosed {
            attempt: req.event_attempt,
        },
        Ok(ProtoConnEvent::Retry) => ServerEventsConnectionEvent::Retry {
            attempt: req.event_attempt,
        },
        Ok(ProtoConnEvent::Stop) => ServerEventsConnectionEvent::Stop,
        _ => return Err(invalid("invalid ServerEventsConnectionEventKind")),
    };
    let out = transition_server_events_connection(current, event);
    let (status, attempt, opened_at_ms) = match out.next {
        ServerEventsConnectionState::Idle => (ProtoConnStatus::Idle, 0.0, 0.0),
        ServerEventsConnectionState::RequestingTicket { attempt } => {
            (ProtoConnStatus::RequestingTicket, attempt, 0.0)
        }
        ServerEventsConnectionState::Opening { attempt } => {
            (ProtoConnStatus::Opening, attempt, 0.0)
        }
        ServerEventsConnectionState::Open {
            attempt,
            opened_at_ms,
        } => (ProtoConnStatus::Open, attempt, opened_at_ms),
        ServerEventsConnectionState::Backoff { attempt } => {
            (ProtoConnStatus::Backoff, attempt, 0.0)
        }
        ServerEventsConnectionState::Stopped => (ProtoConnStatus::Stopped, 0.0, 0.0),
    };
    Ok(TransitionServerEventsConnectionResponse {
        status: status.into(),
        attempt,
        opened_at_ms,
        use_event_socket: out.use_event_socket,
        changed: out.changed,
    })
}

pub(crate) fn handle_container_interest_binding(
    req: &TransitionContainerInterestBindingRequest,
) -> Result<TransitionContainerInterestBindingResponse, ViewModelError> {
    let status = match ProtoBindingStatus::try_from(req.status) {
        Ok(ProtoBindingStatus::AwaitingTree) => ContainerInterestBindingStatus::AwaitingTree,
        Ok(ProtoBindingStatus::Declared) => ContainerInterestBindingStatus::Declared,
        Ok(ProtoBindingStatus::Unavailable) => ContainerInterestBindingStatus::Unavailable,
        Ok(ProtoBindingStatus::Stopped) => ContainerInterestBindingStatus::Stopped,
        _ => return Err(invalid("invalid ContainerInterestBindingStatus")),
    };
    let event = match ProtoBindingEvent::try_from(req.event_kind) {
        Ok(ProtoBindingEvent::DeclarationSent) => ContainerInterestBindingEvent::DeclarationSent {
            same_scope: req.same_scope,
        },
        Ok(ProtoBindingEvent::BindFailed) => ContainerInterestBindingEvent::BindFailed {
            same_scope: req.same_scope,
        },
        Ok(ProtoBindingEvent::ScopeRetired) => ContainerInterestBindingEvent::ScopeRetired {
            same_scope: req.same_scope,
            next_scope_differs: req.next_scope_differs,
            can_rebind: req.can_rebind,
            socket_open: req.socket_open,
        },
        Ok(ProtoBindingEvent::Stop) => ContainerInterestBindingEvent::Stop,
        _ => return Err(invalid("invalid ContainerInterestBindingEventKind")),
    };
    let out = transition_container_interest_binding(status, event);
    let next_status = match out.status {
        ContainerInterestBindingStatus::AwaitingTree => ProtoBindingStatus::AwaitingTree,
        ContainerInterestBindingStatus::Declared => ProtoBindingStatus::Declared,
        ContainerInterestBindingStatus::Unavailable => ProtoBindingStatus::Unavailable,
        ContainerInterestBindingStatus::Stopped => ProtoBindingStatus::Stopped,
    };
    let effect = match out.effect {
        ContainerInterestBindingEffect::None => ProtoBindingEffect::None,
        ContainerInterestBindingEffect::Rebind => ProtoBindingEffect::Rebind,
        ContainerInterestBindingEffect::CloseSocket => ProtoBindingEffect::CloseSocket,
        ContainerInterestBindingEffect::MarkUnavailable => ProtoBindingEffect::MarkUnavailable,
    };
    Ok(TransitionContainerInterestBindingResponse {
        status: next_status.into(),
        effect: effect.into(),
        use_next_scope: out.use_next_scope,
        changed: out.changed,
    })
}

pub(crate) fn handle_reconciliation_pass(
    req: &TransitionReconciliationPassRequest,
) -> Result<TransitionReconciliationPassResponse, ViewModelError> {
    let status = match ProtoPassStatus::try_from(req.status) {
        Ok(ProtoPassStatus::Queued) => ReconciliationPassStatus::Queued,
        Ok(ProtoPassStatus::Checking) => ReconciliationPassStatus::Checking,
        Ok(ProtoPassStatus::Reading) => ReconciliationPassStatus::Reading,
        _ => return Err(invalid("invalid ReconciliationPassStatus")),
    };
    let event = match ProtoPassEvent::try_from(req.event_kind) {
        Ok(ProtoPassEvent::Requested) => ReconciliationPassEvent::Requested {
            demanded: req.event_demanded,
            requires_sdk_barrier: req.event_requires_sdk_barrier,
            same_scope: req.same_scope,
        },
        Ok(ProtoPassEvent::IterationStarted) => ReconciliationPassEvent::IterationStarted,
        Ok(ProtoPassEvent::ReadStarted) => ReconciliationPassEvent::ReadStarted {
            iteration: req.event_iteration,
        },
        Ok(ProtoPassEvent::ScopeOvertaken) => ReconciliationPassEvent::ScopeOvertaken {
            current_scope_exists: req.current_scope_exists,
            iteration: req.event_iteration,
        },
        _ => return Err(invalid("invalid ReconciliationPassEventKind")),
    };
    let snap = ReconciliationPassSnapshot {
        status,
        demanded: req.demanded,
        requires_sdk_barrier: req.requires_sdk_barrier,
        iteration: req.current_iteration,
        owes_read: req.owes_read,
        use_sdk_barrier: req.use_sdk_barrier,
    };
    let out = transition_reconciliation_pass(snap, event);
    let next_status = match out.next.status {
        ReconciliationPassStatus::Queued => ProtoPassStatus::Queued,
        ReconciliationPassStatus::Checking => ProtoPassStatus::Checking,
        ReconciliationPassStatus::Reading => ProtoPassStatus::Reading,
    };
    Ok(TransitionReconciliationPassResponse {
        status: next_status.into(),
        demanded: out.next.demanded,
        requires_sdk_barrier: out.next.requires_sdk_barrier,
        iteration: out.next.iteration,
        owes_read: out.next.owes_read,
        use_sdk_barrier: out.next.use_sdk_barrier,
        use_event_scope: out.use_event_scope,
        changed: out.changed,
    })
}

fn decode_seed_kind(raw: i32) -> Result<SeedActionKind, ViewModelError> {
    match ProtoSeedKind::try_from(raw) {
        Ok(ProtoSeedKind::Continuity) => Ok(SeedActionKind::Continuity),
        Ok(ProtoSeedKind::SyncRefusals) => Ok(SeedActionKind::SyncRefusals),
        Ok(ProtoSeedKind::DisasterRecovery) => Ok(SeedActionKind::DisasterRecovery),
        _ => Err(invalid("invalid SeedActionKind")),
    }
}

const fn encode_seed_kind(kind: SeedActionKind) -> ProtoSeedKind {
    match kind {
        SeedActionKind::Continuity => ProtoSeedKind::Continuity,
        SeedActionKind::SyncRefusals => ProtoSeedKind::SyncRefusals,
        SeedActionKind::DisasterRecovery => ProtoSeedKind::DisasterRecovery,
    }
}

fn decode_seed_state(req: &TransitionSeedRunnerRequest) -> Result<SeedRunnerState, ViewModelError> {
    match ProtoSeedStatus::try_from(req.status) {
        Ok(ProtoSeedStatus::Idle) => Ok(SeedRunnerState::Idle),
        Ok(ProtoSeedStatus::Running) => Ok(SeedRunnerState::Running {
            kind: decode_seed_kind(req.current_kind)?,
            run_id: req.current_run_id,
            step: req.current_step.clone(),
            completed: req.current_completed,
            total: req.current_total,
        }),
        Ok(ProtoSeedStatus::Cancelling) => Ok(SeedRunnerState::Cancelling {
            kind: decode_seed_kind(req.current_kind)?,
            run_id: req.current_run_id,
            step: req.current_step.clone(),
            completed: req.current_completed,
            total: req.current_total,
        }),
        Ok(ProtoSeedStatus::Settling) => Ok(SeedRunnerState::Settling {
            run_id: req.current_run_id,
        }),
        Ok(ProtoSeedStatus::Completed) => Ok(SeedRunnerState::Completed {
            kind: decode_seed_kind(req.current_kind)?,
            summary: req.current_summary.clone(),
            details: req.current_details.clone(),
        }),
        Ok(ProtoSeedStatus::Cancelled) => Ok(SeedRunnerState::Cancelled {
            kind: decode_seed_kind(req.current_kind)?,
            summary: req.current_summary.clone(),
        }),
        Ok(ProtoSeedStatus::Failed) => Ok(SeedRunnerState::Failed {
            kind: decode_seed_kind(req.current_kind)?,
            error: req.current_error.clone(),
        }),
        _ => Err(invalid("invalid SeedRunnerStatus")),
    }
}

fn encode_seed_response(state: SeedRunnerState, changed: bool) -> TransitionSeedRunnerResponse {
    let mut resp = TransitionSeedRunnerResponse {
        status: ProtoSeedStatus::Idle.into(),
        kind: ProtoSeedKind::Unspecified.into(),
        run_id: 0.0,
        step: String::new(),
        completed: None,
        total: None,
        summary: String::new(),
        details: Vec::new(),
        error: String::new(),
        changed,
    };
    match state {
        SeedRunnerState::Idle => {}
        SeedRunnerState::Running {
            kind,
            run_id,
            step,
            completed,
            total,
        } => {
            resp.status = ProtoSeedStatus::Running.into();
            resp.kind = encode_seed_kind(kind).into();
            resp.run_id = run_id;
            resp.step = step;
            resp.completed = completed;
            resp.total = total;
        }
        SeedRunnerState::Cancelling {
            kind,
            run_id,
            step,
            completed,
            total,
        } => {
            resp.status = ProtoSeedStatus::Cancelling.into();
            resp.kind = encode_seed_kind(kind).into();
            resp.run_id = run_id;
            resp.step = step;
            resp.completed = completed;
            resp.total = total;
        }
        SeedRunnerState::Settling { run_id } => {
            resp.status = ProtoSeedStatus::Settling.into();
            resp.run_id = run_id;
        }
        SeedRunnerState::Completed {
            kind,
            summary,
            details,
        } => {
            resp.status = ProtoSeedStatus::Completed.into();
            resp.kind = encode_seed_kind(kind).into();
            resp.summary = summary;
            resp.details = details;
        }
        SeedRunnerState::Cancelled { kind, summary } => {
            resp.status = ProtoSeedStatus::Cancelled.into();
            resp.kind = encode_seed_kind(kind).into();
            resp.summary = summary;
        }
        SeedRunnerState::Failed { kind, error } => {
            resp.status = ProtoSeedStatus::Failed.into();
            resp.kind = encode_seed_kind(kind).into();
            resp.error = error;
        }
    }
    resp
}

pub(crate) fn handle_seed_runner(
    req: TransitionSeedRunnerRequest,
) -> Result<TransitionSeedRunnerResponse, ViewModelError> {
    let current = decode_seed_state(&req)?;
    let event = match ProtoSeedEvent::try_from(req.event_kind) {
        Ok(ProtoSeedEvent::Start) => SeedRunnerEvent::Start {
            kind: decode_seed_kind(req.event_action_kind)?,
            run_id: req.event_run_id,
            step: req.event_step,
        },
        Ok(ProtoSeedEvent::Progress) => SeedRunnerEvent::Progress {
            run_id: req.event_run_id,
            step: req.event_step,
            completed: req.event_completed,
            total: req.event_total,
        },
        Ok(ProtoSeedEvent::Cancel) => SeedRunnerEvent::Cancel {
            run_id: req.event_run_id,
        },
        Ok(ProtoSeedEvent::IdentityChanged) => SeedRunnerEvent::IdentityChanged,
        Ok(ProtoSeedEvent::Complete) => SeedRunnerEvent::Complete {
            run_id: req.event_run_id,
            summary: req.event_summary,
            details: req.event_details,
        },
        Ok(ProtoSeedEvent::Cancelled) => SeedRunnerEvent::Cancelled {
            run_id: req.event_run_id,
            summary: req.event_summary,
        },
        Ok(ProtoSeedEvent::Fail) => SeedRunnerEvent::Fail {
            run_id: req.event_run_id,
            error: req.event_error,
        },
        Ok(ProtoSeedEvent::Reset) => SeedRunnerEvent::Reset,
        _ => return Err(invalid("invalid SeedRunnerEventKind")),
    };
    let (next, changed) = transition_seed_runner(current, event);
    Ok(encode_seed_response(next, changed))
}
