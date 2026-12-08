//! Protobuf RPC handler for `tearleads.client.v1.ClientSyncService`.

use tearleads_proto::client::v1::{
    ClassifySyncRefusalRequest, ClassifySyncRefusalResponse, ClassifySyncSubmitRefusalRequest,
    ClassifySyncSubmitRefusalResponse, ClientSyncServiceHandler, DerivePurgeReplacementIdRequest,
    DerivePurgeReplacementIdResponse, DerivePurgeReplacementIdsBatchRequest,
    DerivePurgeReplacementIdsBatchResponse, OrgSyncPauseReadEventKind, OrgSyncPauseReadStatus,
    OwedDiscoveryResumeEventKind, OwedDiscoveryResumeStatus, PickPrimarySyncRefusalRequest,
    PickPrimarySyncRefusalResponse, SelectCoordinatorLaneRequest, SelectCoordinatorLaneResponse,
    SettleOutgoingPassRequest, SettleOutgoingPassResponse, SharedRefreshEventKind,
    SharedRefreshStatus, SyncLaneRequestEventKind, SyncLaneRunEventKind, TransitionCatchUpRequest,
    TransitionCatchUpResponse, TransitionOrgSyncPauseMapRequest, TransitionOrgSyncPauseMapResponse,
    TransitionOrgSyncPauseReadRequest, TransitionOrgSyncPauseReadResponse,
    TransitionOwedDiscoveryResumeRequest, TransitionOwedDiscoveryResumeResponse,
    TransitionSharedRefreshRequest, TransitionSharedRefreshResponse,
    TransitionSyncLaneRequestRequest, TransitionSyncLaneRequestResponse,
    TransitionSyncLaneRunRequest, TransitionSyncLaneRunResponse,
    TransitionUnacknowledgedCatchUpRequest, TransitionUnacknowledgedCatchUpResponse,
};

