//! Protobuf codec helpers for `tearleads.client.v1.ClientSyncService`.

use tearleads_proto::client::v1::{
    CatchUpEventKind, CatchUpStateProto, CatchUpStatus, ContainerPendingGeneration,
    CoordinatorLaneCandidate, OrgSyncPauseEntry, OrgSyncPauseEntryStatus, OrgSyncPauseMapEventKind,
    PurgeReplacementDomain as ProtoPurgeDomain, SyncLanePhase as ProtoSyncLanePhase,
    SyncLaneRequestState, SyncLaneRequestStatus, SyncLaneRunState, SyncLaneRunStatus,
    TransitionCatchUpRequest, TransitionCatchUpResponse, TransitionOrgSyncPauseMapRequest,
    TransitionOrgSyncPauseMapResponse, TransitionUnacknowledgedCatchUpRequest,
    TransitionUnacknowledgedCatchUpResponse, UnacknowledgedCatchUpEffect as ProtoUnackEffect,
    UnacknowledgedCatchUpEventKind, UnacknowledgedCatchUpStatus,
};

use crate::ClientError;
use crate::sync::catchup::{
    CatchUpEvent, CatchUpListings, CatchUpPending, CatchUpState, transition_catch_up,
};
use crate::sync::lane::{CoordinatorLaneInput, SyncLanePhase, SyncLaneRequest, SyncLaneRun};
use crate::sync::pauses::{
    OrganizationSyncPauseEntry, OrganizationSyncPauseEvent, OrganizationSyncPauseMap,
    transition_org_sync_pause_map,
};
use crate::sync::purge_ids::PurgeReplacementDomain;
use crate::sync::reconciliation::{
    UnacknowledgedCatchUpEffect, UnacknowledgedCatchUpEvent, UnacknowledgedCatchUpState,
    transition_unacknowledged_catch_up,
};

pub(super) fn invalid(msg: &str) -> ClientError {
    ClientError::InvalidArgument(msg.to_owned())
}

pub(super) fn decode_lane_run(state: Option<SyncLaneRunState>) -> Result<SyncLaneRun, ClientError> {
    let proto = state.ok_or_else(|| invalid("sync lane run state is required"))?;
    match SyncLaneRunStatus::try_from(proto.status) {
        Ok(SyncLaneRunStatus::Idle) => Ok(SyncLaneRun::Idle),
        Ok(SyncLaneRunStatus::Running) => Ok(SyncLaneRun::Running {
            token: proto.token_id,
        }),
        Ok(SyncLaneRunStatus::Abandoned) => Ok(SyncLaneRun::Abandoned {
            token: proto.token_id,
        }),
        Ok(SyncLaneRunStatus::BackingOff) => Ok(SyncLaneRun::BackingOff {
            token: proto.token_id,
        }),
        Ok(SyncLaneRunStatus::Unspecified) | Err(_) => Err(invalid("invalid sync lane run status")),
    }
}

pub(super) const fn encode_lane_run(run: SyncLaneRun) -> SyncLaneRunState {
    match run {
        SyncLaneRun::Idle => SyncLaneRunState {
            status: SyncLaneRunStatus::Idle as i32,
            token_id: 0,
        },
        SyncLaneRun::Running { token } => SyncLaneRunState {
            status: SyncLaneRunStatus::Running as i32,
            token_id: token,
        },
        SyncLaneRun::Abandoned { token } => SyncLaneRunState {
            status: SyncLaneRunStatus::Abandoned as i32,
            token_id: token,
        },
        SyncLaneRun::BackingOff { token } => SyncLaneRunState {
            status: SyncLaneRunStatus::BackingOff as i32,
            token_id: token,
        },
    }
}

pub(super) fn decode_lane_request(
    state: Option<SyncLaneRequestState>,
) -> Result<SyncLaneRequest, ClientError> {
    let proto = state.ok_or_else(|| invalid("sync lane request state is required"))?;
    match SyncLaneRequestStatus::try_from(proto.status) {
        Ok(SyncLaneRequestStatus::None) => Ok(SyncLaneRequest::None),
        Ok(SyncLaneRequestStatus::Queued) => Ok(SyncLaneRequest::Queued),
        Ok(SyncLaneRequestStatus::Delayed) => Ok(SyncLaneRequest::Delayed {
            not_before_at_ms: proto.not_before_at_ms,
        }),
        Ok(SyncLaneRequestStatus::Unspecified) | Err(_) => {
            Err(invalid("invalid sync lane request status"))
        }
    }
}

