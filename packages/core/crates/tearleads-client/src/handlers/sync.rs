//! Protobuf RPC handler for `tearleads.client.v1.ClientSyncService`.

use tearleads_proto::client::v1 as proto;
use tearleads_proto::{WireEnum, forward_rpcs, read_variant, write_variant};

use super::sync_codec::{
    decode_lane_candidate, decode_lane_request, decode_lane_run, encode_lane_request,
    encode_lane_run, handle_transition_catch_up, handle_transition_org_sync_pause_map,
    handle_transition_unacknowledged_catch_up,
};
use crate::ClientError;
use crate::sync::attention::{
    SyncRefusalCode, classify_sync_submit_refusal, pick_primary_sync_refusal_code,
};
use crate::sync::lane::{
    SyncLaneRequestEvent, SyncLaneRunEvent, select_coordinator_lane, transition_sync_lane_request,
    transition_sync_lane_run,
};
use crate::sync::pauses::{
    OrganizationSyncPauseRead, OrganizationSyncPauseReadEvent, organization_sync_pauses_unreadable,
    transition_org_sync_pause_read,
};
use crate::sync::purge_ids::{
    PurgeReplacementDomain, derive_purge_replacement_id, derive_purge_replacement_ids_batch,
};
use crate::sync::reconciliation::{
    OwedDiscoveryResumeEvent, OwedDiscoveryResumeState, SharedRefreshEvent, SharedRefreshState,
    transition_owed_discovery_resume, transition_shared_refresh,
};
use crate::sync::settlement::{OutgoingSettlementPass, settle_outgoing_pass_and_decide_rearm};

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

    fn select_coordinator_lane(
        &self,
        request: proto::SelectCoordinatorLaneRequest,
    ) -> Result<proto::SelectCoordinatorLaneResponse, Self::Error> {
        let mut lanes = Vec::with_capacity(request.lanes.len());
        for lane in request.lanes {
            lanes.push(decode_lane_candidate(lane)?);
        }
        let sel = select_coordinator_lane(&lanes, request.now_ms, request.disposed);
        let (has_admitted_lane, admitted_lane_key) = match sel.admitted_lane_key {
            Some(key) => (true, key),
            None => (false, String::new()),
        };
        Ok(proto::SelectCoordinatorLaneResponse {
            has_runnable_work: sel.has_runnable_work,
            structural_pending: sel.structural_pending,
            has_admitted_lane,
            admitted_lane_key,
        })
    }

    fn transition_org_sync_pause_read(
        &self,
        request: proto::TransitionOrgSyncPauseReadRequest,
    ) -> Result<proto::TransitionOrgSyncPauseReadResponse, Self::Error> {
        let current = read_variant!(
            request.status,
            proto::OrgSyncPauseReadStatus => OrganizationSyncPauseRead {
                Unread,
                Reading { after_failure: request.after_failure },
                Read, Failed,
            } else "invalid org sync pause read status"
        );
        let event = read_variant!(
            request.event_kind,
            proto::OrgSyncPauseReadEventKind => OrganizationSyncPauseReadEvent {
                Start, Succeed, Fail,
            } else "invalid org sync pause read event kind"
        );
        let next = transition_org_sync_pause_read(current, event);
        let mut reply = proto::TransitionOrgSyncPauseReadResponse {
            unreadable: organization_sync_pauses_unreadable(next),
            changed: next != current,
            ..proto::TransitionOrgSyncPauseReadResponse::default()
        };
        write_variant!(reply, next, OrganizationSyncPauseRead => proto::OrgSyncPauseReadStatus {
            Unread,
            Reading { after_failure },
            Read, Failed,
        });
        Ok(reply)
    }

    forward_rpcs! {
        proto;
        transition_org_sync_pause_map(TransitionOrgSyncPauseMapRequest)
            -> TransitionOrgSyncPauseMapResponse
            = handle_transition_org_sync_pause_map;
    }

    fn settle_outgoing_pass(
        &self,
        request: proto::SettleOutgoingPassRequest,
    ) -> Result<proto::SettleOutgoingPassResponse, Self::Error> {
        let decision = settle_outgoing_pass_and_decide_rearm(
            request.rekey_only_pass_count,
            OutgoingSettlementPass {
                exhausted_pending_update_count: request.exhausted_pending_update_count,
                outgoing_update_count: request.outgoing_update_count,
                rekeyed_update_count: request.rekeyed_update_count,
                settled_update_count: request.settled_update_count,
            },
        );
        Ok(proto::SettleOutgoingPassResponse {
            next_rekey_only_pass_count: decision.next_rekey_only_pass_count,
            should_rearm: decision.should_rearm,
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

    fn pick_primary_sync_refusal(
        &self,
        request: proto::PickPrimarySyncRefusalRequest,
    ) -> Result<proto::PickPrimarySyncRefusalResponse, Self::Error> {
        let chosen =
            pick_primary_sync_refusal_code(request.refusal_codes.iter().map(String::as_str));
        Ok(match chosen {
            Some(code) => proto::PickPrimarySyncRefusalResponse {
                has_primary: true,
                primary_refusal_code: code.as_str().to_owned(),
            },
            None => proto::PickPrimarySyncRefusalResponse {
                has_primary: false,
                primary_refusal_code: String::new(),
            },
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

    forward_rpcs! {
        proto;
        transition_catch_up(TransitionCatchUpRequest) -> TransitionCatchUpResponse
            = handle_transition_catch_up;
    }

    fn transition_shared_refresh(
        &self,
        request: proto::TransitionSharedRefreshRequest,
    ) -> Result<proto::TransitionSharedRefreshResponse, Self::Error> {
        let current = read_variant!(
            request.status,
            proto::SharedRefreshStatus => SharedRefreshState {
                Queued { waiters: request.waiters },
                Running { waiters: request.waiters },
                Stopping, Settled,
            } else "invalid shared refresh status"
        );
        let event = read_variant!(
            request.event_kind,
            proto::SharedRefreshEventKind => SharedRefreshEvent {
                Joined, Withdrew, Started, Settled,
            } else "invalid shared refresh event kind"
        );
        let mut reply = proto::TransitionSharedRefreshResponse {
            ..proto::TransitionSharedRefreshResponse::default()
        };
        write_variant!(
            reply,
            transition_shared_refresh(current,
            event),
            SharedRefreshState => proto::SharedRefreshStatus {
                Queued { waiters },
                Running { waiters },
                Stopping, Settled,
            }
        );
        Ok(reply)
    }

    forward_rpcs! {
        proto;
        transition_unacknowledged_catch_up(TransitionUnacknowledgedCatchUpRequest)
            -> TransitionUnacknowledgedCatchUpResponse
            = handle_transition_unacknowledged_catch_up;
    }

    fn transition_owed_discovery_resume(
        &self,
        request: proto::TransitionOwedDiscoveryResumeRequest,
    ) -> Result<proto::TransitionOwedDiscoveryResumeResponse, Self::Error> {
        let current = read_variant!(
            request.status,
            proto::OwedDiscoveryResumeStatus => OwedDiscoveryResumeState {
                AwaitingHydration,
                AwaitingAcknowledgement { attempt: request.attempt },
                Done,
            } else "invalid owed discovery resume status"
        );
        let pending = request
            .has_pending_connect_attempt
            .then_some(request.pending_connect_attempt);
        let event = read_variant!(
            request.event_kind,
            proto::OwedDiscoveryResumeEventKind => OwedDiscoveryResumeEvent {
                Hydrated { acknowledged: request.acknowledged, pending_connect_attempt: pending },
                Runtime { acknowledged: request.acknowledged, pending_connect_attempt: pending },
                Reset,
            } else "invalid owed discovery resume event kind"
        );
        let (next, resume) = transition_owed_discovery_resume(current, event);
        let mut reply = proto::TransitionOwedDiscoveryResumeResponse {
            resume,
            ..proto::TransitionOwedDiscoveryResumeResponse::default()
        };
        write_variant!(reply, next, OwedDiscoveryResumeState => proto::OwedDiscoveryResumeStatus {
            AwaitingHydration,
            AwaitingAcknowledgement { attempt },
            Done,
        });
        Ok(reply)
    }

    fn derive_purge_replacement_id(
        &self,
        request: proto::DerivePurgeReplacementIdRequest,
    ) -> Result<proto::DerivePurgeReplacementIdResponse, Self::Error> {
        let domain = PurgeReplacementDomain::from_wire(request.domain)?;
        let replacement_id = derive_purge_replacement_id(
            domain,
            &request.organization_id,
            &request.previous_id,
            &request.secret,
        )?;
        Ok(proto::DerivePurgeReplacementIdResponse { replacement_id })
    }

    fn derive_purge_replacement_ids_batch(
        &self,
        request: proto::DerivePurgeReplacementIdsBatchRequest,
    ) -> Result<proto::DerivePurgeReplacementIdsBatchResponse, Self::Error> {
        let mut decoded = Vec::with_capacity(request.items.len());
        for item in &request.items {
            decoded.push((
                PurgeReplacementDomain::from_wire(item.domain)?,
                item.previous_id.as_str(),
            ));
        }
        let replacement_ids = derive_purge_replacement_ids_batch(
            &request.organization_id,
            &request.secret,
            &decoded,
        )?;
        Ok(proto::DerivePurgeReplacementIdsBatchResponse { replacement_ids })
    }
}
