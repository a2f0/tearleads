//! Connection, container-interest binding, reconciliation pass, and seed runner
//! RPC handlers for `tearleads.viewmodels.v1.RuntimeViewModelService`.

use tearleads_proto::viewmodels::v1 as proto;
use tearleads_proto::{WireEnum, read_variant, wire_enums, write_variant};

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

wire_enums! {
    ContainerInterestBindingStatus = proto::ContainerInterestBindingStatus {
        AwaitingTree, Declared, Unavailable, Stopped,
    };
    ReconciliationPassStatus = proto::ReconciliationPassStatus { Queued, Checking, Reading };
    SeedActionKind = proto::SeedActionKind { Continuity, SyncRefusals, DisasterRecovery };
    ContainerInterestBindingEffect = proto::ContainerInterestBindingEffect {
        None, Rebind, CloseSocket, MarkUnavailable,
    };
}

pub(crate) fn handle_server_events_connection(
    req: &proto::TransitionServerEventsConnectionRequest,
) -> Result<proto::TransitionServerEventsConnectionResponse, ViewModelError> {
    let current = read_variant!(
        req.status,
        proto::ServerEventsConnectionStatus => ServerEventsConnectionState {
            Idle,
            RequestingTicket { attempt: req.current_attempt },
            Opening { attempt: req.current_attempt },
            Open { attempt: req.current_attempt, opened_at_ms: req.current_opened_at_ms },
            Backoff { attempt: req.current_attempt },
            Stopped,
        }
    );
    let event = read_variant!(
        req.event_kind,
        proto::ServerEventsConnectionEventKind => ServerEventsConnectionEvent {
            Start,
            AttemptFailed { attempt: req.event_attempt },
            SocketBound { attempt: req.event_attempt },
            SocketOpened { attempt: req.event_attempt, at_ms: req.event_at_ms },
            SocketClosed { attempt: req.event_attempt },
            Retry { attempt: req.event_attempt },
            Stop,
        }
    );
    let out = transition_server_events_connection(current, event);
    let mut reply = proto::TransitionServerEventsConnectionResponse {
        use_event_socket: out.use_event_socket,
        changed: out.changed,
        ..proto::TransitionServerEventsConnectionResponse::default()
    };
    write_variant!(
        reply,
        out.next,
        ServerEventsConnectionState => proto::ServerEventsConnectionStatus {
            Idle,
            RequestingTicket { attempt },
            Opening { attempt },
            Open { attempt, opened_at_ms },
            Backoff { attempt },
            Stopped,
        }
    );
    Ok(reply)
}

pub(crate) fn handle_container_interest_binding(
    req: &proto::TransitionContainerInterestBindingRequest,
) -> Result<proto::TransitionContainerInterestBindingResponse, ViewModelError> {
    let status = ContainerInterestBindingStatus::from_wire(req.status)?;
    let event = read_variant!(
        req.event_kind,
        proto::ContainerInterestBindingEventKind => ContainerInterestBindingEvent {
            DeclarationSent { same_scope: req.same_scope },
            BindFailed { same_scope: req.same_scope },
            ScopeRetired {
                same_scope: req.same_scope,
                next_scope_differs: req.next_scope_differs,
                can_rebind: req.can_rebind,
                socket_open: req.socket_open,
            },
            Stop,
        }
    );
    let out = transition_container_interest_binding(status, event);
    let next_status = out.status.to_wire();
    let effect = out.effect.to_wire();
    Ok(proto::TransitionContainerInterestBindingResponse {
        status: next_status,
        effect,
        use_next_scope: out.use_next_scope,
        changed: out.changed,
    })
}

pub(crate) fn handle_reconciliation_pass(
    req: &proto::TransitionReconciliationPassRequest,
) -> Result<proto::TransitionReconciliationPassResponse, ViewModelError> {
    let status = ReconciliationPassStatus::from_wire(req.status)?;
    let event = read_variant!(
        req.event_kind,
        proto::ReconciliationPassEventKind => ReconciliationPassEvent {
            Requested {
                demanded: req.event_demanded,
                requires_sdk_barrier: req.event_requires_sdk_barrier,
                same_scope: req.same_scope,
            },
            IterationStarted,
            ReadStarted { iteration: req.event_iteration },
            ScopeOvertaken {
                current_scope_exists: req.current_scope_exists,
                iteration: req.event_iteration,
            },
        }
    );
    let snap = ReconciliationPassSnapshot {
        status,
        demanded: req.demanded,
        requires_sdk_barrier: req.requires_sdk_barrier,
        iteration: req.current_iteration,
        owes_read: req.owes_read,
        use_sdk_barrier: req.use_sdk_barrier,
    };
    let out = transition_reconciliation_pass(snap, event);
    let next_status = out.next.status.to_wire();
    Ok(proto::TransitionReconciliationPassResponse {
        status: next_status,
        demanded: out.next.demanded,
        requires_sdk_barrier: out.next.requires_sdk_barrier,
        iteration: out.next.iteration,
        owes_read: out.next.owes_read,
        use_sdk_barrier: out.next.use_sdk_barrier,
        use_event_scope: out.use_event_scope,
        changed: out.changed,
    })
}