pub(super) const fn encode_lane_request(req: SyncLaneRequest) -> SyncLaneRequestState {
    match req {
        SyncLaneRequest::None => SyncLaneRequestState {
            status: SyncLaneRequestStatus::None as i32,
            not_before_at_ms: 0.0,
        },
        SyncLaneRequest::Queued => SyncLaneRequestState {
            status: SyncLaneRequestStatus::Queued as i32,
            not_before_at_ms: 0.0,
        },
        SyncLaneRequest::Delayed { not_before_at_ms } => SyncLaneRequestState {
            status: SyncLaneRequestStatus::Delayed as i32,
            not_before_at_ms,
        },
    }
}

pub(super) fn decode_lane_candidate(
    candidate: CoordinatorLaneCandidate,
) -> Result<CoordinatorLaneInput, ClientError> {
    let phase = match ProtoSyncLanePhase::try_from(candidate.phase) {
        Ok(ProtoSyncLanePhase::Structural) => SyncLanePhase::Structural,
        Ok(ProtoSyncLanePhase::Document | ProtoSyncLanePhase::Unspecified) => {
            SyncLanePhase::Document
        }
        Ok(ProtoSyncLanePhase::Blob) => SyncLanePhase::Blob,
        Err(_) => return Err(invalid("invalid sync lane phase")),
    };
    Ok(CoordinatorLaneInput {
        key: candidate.key,
        phase,
        pump_driven: candidate.pump_driven,
        run: decode_lane_run(candidate.run)?,
        request: decode_lane_request(candidate.request)?,
        priority: candidate.priority,
        last_run_order: candidate.last_run_order,
        registration_index: candidate.registration_index,
        is_active_worker: candidate.is_active_worker,
    })
}

pub(super) fn decode_purge_domain(raw: i32) -> Result<PurgeReplacementDomain, ClientError> {
    match ProtoPurgeDomain::try_from(raw) {
        Ok(ProtoPurgeDomain::Container) => Ok(PurgeReplacementDomain::Container),
        Ok(ProtoPurgeDomain::Document) => Ok(PurgeReplacementDomain::Document),
        Ok(ProtoPurgeDomain::Unspecified) | Err(_) => {
            Err(invalid("purge replacement domain must be specified"))
        }
    }
}

fn decode_catch_up_state(proto: Option<CatchUpStateProto>) -> Result<CatchUpState, ClientError> {
    let raw = proto.ok_or_else(|| invalid("catch-up state is required"))?;
    let status =
        CatchUpStatus::try_from(raw.status).map_err(|_| invalid("invalid catch-up status"))?;
    let listings = CatchUpListings {
        wait_id: raw.wait_id,
        acknowledgements: raw.acknowledgements,
        listed_since_container_ids: tearleads_core::canonical::StringSet::from_iter(
            raw.listed_since_container_ids,
        ),
        pending_generations: tearleads_core::canonical::StringMap::from_pairs(
            raw.pending_generations
                .into_iter()
                .map(|entry| (entry.container_id, entry.generation)),
        ),
    };
    match status {
        CatchUpStatus::Idle => Ok(CatchUpState::Idle),
        CatchUpStatus::AwaitingCrawl => Ok(CatchUpState::AwaitingCrawl(CatchUpPending {
            listings,
            listed_now_container_ids: tearleads_core::canonical::StringSet::from_iter(
                raw.listed_now_container_ids,
            ),
        })),
        CatchUpStatus::AwaitingTurn => Ok(CatchUpState::AwaitingTurn(CatchUpPending {
            listings,
            listed_now_container_ids: tearleads_core::canonical::StringSet::from_iter(
                raw.listed_now_container_ids,
            ),
        })),
        CatchUpStatus::Overdue => Ok(CatchUpState::Overdue(listings)),
        CatchUpStatus::Unspecified => Err(invalid("catch-up status must be specified")),
    }
}

fn encode_pending(status: CatchUpStatus, pending: CatchUpPending) -> CatchUpStateProto {
    CatchUpStateProto {
        status: status as i32,
        wait_id: pending.listings.wait_id,
        acknowledgements: pending.listings.acknowledgements,
        listed_now_container_ids: pending.listed_now_container_ids.into_iter().collect(),
        listed_since_container_ids: pending
            .listings
            .listed_since_container_ids
            .into_iter()
            .collect(),
        pending_generations: pending
            .listings
            .pending_generations
            .into_sorted_vec()
            .into_iter()
            .map(|(container_id, generation)| ContainerPendingGeneration {
                container_id,
                generation,
            })
            .collect(),
    }
}