use super::sync_codec::{
    decode_lane_candidate, decode_lane_request, decode_lane_run, decode_purge_domain,
    encode_lane_request, encode_lane_run, handle_transition_catch_up,
    handle_transition_org_sync_pause_map, handle_transition_unacknowledged_catch_up, invalid,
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
use crate::sync::purge_ids::{derive_purge_replacement_id, derive_purge_replacement_ids_batch};
use crate::sync::reconciliation::{
    OwedDiscoveryResumeEvent, OwedDiscoveryResumeState, SharedRefreshEvent, SharedRefreshState,
    transition_owed_discovery_resume, transition_shared_refresh,
};
use crate::sync::settlement::{OutgoingSettlementPass, settle_outgoing_pass_and_decide_rearm};

pub(super) struct ClientSyncHandler;

impl ClientSyncServiceHandler for ClientSyncHandler {
    type Error = ClientError;

    fn transition_sync_lane_run(
        &self,
        request: TransitionSyncLaneRunRequest,
    ) -> Result<TransitionSyncLaneRunResponse, Self::Error> {
        let current = decode_lane_run(request.state)?;
        let token = request.event_token_id;
        let event = match SyncLaneRunEventKind::try_from(request.event_kind) {
            Ok(SyncLaneRunEventKind::Start) => SyncLaneRunEvent::Start { token },
            Ok(SyncLaneRunEventKind::Settle) => SyncLaneRunEvent::Settle { token },
            Ok(SyncLaneRunEventKind::TimeOut) => SyncLaneRunEvent::TimeOut { token },
            Ok(SyncLaneRunEventKind::BackOff) => SyncLaneRunEvent::BackOff { token },
            Ok(SyncLaneRunEventKind::BackoffExpire) => SyncLaneRunEvent::BackoffExpire { token },
            Ok(SyncLaneRunEventKind::Unspecified) | Err(_) => {
                return Err(invalid("invalid sync lane run event kind"));
            }
        };
        Ok(TransitionSyncLaneRunResponse {
            state: Some(encode_lane_run(transition_sync_lane_run(current, event))),
        })
    }

    fn transition_sync_lane_request(
        &self,
        request: TransitionSyncLaneRequestRequest,
    ) -> Result<TransitionSyncLaneRequestResponse, Self::Error> {
        let current = decode_lane_request(request.state)?;
        let event = match SyncLaneRequestEventKind::try_from(request.event_kind) {
            Ok(SyncLaneRequestEventKind::Request) => SyncLaneRequestEvent::Request,
            Ok(SyncLaneRequestEventKind::RequestAfter) => SyncLaneRequestEvent::RequestAfter {
                not_before_at_ms: request.not_before_at_ms,
            },
            Ok(SyncLaneRequestEventKind::DelayElapse) => SyncLaneRequestEvent::DelayElapse {
                not_before_at_ms: request.not_before_at_ms,
            },
            Ok(SyncLaneRequestEventKind::Clear) => SyncLaneRequestEvent::Clear,
            Ok(SyncLaneRequestEventKind::Unspecified) | Err(_) => {
                return Err(invalid("invalid sync lane request event kind"));
            }
        };
        Ok(TransitionSyncLaneRequestResponse {
            state: Some(encode_lane_request(transition_sync_lane_request(
                current, event,
            ))),
        })
    }

    fn select_coordinator_lane(
        &self,
        request: SelectCoordinatorLaneRequest,
    ) -> Result<SelectCoordinatorLaneResponse, Self::Error> {
        let mut lanes = Vec::with_capacity(request.lanes.len());
        for lane in request.lanes {
            lanes.push(decode_lane_candidate(lane)?);
        }
        let sel = select_coordinator_lane(&lanes, request.now_ms, request.disposed);
        let (has_admitted_lane, admitted_lane_key) = match sel.admitted_lane_key {
            Some(key) => (true, key),
            None => (false, String::new()),
        };
        Ok(SelectCoordinatorLaneResponse {
            has_runnable_work: sel.has_runnable_work,
            structural_pending: sel.structural_pending,
            has_admitted_lane,
            admitted_lane_key,
        })
    }

    fn transition_org_sync_pause_read(
        &self,
        request: TransitionOrgSyncPauseReadRequest,
    ) -> Result<TransitionOrgSyncPauseReadResponse, Self::Error> {
        let current = match OrgSyncPauseReadStatus::try_from(request.status) {
            Ok(OrgSyncPauseReadStatus::Unread) => OrganizationSyncPauseRead::Unread,
            Ok(OrgSyncPauseReadStatus::Reading) => OrganizationSyncPauseRead::Reading {
                after_failure: request.after_failure,
            },
            Ok(OrgSyncPauseReadStatus::Read) => OrganizationSyncPauseRead::Read,
            Ok(OrgSyncPauseReadStatus::Failed) => OrganizationSyncPauseRead::Failed,
            Ok(OrgSyncPauseReadStatus::Unspecified) | Err(_) => {
                return Err(invalid("invalid org sync pause read status"));
            }
        };
        let event = match OrgSyncPauseReadEventKind::try_from(request.event_kind) {
            Ok(OrgSyncPauseReadEventKind::Start) => OrganizationSyncPauseReadEvent::Start,
            Ok(OrgSyncPauseReadEventKind::Succeed) => OrganizationSyncPauseReadEvent::Succeed,
            Ok(OrgSyncPauseReadEventKind::Fail) => OrganizationSyncPauseReadEvent::Fail,
            Ok(OrgSyncPauseReadEventKind::Unspecified) | Err(_) => {
                return Err(invalid("invalid org sync pause read event kind"));
            }
        };
        let next = transition_org_sync_pause_read(current, event);
        let (status, after_failure) = match next {
            OrganizationSyncPauseRead::Unread => (OrgSyncPauseReadStatus::Unread, false),
            OrganizationSyncPauseRead::Reading { after_failure } => {
                (OrgSyncPauseReadStatus::Reading, after_failure)
            }
            OrganizationSyncPauseRead::Read => (OrgSyncPauseReadStatus::Read, false),
            OrganizationSyncPauseRead::Failed => (OrgSyncPauseReadStatus::Failed, false),
        };
        Ok(TransitionOrgSyncPauseReadResponse {
            status: status.into(),
            after_failure,
            unreadable: organization_sync_pauses_unreadable(next),
            changed: next != current,
        })
    }

    fn transition_org_sync_pause_map(
        &self,
        request: TransitionOrgSyncPauseMapRequest,
    ) -> Result<TransitionOrgSyncPauseMapResponse, Self::Error> {
        handle_transition_org_sync_pause_map(request)
    }

    fn settle_outgoing_pass(
        &self,
        request: SettleOutgoingPassRequest,
    ) -> Result<SettleOutgoingPassResponse, Self::Error> {
        let decision = settle_outgoing_pass_and_decide_rearm(
            request.rekey_only_pass_count,
            OutgoingSettlementPass {
                exhausted_pending_update_count: request.exhausted_pending_update_count,
                outgoing_update_count: request.outgoing_update_count,
                rekeyed_update_count: request.rekeyed_update_count,
                settled_update_count: request.settled_update_count,
            },
        );
        Ok(SettleOutgoingPassResponse {
            next_rekey_only_pass_count: decision.next_rekey_only_pass_count,
            should_rearm: decision.should_rearm,
        })
    }

    fn classify_sync_refusal(
        &self,
        request: ClassifySyncRefusalRequest,
    ) -> Result<ClassifySyncRefusalResponse, Self::Error> {
        let Some(code) = SyncRefusalCode::parse(&request.refusal_code) else {
            return Ok(ClassifySyncRefusalResponse {
                valid: false,
                attention_category: String::new(),
                priority: 0,
            });
        };
        let category = code.category();
        Ok(ClassifySyncRefusalResponse {
            valid: true,
            attention_category: category.as_str().to_owned(),
            priority: category.priority(),
        })
    }

    fn pick_primary_sync_refusal(
        &self,
        request: PickPrimarySyncRefusalRequest,
    ) -> Result<PickPrimarySyncRefusalResponse, Self::Error> {
        let chosen =
            pick_primary_sync_refusal_code(request.refusal_codes.iter().map(String::as_str));
        Ok(match chosen {
            Some(code) => PickPrimarySyncRefusalResponse {
                has_primary: true,
                primary_refusal_code: code.as_str().to_owned(),
            },
            None => PickPrimarySyncRefusalResponse {
                has_primary: false,
                primary_refusal_code: String::new(),
            },
        })
    }

    fn classify_sync_submit_refusal(
        &self,
        request: ClassifySyncSubmitRefusalRequest,
    ) -> Result<ClassifySyncSubmitRefusalResponse, Self::Error> {
        let status = request.has_status.then_some(request.status);
        let code = (!request.code.is_empty()).then_some(request.code.as_str());
        let refusal = classify_sync_submit_refusal(status, code, &request.message);
        Ok(ClassifySyncSubmitRefusalResponse {
            refusal_code: refusal.as_str().to_owned(),
            attention_category: refusal.category().as_str().to_owned(),
        })
    }

    fn transition_catch_up(
        &self,
        request: TransitionCatchUpRequest,
    ) -> Result<TransitionCatchUpResponse, Self::Error> {
        handle_transition_catch_up(request)
    }

    fn transition_shared_refresh(
        &self,
        request: TransitionSharedRefreshRequest,
    ) -> Result<TransitionSharedRefreshResponse, Self::Error> {
        let current = match SharedRefreshStatus::try_from(request.status) {
            Ok(SharedRefreshStatus::Queued) => SharedRefreshState::Queued {
                waiters: request.waiters,
            },
            Ok(SharedRefreshStatus::Running) => SharedRefreshState::Running {
                waiters: request.waiters,
            },
            Ok(SharedRefreshStatus::Stopping) => SharedRefreshState::Stopping,
            Ok(SharedRefreshStatus::Settled) => SharedRefreshState::Settled,
            Ok(SharedRefreshStatus::Unspecified) | Err(_) => {
                return Err(invalid("invalid shared refresh status"));
            }
        };
        let event = match SharedRefreshEventKind::try_from(request.event_kind) {
            Ok(SharedRefreshEventKind::Joined) => SharedRefreshEvent::Joined,
            Ok(SharedRefreshEventKind::Withdrew) => SharedRefreshEvent::Withdrew,
            Ok(SharedRefreshEventKind::Started) => SharedRefreshEvent::Started,
            Ok(SharedRefreshEventKind::Settled) => SharedRefreshEvent::Settled,
            Ok(SharedRefreshEventKind::Unspecified) | Err(_) => {
                return Err(invalid("invalid shared refresh event kind"));
            }
        };
        let (status, waiters) = match transition_shared_refresh(current, event) {
            SharedRefreshState::Queued { waiters } => (SharedRefreshStatus::Queued, waiters),
            SharedRefreshState::Running { waiters } => (SharedRefreshStatus::Running, waiters),
            SharedRefreshState::Stopping => (SharedRefreshStatus::Stopping, 0),
            SharedRefreshState::Settled => (SharedRefreshStatus::Settled, 0),
        };
        Ok(TransitionSharedRefreshResponse {
            status: status.into(),
            waiters,
        })
    }

    fn transition_unacknowledged_catch_up(
        &self,
        request: TransitionUnacknowledgedCatchUpRequest,
    ) -> Result<TransitionUnacknowledgedCatchUpResponse, Self::Error> {
        handle_transition_unacknowledged_catch_up(request)
    }

    fn transition_owed_discovery_resume(
        &self,
        request: TransitionOwedDiscoveryResumeRequest,
    ) -> Result<TransitionOwedDiscoveryResumeResponse, Self::Error> {
        let current = match OwedDiscoveryResumeStatus::try_from(request.status) {
            Ok(OwedDiscoveryResumeStatus::AwaitingHydration) => {
                OwedDiscoveryResumeState::AwaitingHydration
            }
            Ok(OwedDiscoveryResumeStatus::AwaitingAcknowledgement) => {
                OwedDiscoveryResumeState::AwaitingAcknowledgement {
                    attempt: request.attempt,
                }
            }
            Ok(OwedDiscoveryResumeStatus::Done) => OwedDiscoveryResumeState::Done,
            Ok(OwedDiscoveryResumeStatus::Unspecified) | Err(_) => {
                return Err(invalid("invalid owed discovery resume status"));
            }
        };
        let pending = request
            .has_pending_connect_attempt
            .then_some(request.pending_connect_attempt);
        let event = match OwedDiscoveryResumeEventKind::try_from(request.event_kind) {
            Ok(OwedDiscoveryResumeEventKind::Hydrated) => OwedDiscoveryResumeEvent::Hydrated {
                acknowledged: request.acknowledged,
                pending_connect_attempt: pending,
            },
            Ok(OwedDiscoveryResumeEventKind::Runtime) => OwedDiscoveryResumeEvent::Runtime {
                acknowledged: request.acknowledged,
                pending_connect_attempt: pending,
            },
            Ok(OwedDiscoveryResumeEventKind::Reset) => OwedDiscoveryResumeEvent::Reset,
            Ok(OwedDiscoveryResumeEventKind::Unspecified) | Err(_) => {
                return Err(invalid("invalid owed discovery resume event kind"));
            }
        };
        let (next, resume) = transition_owed_discovery_resume(current, event);
        let (status, attempt) = match next {
            OwedDiscoveryResumeState::AwaitingHydration => {
                (OwedDiscoveryResumeStatus::AwaitingHydration, 0)
            }
            OwedDiscoveryResumeState::AwaitingAcknowledgement { attempt } => {
                (OwedDiscoveryResumeStatus::AwaitingAcknowledgement, attempt)
            }
            OwedDiscoveryResumeState::Done => (OwedDiscoveryResumeStatus::Done, 0),
        };
        Ok(TransitionOwedDiscoveryResumeResponse {
            status: status.into(),
            attempt,
            resume,
        })
    }

    fn derive_purge_replacement_id(
        &self,
        request: DerivePurgeReplacementIdRequest,
    ) -> Result<DerivePurgeReplacementIdResponse, Self::Error> {
        let domain = decode_purge_domain(request.domain)?;
        let replacement_id = derive_purge_replacement_id(
            domain,
            &request.organization_id,
            &request.previous_id,
            &request.secret,
        )?;
        Ok(DerivePurgeReplacementIdResponse { replacement_id })
    }

    fn derive_purge_replacement_ids_batch(
        &self,
        request: DerivePurgeReplacementIdsBatchRequest,
    ) -> Result<DerivePurgeReplacementIdsBatchResponse, Self::Error> {
        let mut decoded = Vec::with_capacity(request.items.len());
        for item in &request.items {
            decoded.push((decode_purge_domain(item.domain)?, item.previous_id.as_str()));
        }
        let replacement_ids = derive_purge_replacement_ids_batch(
            &request.organization_id,
            &request.secret,
            &decoded,
        )?;
        Ok(DerivePurgeReplacementIdsBatchResponse { replacement_ids })
    }
}
