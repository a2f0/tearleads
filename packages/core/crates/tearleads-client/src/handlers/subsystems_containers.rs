//! Container hydration & connect-attempt wait RPC handlers for
//! `tearleads.client.v1.ClientSubsystemsService`.

use tearleads_proto::client::v1 as proto;
use tearleads_proto::{WireEnum, read_variant, wire_enums, write_variant};

use crate::ClientError;
use crate::subsystems::containers::{
    ConnectAttemptReleaseSource, ConnectAttemptWaitEvent, ConnectAttemptWaitState,
    ReconnectRefreshEvent, ReconnectRefreshOutcome, ReconnectRefreshState, TreeCatchUpStatus,
    transition_connect_attempt_wait, transition_reconnect_refresh, transition_tree_catch_up,
};

wire_enums! {
    ConnectAttemptReleaseSource = proto::ConnectAttemptReleaseSource {
        None, EventRequest, StateRequest,
    };
    TreeCatchUpStatus = proto::TreeCatchUpStatus { None, Owed, Complete, Incomplete };
    ReconnectRefreshOutcome = proto::ReconnectRefreshOutcome {
        Complete, Retry, Refused, Busy, UnexpectedFailure,
    };
}

pub(crate) fn handle_connect_attempt_wait(
    req: proto::TransitionConnectAttemptWaitRequest,
) -> Result<proto::TransitionConnectAttemptWaitResponse, ClientError> {
    let current = read_variant!(
        req.status,
        proto::ConnectAttemptWaitStatus => ConnectAttemptWaitState {
            None,
            Waiting { attempt: req.current_attempt },
            Yielded,
        }
    );
    let event = read_variant!(
        req.event_kind,
        proto::ConnectAttemptWaitEventKind => ConnectAttemptWaitEvent {
            Hold { pending_connect_attempt: req.pending_connect_attempt },
            Yield,
            Observe {
                pending_connect_attempt: req.pending_connect_attempt,
                acknowledged: req.acknowledged,
            },
            Covered, AcknowledgementLost, Reset,
        }
    );
    let out = transition_connect_attempt_wait(current, event);
    let release_source = out.release_source.to_wire();
    let mut reply = proto::TransitionConnectAttemptWaitResponse {
        use_event_request: out.use_event_request,
        release_source,
        changed: out.changed,
        ..proto::TransitionConnectAttemptWaitResponse::default()
    };
    write_variant!(reply, out.next, ConnectAttemptWaitState => proto::ConnectAttemptWaitStatus {
        None,
        Waiting { attempt },
        Yielded,
    });
    Ok(reply)
}

pub(crate) fn handle_reconnect_refresh(
    req: proto::TransitionReconnectRefreshRequest,
) -> Result<proto::TransitionReconnectRefreshResponse, ClientError> {
    let current = read_variant!(req.status, proto::ReconnectRefreshStatus => ReconnectRefreshState {
        Idle, Deferred, Disposed,
        Pending { delay_ms: req.delay_ms, refusals: req.refusals },
        Crawling { delay_ms: req.delay_ms, refusals: req.refusals },
        Backoff { delay_ms: req.delay_ms, refusals: req.refusals },
    });
    let event = read_variant!(
        req.event_kind,
        proto::ReconnectRefreshEventKind => ReconnectRefreshEvent {
            Acknowledged, RuntimeChanged, Disposed, Start,
            Finish {
                same_crawl: req.same_crawl,
                outcome: ReconnectRefreshOutcome::from_wire(req.outcome)?,
            },
            Retry { same_crawl: req.same_crawl },
        }
    );
    let out = transition_reconnect_refresh(current, event);
    let mut reply = proto::TransitionReconnectRefreshResponse {
        use_event_crawl: out.use_event_crawl,
        changed: out.changed,
        ..proto::TransitionReconnectRefreshResponse::default()
    };
    write_variant!(reply, out.next, ReconnectRefreshState => proto::ReconnectRefreshStatus {
        Idle, Deferred, Disposed,
        Pending { delay_ms, refusals },
        Crawling { delay_ms, refusals },
        Backoff { delay_ms, refusals },
    });
    Ok(reply)
}

pub(crate) fn handle_tree_catch_up(
    req: proto::TransitionTreeCatchUpRequest,
) -> Result<proto::TransitionTreeCatchUpResponse, ClientError> {
    let current = TreeCatchUpStatus::from_wire(req.status)?;
    let is_owed = read_variant!(req.event_kind, proto::TreeCatchUpEventKind {
        Owed => true,
        Settled => false,
    });
    let (next, changed) = transition_tree_catch_up(current, is_owed, req.complete);
    let status = next.to_wire();
    Ok(proto::TransitionTreeCatchUpResponse { status, changed })
}