fn encode_catch_up_state(state: CatchUpState) -> CatchUpStateProto {
    match state {
        CatchUpState::Idle => CatchUpStateProto {
            status: CatchUpStatus::Idle as i32,
            ..CatchUpStateProto::default()
        },
        CatchUpState::AwaitingCrawl(pending) => {
            encode_pending(CatchUpStatus::AwaitingCrawl, pending)
        }
        CatchUpState::AwaitingTurn(pending) => encode_pending(CatchUpStatus::AwaitingTurn, pending),
        CatchUpState::Overdue(listings) => CatchUpStateProto {
            status: CatchUpStatus::Overdue as i32,
            wait_id: listings.wait_id,
            acknowledgements: listings.acknowledgements,
            listed_now_container_ids: Vec::new(),
            listed_since_container_ids: listings.listed_since_container_ids.into_iter().collect(),
            pending_generations: listings
                .pending_generations
                .into_sorted_vec()
                .into_iter()
                .map(|(container_id, generation)| ContainerPendingGeneration {
                    container_id,
                    generation,
                })
                .collect(),
        },
    }
}

pub(super) fn handle_transition_catch_up(
    request: TransitionCatchUpRequest,
) -> Result<TransitionCatchUpResponse, ClientError> {
    let current = decode_catch_up_state(request.state)?;
    let event = match CatchUpEventKind::try_from(request.event_kind) {
        Ok(CatchUpEventKind::Acknowledged) => CatchUpEvent::Acknowledged {
            wait_id: request.event_wait_id,
        },
        Ok(CatchUpEventKind::CrawlSettled) => CatchUpEvent::CrawlSettled {
            wait_id: request.event_wait_id,
        },
        Ok(CatchUpEventKind::TurnOverdue) => CatchUpEvent::TurnOverdue {
            wait_id: request.event_wait_id,
        },
        Ok(CatchUpEventKind::Opened) => CatchUpEvent::Opened {
            container_id: request.event_container_id,
        },
        Ok(CatchUpEventKind::AlreadyOwed) => CatchUpEvent::AlreadyOwed {
            wait_id: request.event_wait_id,
            container_ids: request.event_container_ids,
        },
        Ok(CatchUpEventKind::Listed) => CatchUpEvent::Listed {
            wait_id: request.event_wait_id,
            acknowledgements: request.event_acknowledgements,
            container_ids: request.event_container_ids,
            pending_generations: tearleads_core::canonical::StringMap::from_pairs(
                request
                    .event_pending_generations
                    .into_iter()
                    .map(|entry| (entry.container_id, entry.generation)),
            ),
        },
        Ok(CatchUpEventKind::PendingDiscovery) => CatchUpEvent::PendingDiscovery {
            container_id: request.event_container_id,
        },
        Ok(CatchUpEventKind::TurnTaken) => CatchUpEvent::TurnTaken {
            wait_id: request.event_wait_id,
        },
        Ok(CatchUpEventKind::Stopped) => CatchUpEvent::Stopped,
        Ok(CatchUpEventKind::Unspecified) | Err(_) => {
            return Err(invalid("invalid catch-up event kind"));
        }
    };
    let (next, changed) = transition_catch_up(&current, &event);
    Ok(TransitionCatchUpResponse {
        state: Some(encode_catch_up_state(next)),
        changed,
    })
}

pub(super) fn handle_transition_org_sync_pause_map(
    request: TransitionOrgSyncPauseMapRequest,
) -> Result<TransitionOrgSyncPauseMapResponse, ClientError> {
    let mut current = OrganizationSyncPauseMap::new();
    for entry in request.entries {
        let value = match OrgSyncPauseEntryStatus::try_from(entry.status) {
            Ok(OrgSyncPauseEntryStatus::Paused) => OrganizationSyncPauseEntry::Paused,
            Ok(OrgSyncPauseEntryStatus::ResumeOwed) => {
                OrganizationSyncPauseEntry::ResumeOwed { nonce: entry.nonce }
            }
            Ok(OrgSyncPauseEntryStatus::Unspecified) | Err(_) => {
                return Err(invalid("invalid org sync pause entry status"));
            }
        };
        current.insert(entry.organization_id, value);
    }
    let event = match OrgSyncPauseMapEventKind::try_from(request.event_kind) {
        Ok(OrgSyncPauseMapEventKind::Loaded) => OrganizationSyncPauseEvent::Loaded {
            paused: tearleads_core::canonical::StringSet::from_iter(
                request.paused_organization_ids,
            ),
            resume_resets: tearleads_core::canonical::StringMap::from_pairs(
                request
                    .resume_nonces
                    .into_iter()
                    .map(|item| (item.organization_id, item.nonce)),
            ),
        },
        Ok(OrgSyncPauseMapEventKind::Replaced) => OrganizationSyncPauseEvent::Replaced {
            paused: request.paused_organization_ids,
            resumed: request
                .resume_nonces
                .into_iter()
                .map(|item| (item.organization_id, item.nonce))
                .collect(),
        },
        Ok(OrgSyncPauseMapEventKind::Cleared) => OrganizationSyncPauseEvent::Cleared {
            expected_resets: tearleads_core::canonical::StringMap::from_pairs(
                request
                    .resume_nonces
                    .into_iter()
                    .map(|item| (item.organization_id, item.nonce)),
            ),
        },
        Ok(OrgSyncPauseMapEventKind::Unspecified) | Err(_) => {
            return Err(invalid("invalid org sync pause map event kind"));
        }
    };
    let next = transition_org_sync_pause_map(&current, &event);
    let entries = next
        .into_sorted_vec()
        .into_iter()
        .map(|(organization_id, entry)| match entry {
            OrganizationSyncPauseEntry::Paused => OrgSyncPauseEntry {
                organization_id,
                status: OrgSyncPauseEntryStatus::Paused as i32,
                nonce: String::new(),
            },
            OrganizationSyncPauseEntry::ResumeOwed { nonce } => OrgSyncPauseEntry {
                organization_id,
                status: OrgSyncPauseEntryStatus::ResumeOwed as i32,
                nonce,
            },
        })
        .collect();
    Ok(TransitionOrgSyncPauseMapResponse { entries })
}

