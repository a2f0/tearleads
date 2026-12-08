//! Container hydration & connect-attempt wait RPC handlers for
//! `tearleads.client.v1.ClientSubsystemsService`.

use tearleads_proto::client::v1::{
    ConnectAttemptReleaseSource as ProtoReleaseSource,
    ConnectAttemptWaitEventKind as ProtoWaitEvent, ConnectAttemptWaitStatus as ProtoWaitStatus,
    ReconnectRefreshEventKind as ProtoReconnectEvent,
    ReconnectRefreshOutcome as ProtoReconnectOutcome,
    ReconnectRefreshStatus as ProtoReconnectStatus, TransitionConnectAttemptWaitRequest,
    TransitionConnectAttemptWaitResponse, TransitionReconnectRefreshRequest,
    TransitionReconnectRefreshResponse, TransitionTreeCatchUpRequest,
    TransitionTreeCatchUpResponse, TreeCatchUpEventKind as ProtoTreeEvent,
    TreeCatchUpStatus as ProtoTreeStatus,
};

use crate::ClientError;
use crate::subsystems::containers::{
    ConnectAttemptReleaseSource, ConnectAttemptWaitEvent, ConnectAttemptWaitState,
    ReconnectRefreshEvent, ReconnectRefreshOutcome, ReconnectRefreshState, TreeCatchUpStatus,
    transition_connect_attempt_wait, transition_reconnect_refresh, transition_tree_catch_up,
};

fn invalid(msg: &str) -> ClientError {
    ClientError::InvalidArgument(msg.to_owned())
}

pub(crate) fn handle_connect_attempt_wait(
    req: TransitionConnectAttemptWaitRequest,
) -> Result<TransitionConnectAttemptWaitResponse, ClientError> {
    let current = match ProtoWaitStatus::try_from(req.status) {
        Ok(ProtoWaitStatus::None) => ConnectAttemptWaitState::None,
        Ok(ProtoWaitStatus::Waiting) => ConnectAttemptWaitState::Waiting {
            attempt: req.current_attempt,
        },
        Ok(ProtoWaitStatus::Yielded) => ConnectAttemptWaitState::Yielded,
        _ => return Err(invalid("invalid ConnectAttemptWaitStatus")),
    };
    let event = match ProtoWaitEvent::try_from(req.event_kind) {
        Ok(ProtoWaitEvent::Hold) => ConnectAttemptWaitEvent::Hold {
            pending_connect_attempt: req.pending_connect_attempt,
        },
        Ok(ProtoWaitEvent::Yield) => ConnectAttemptWaitEvent::Yield,
        Ok(ProtoWaitEvent::Observe) => ConnectAttemptWaitEvent::Observe {
            pending_connect_attempt: req.pending_connect_attempt,
            acknowledged: req.acknowledged,
        },
        Ok(ProtoWaitEvent::Covered) => ConnectAttemptWaitEvent::Covered,
        Ok(ProtoWaitEvent::AcknowledgementLost) => ConnectAttemptWaitEvent::AcknowledgementLost,
        Ok(ProtoWaitEvent::Reset) => ConnectAttemptWaitEvent::Reset,
        _ => return Err(invalid("invalid ConnectAttemptWaitEventKind")),
    };
    let out = transition_connect_attempt_wait(current, event);
    let (status, attempt) = match out.next {
        ConnectAttemptWaitState::None => (ProtoWaitStatus::None, 0.0),
        ConnectAttemptWaitState::Waiting { attempt } => (ProtoWaitStatus::Waiting, attempt),
        ConnectAttemptWaitState::Yielded => (ProtoWaitStatus::Yielded, 0.0),
    };
    let release_source = match out.release_source {
        ConnectAttemptReleaseSource::None => ProtoReleaseSource::None,
        ConnectAttemptReleaseSource::EventRequest => ProtoReleaseSource::EventRequest,
        ConnectAttemptReleaseSource::StateRequest => ProtoReleaseSource::StateRequest,
    };
    Ok(TransitionConnectAttemptWaitResponse {
        status: status.into(),
        attempt,
        use_event_request: out.use_event_request,
        release_source: release_source.into(),
        changed: out.changed,
    })
}

