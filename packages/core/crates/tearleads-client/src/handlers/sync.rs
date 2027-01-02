//! Protobuf RPC handler for `tearleads.client.v1.ClientSyncService`.

use tearleads_proto::client::v1 as proto;
use tearleads_proto::{read_variant, write_variant};

use super::invalid;
use crate::ClientError;
use crate::sync::attention::{SyncRefusalCode, classify_sync_submit_refusal};
use crate::sync::lane::{
    SyncLaneRequest, SyncLaneRequestEvent, SyncLaneRun, SyncLaneRunEvent,
    transition_sync_lane_request, transition_sync_lane_run,
};

fn decode_lane_run(state: Option<proto::SyncLaneRunState>) -> Result<SyncLaneRun, ClientError> {
    let raw = state.ok_or_else(|| invalid("sync lane run state is required"))?;
    let state = read_variant!(raw.status, proto::SyncLaneRunStatus => SyncLaneRun {
        Idle,
        Running { token: raw.token_id },
        Abandoned { token: raw.token_id },
        BackingOff { token: raw.token_id },
    } else "invalid sync lane run status");
    Ok(state)
}

fn encode_lane_run(run: SyncLaneRun) -> proto::SyncLaneRunState {
    let (status, token_id) = match run {
        SyncLaneRun::Idle => (proto::SyncLaneRunStatus::Idle, 0),
        SyncLaneRun::Running { token } => (proto::SyncLaneRunStatus::Running, token),
        SyncLaneRun::Abandoned { token } => (proto::SyncLaneRunStatus::Abandoned, token),
        SyncLaneRun::BackingOff { token } => (proto::SyncLaneRunStatus::BackingOff, token),
    };
    proto::SyncLaneRunState {
        status: status.into(),
        token_id,
    }
}

fn decode_lane_request(
    state: Option<proto::SyncLaneRequestState>,
) -> Result<SyncLaneRequest, ClientError> {
    let raw = state.ok_or_else(|| invalid("sync lane request state is required"))?;
    let state = read_variant!(raw.status, proto::SyncLaneRequestStatus => SyncLaneRequest {
        None, Queued,
        Delayed { not_before_at_ms: raw.not_before_at_ms },
    } else "invalid sync lane request status");
    Ok(state)
}

fn encode_lane_request(request: SyncLaneRequest) -> proto::SyncLaneRequestState {
    let mut reply = proto::SyncLaneRequestState::default();
    write_variant!(reply, request, SyncLaneRequest => proto::SyncLaneRequestStatus {
        None, Queued,
        Delayed { not_before_at_ms },
    });
    reply
}

pub(super) struct ClientSyncHandler;

impl proto::ClientSyncServiceHandler for ClientSyncHandler {
    type Error = ClientError;

    fn transition_sync_lane_run(
        &self,
        request: proto::TransitionSyncLaneRunRequest,
    ) -> Result<proto::TransitionSyncLaneRunResponse, Self::Error> {
        let current = decode_lane_run(request.state)?;
        let token = request.event_token_id;
        let event = read_variant!(
            request.event_kind,
            proto::SyncLaneRunEventKind => SyncLaneRunEvent {
                Start { token },
                Settle { token },
                TimeOut { token },
                BackOff { token },
                BackoffExpire { token },
            } else "invalid sync lane run event kind"
        );
        Ok(proto::TransitionSyncLaneRunResponse {
            state: Some(encode_lane_run(transition_sync_lane_run(current, event))),
        })
    }

    fn transition_sync_lane_request(
        &self,
        request: proto::TransitionSyncLaneRequestRequest,
    ) -> Result<proto::TransitionSyncLaneRequestResponse, Self::Error> {
        let current = decode_lane_request(request.state)?;
        let event = read_variant!(
            request.event_kind,
            proto::SyncLaneRequestEventKind => SyncLaneRequestEvent {
                Request,
                RequestAfter { not_before_at_ms: request.not_before_at_ms },
                DelayElapse { not_before_at_ms: request.not_before_at_ms },
                Clear,
            } else "invalid sync lane request event kind"
        );
        Ok(proto::TransitionSyncLaneRequestResponse {
            state: Some(encode_lane_request(transition_sync_lane_request(
                current, event,
            ))),
        })
    }

    fn classify_sync_refusal(
        &self,
        request: proto::ClassifySyncRefusalRequest,
    ) -> Result<proto::ClassifySyncRefusalResponse, Self::Error> {
        let Some(code) = SyncRefusalCode::parse(&request.refusal_code) else {
            return Ok(proto::ClassifySyncRefusalResponse {
                valid: false,
                attention_category: String::new(),
                priority: 0,
            });
        };
        let category = code.category();
        Ok(proto::ClassifySyncRefusalResponse {
            valid: true,
            attention_category: category.as_str().to_owned(),
            priority: category.priority(),
        })
    }

    fn classify_sync_submit_refusal(
        &self,
        request: proto::ClassifySyncSubmitRefusalRequest,
    ) -> Result<proto::ClassifySyncSubmitRefusalResponse, Self::Error> {
        let status = request.has_status.then_some(request.status);
        let code = (!request.code.is_empty()).then_some(request.code.as_str());
        let refusal = classify_sync_submit_refusal(status, code, &request.message);
        Ok(proto::ClassifySyncSubmitRefusalResponse {
            refusal_code: refusal.as_str().to_owned(),
            attention_category: refusal.category().as_str().to_owned(),
        })
    }
}