pub(super) fn handle_transition_unacknowledged_catch_up(
    request: TransitionUnacknowledgedCatchUpRequest,
) -> Result<TransitionUnacknowledgedCatchUpResponse, ClientError> {
    let current = match UnacknowledgedCatchUpStatus::try_from(request.status) {
        Ok(UnacknowledgedCatchUpStatus::Stopped) => UnacknowledgedCatchUpState::Stopped,
        Ok(UnacknowledgedCatchUpStatus::Idle) => UnacknowledgedCatchUpState::Idle,
        Ok(UnacknowledgedCatchUpStatus::Scheduled) => UnacknowledgedCatchUpState::Scheduled,
        Ok(UnacknowledgedCatchUpStatus::Running) => UnacknowledgedCatchUpState::Running {
            run_id: request.run_id,
        },
        Ok(UnacknowledgedCatchUpStatus::Unspecified) | Err(_) => {
            return Err(invalid("invalid unacknowledged catch-up status"));
        }
    };
    let event = match UnacknowledgedCatchUpEventKind::try_from(request.event_kind) {
        Ok(UnacknowledgedCatchUpEventKind::Start) => UnacknowledgedCatchUpEvent::Start {
            eligible: request.eligible,
        },
        Ok(UnacknowledgedCatchUpEventKind::Evaluate) => UnacknowledgedCatchUpEvent::Evaluate {
            eligible: request.eligible,
        },
        Ok(UnacknowledgedCatchUpEventKind::SweepStarted) => {
            UnacknowledgedCatchUpEvent::SweepStarted {
                run_id: request.event_run_id,
            }
        }
        Ok(UnacknowledgedCatchUpEventKind::TimerFired) => UnacknowledgedCatchUpEvent::TimerFired {
            eligible: request.eligible,
            run_id: request.event_run_id,
        },
        Ok(UnacknowledgedCatchUpEventKind::SweepSettled) => {
            UnacknowledgedCatchUpEvent::SweepSettled {
                eligible: request.eligible,
                run_id: request.event_run_id,
            }
        }
        Ok(UnacknowledgedCatchUpEventKind::Stop) => UnacknowledgedCatchUpEvent::Stop,
        Ok(UnacknowledgedCatchUpEventKind::Unspecified) | Err(_) => {
            return Err(invalid("invalid unacknowledged catch-up event kind"));
        }
    };
    let (next, effect) = transition_unacknowledged_catch_up(current, event);
    let (status, run_id) = match next {
        UnacknowledgedCatchUpState::Stopped => (UnacknowledgedCatchUpStatus::Stopped, 0),
        UnacknowledgedCatchUpState::Idle => (UnacknowledgedCatchUpStatus::Idle, 0),
        UnacknowledgedCatchUpState::Scheduled => (UnacknowledgedCatchUpStatus::Scheduled, 0),
        UnacknowledgedCatchUpState::Running { run_id } => {
            (UnacknowledgedCatchUpStatus::Running, run_id)
        }
    };
    let proto_effect = match effect {
        UnacknowledgedCatchUpEffect::None => ProtoUnackEffect::None,
        UnacknowledgedCatchUpEffect::Schedule => ProtoUnackEffect::Schedule,
        UnacknowledgedCatchUpEffect::Cancel => ProtoUnackEffect::Cancel,
        UnacknowledgedCatchUpEffect::Run => ProtoUnackEffect::Run,
    };
    Ok(TransitionUnacknowledgedCatchUpResponse {
        status: status.into(),
        run_id,
        effect: proto_effect.into(),
    })
}