pub(crate) fn handle_reconnect_refresh(
    req: TransitionReconnectRefreshRequest,
) -> Result<TransitionReconnectRefreshResponse, ClientError> {
    let current = match ProtoReconnectStatus::try_from(req.status) {
        Ok(ProtoReconnectStatus::Idle) => ReconnectRefreshState::Idle,
        Ok(ProtoReconnectStatus::Deferred) => ReconnectRefreshState::Deferred,
        Ok(ProtoReconnectStatus::Disposed) => ReconnectRefreshState::Disposed,
        Ok(ProtoReconnectStatus::Pending) => ReconnectRefreshState::Pending {
            delay_ms: req.delay_ms,
            refusals: req.refusals,
        },
        Ok(ProtoReconnectStatus::Crawling) => ReconnectRefreshState::Crawling {
            delay_ms: req.delay_ms,
            refusals: req.refusals,
        },
        Ok(ProtoReconnectStatus::Backoff) => ReconnectRefreshState::Backoff {
            delay_ms: req.delay_ms,
            refusals: req.refusals,
        },
        _ => return Err(invalid("invalid ReconnectRefreshStatus")),
    };
    let event = match ProtoReconnectEvent::try_from(req.event_kind) {
        Ok(ProtoReconnectEvent::Acknowledged) => ReconnectRefreshEvent::Acknowledged,
        Ok(ProtoReconnectEvent::RuntimeChanged) => ReconnectRefreshEvent::RuntimeChanged,
        Ok(ProtoReconnectEvent::Disposed) => ReconnectRefreshEvent::Disposed,
        Ok(ProtoReconnectEvent::Start) => ReconnectRefreshEvent::Start,
        Ok(ProtoReconnectEvent::Finish) => {
            let outcome = match ProtoReconnectOutcome::try_from(req.outcome) {
                Ok(ProtoReconnectOutcome::Complete) => ReconnectRefreshOutcome::Complete,
                Ok(ProtoReconnectOutcome::Retry) => ReconnectRefreshOutcome::Retry,
                Ok(ProtoReconnectOutcome::Refused) => ReconnectRefreshOutcome::Refused,
                Ok(ProtoReconnectOutcome::Busy) => ReconnectRefreshOutcome::Busy,
                Ok(ProtoReconnectOutcome::UnexpectedFailure) => {
                    ReconnectRefreshOutcome::UnexpectedFailure
                }
                _ => return Err(invalid("invalid ReconnectRefreshOutcome")),
            };
            ReconnectRefreshEvent::Finish {
                same_crawl: req.same_crawl,
                outcome,
            }
        }
        Ok(ProtoReconnectEvent::Retry) => ReconnectRefreshEvent::Retry {
            same_crawl: req.same_crawl,
        },
        _ => return Err(invalid("invalid ReconnectRefreshEventKind")),
    };
    let out = transition_reconnect_refresh(current, event);
    let (status, delay_ms, refusals) = match out.next {
        ReconnectRefreshState::Idle => (ProtoReconnectStatus::Idle, 0.0, 0),
        ReconnectRefreshState::Deferred => (ProtoReconnectStatus::Deferred, 0.0, 0),
        ReconnectRefreshState::Disposed => (ProtoReconnectStatus::Disposed, 0.0, 0),
        ReconnectRefreshState::Pending { delay_ms, refusals } => {
            (ProtoReconnectStatus::Pending, delay_ms, refusals)
        }
        ReconnectRefreshState::Crawling { delay_ms, refusals } => {
            (ProtoReconnectStatus::Crawling, delay_ms, refusals)
        }
        ReconnectRefreshState::Backoff { delay_ms, refusals } => {
            (ProtoReconnectStatus::Backoff, delay_ms, refusals)
        }
    };
    Ok(TransitionReconnectRefreshResponse {
        status: status.into(),
        delay_ms,
        refusals,
        use_event_crawl: out.use_event_crawl,
        changed: out.changed,
    })
}

pub(crate) fn handle_tree_catch_up(
    req: TransitionTreeCatchUpRequest,
) -> Result<TransitionTreeCatchUpResponse, ClientError> {
    let current = match ProtoTreeStatus::try_from(req.status) {
        Ok(ProtoTreeStatus::None) => TreeCatchUpStatus::None,
        Ok(ProtoTreeStatus::Owed) => TreeCatchUpStatus::Owed,
        Ok(ProtoTreeStatus::Complete) => TreeCatchUpStatus::Complete,
        Ok(ProtoTreeStatus::Incomplete) => TreeCatchUpStatus::Incomplete,
        _ => return Err(invalid("invalid TreeCatchUpStatus")),
    };
    let is_owed = match ProtoTreeEvent::try_from(req.event_kind) {
        Ok(ProtoTreeEvent::Owed) => true,
        Ok(ProtoTreeEvent::Settled) => false,
        _ => return Err(invalid("invalid TreeCatchUpEventKind")),
    };
    let (next, changed) = transition_tree_catch_up(current, is_owed, req.complete);
    let status = match next {
        TreeCatchUpStatus::None => ProtoTreeStatus::None,
        TreeCatchUpStatus::Owed => ProtoTreeStatus::Owed,
        TreeCatchUpStatus::Complete => ProtoTreeStatus::Complete,
        TreeCatchUpStatus::Incomplete => ProtoTreeStatus::Incomplete,
    };
    Ok(TransitionTreeCatchUpResponse {
        status: status.into(),
        changed,
    })
}