fn decode_seed_state(
    req: &proto::TransitionSeedRunnerRequest,
) -> Result<SeedRunnerState, ViewModelError> {
    let state = read_variant!(req.status, proto::SeedRunnerStatus => SeedRunnerState {
        Idle,
        Running {
            kind: SeedActionKind::from_wire(req.current_kind)?,
            run_id: req.current_run_id,
            step: req.current_step.clone(),
            completed: req.current_completed,
            total: req.current_total,
        },
        Cancelling {
            kind: SeedActionKind::from_wire(req.current_kind)?,
            run_id: req.current_run_id,
            step: req.current_step.clone(),
            completed: req.current_completed,
            total: req.current_total,
        },
        Settling { run_id: req.current_run_id },
        Completed {
            kind: SeedActionKind::from_wire(req.current_kind)?,
            summary: req.current_summary.clone(),
            details: req.current_details.clone(),
        },
        Cancelled {
            kind: SeedActionKind::from_wire(req.current_kind)?,
            summary: req.current_summary.clone(),
        },
        Failed {
            kind: SeedActionKind::from_wire(req.current_kind)?,
            error: req.current_error.clone(),
        },
    });
    Ok(state)
}

fn encode_seed_response(
    state: SeedRunnerState,
    changed: bool,
) -> proto::TransitionSeedRunnerResponse {
    let mut resp = proto::TransitionSeedRunnerResponse {
        status: proto::SeedRunnerStatus::Idle.into(),
        kind: proto::SeedActionKind::Unspecified.into(),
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
            resp.status = proto::SeedRunnerStatus::Running.into();
            resp.kind = kind.to_wire();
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
            resp.status = proto::SeedRunnerStatus::Cancelling.into();
            resp.kind = kind.to_wire();
            resp.run_id = run_id;
            resp.step = step;
            resp.completed = completed;
            resp.total = total;
        }
        SeedRunnerState::Settling { run_id } => {
            resp.status = proto::SeedRunnerStatus::Settling.into();
            resp.run_id = run_id;
        }
        SeedRunnerState::Completed {
            kind,
            summary,
            details,
        } => {
            resp.status = proto::SeedRunnerStatus::Completed.into();
            resp.kind = kind.to_wire();
            resp.summary = summary;
            resp.details = details;
        }
        SeedRunnerState::Cancelled { kind, summary } => {
            resp.status = proto::SeedRunnerStatus::Cancelled.into();
            resp.kind = kind.to_wire();
            resp.summary = summary;
        }
        SeedRunnerState::Failed { kind, error } => {
            resp.status = proto::SeedRunnerStatus::Failed.into();
            resp.kind = kind.to_wire();
            resp.error = error;
        }
    }
    resp
}

pub(crate) fn handle_seed_runner(
    req: proto::TransitionSeedRunnerRequest,
) -> Result<proto::TransitionSeedRunnerResponse, ViewModelError> {
    let current = decode_seed_state(&req)?;
    let event = read_variant!(req.event_kind, proto::SeedRunnerEventKind => SeedRunnerEvent {
        Start {
            kind: SeedActionKind::from_wire(req.event_action_kind)?,
            run_id: req.event_run_id,
            step: req.event_step,
        },
        Progress {
            run_id: req.event_run_id,
            step: req.event_step,
            completed: req.event_completed,
            total: req.event_total,
        },
        Cancel { run_id: req.event_run_id },
        IdentityChanged,
        Complete {
            run_id: req.event_run_id,
            summary: req.event_summary,
            details: req.event_details,
        },
        Cancelled { run_id: req.event_run_id, summary: req.event_summary },
        Fail { run_id: req.event_run_id, error: req.event_error },
        Reset,
    });
    let (next, changed) = transition_seed_runner(current, event);
    Ok(encode_seed_response(next, changed))
}
