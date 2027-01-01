//! Protobuf codec helpers for `tearleads.client.v1.ClientSyncService`.

use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_proto::client::v1 as proto;
use tearleads_proto::{WireEnum, read_variant, wire_enums, write_variant};

use super::invalid;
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

wire_enums! {
    PurgeReplacementDomain = proto::PurgeReplacementDomain {
        Container, Document,
    } else "purge replacement domain must be specified";
    UnacknowledgedCatchUpEffect = proto::UnacknowledgedCatchUpEffect {
        None, Schedule, Cancel, Run,
    };
}

pub(super) fn decode_lane_run(
    state: Option<proto::SyncLaneRunState>,
) -> Result<SyncLaneRun, ClientError> {
    let raw = state.ok_or_else(|| invalid("sync lane run state is required"))?;
    let state = read_variant!(raw.status, proto::SyncLaneRunStatus => SyncLaneRun {
        Idle,
        Running { token: raw.token_id },
        Abandoned { token: raw.token_id },
        BackingOff { token: raw.token_id },
    } else "invalid sync lane run status");
    Ok(state)
}

pub(super) fn encode_lane_run(run: SyncLaneRun) -> proto::SyncLaneRunState {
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

pub(super) fn decode_lane_request(
    state: Option<proto::SyncLaneRequestState>,
) -> Result<SyncLaneRequest, ClientError> {
    let raw = state.ok_or_else(|| invalid("sync lane request state is required"))?;
    let state = read_variant!(raw.status, proto::SyncLaneRequestStatus => SyncLaneRequest {
        None, Queued,
        Delayed { not_before_at_ms: raw.not_before_at_ms },
    } else "invalid sync lane request status");
    Ok(state)
}

pub(super) fn encode_lane_request(request: SyncLaneRequest) -> proto::SyncLaneRequestState {
    let mut reply = proto::SyncLaneRequestState::default();
    write_variant!(reply, request, SyncLaneRequest => proto::SyncLaneRequestStatus {
        None, Queued,
        Delayed { not_before_at_ms },
    });
    reply
}

pub(super) fn decode_lane_candidate(
    candidate: proto::CoordinatorLaneCandidate,
) -> Result<CoordinatorLaneInput, ClientError> {
    let phase = match proto::SyncLanePhase::try_from(candidate.phase) {
        Ok(proto::SyncLanePhase::Structural) => SyncLanePhase::Structural,
        Ok(proto::SyncLanePhase::Document | proto::SyncLanePhase::Unspecified) => {
            SyncLanePhase::Document
        }
        Ok(proto::SyncLanePhase::Blob) => SyncLanePhase::Blob,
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

fn decode_catch_up_state(
    proto: Option<proto::CatchUpStateProto>,
) -> Result<CatchUpState, ClientError> {
    let raw = proto.ok_or_else(|| invalid("catch-up state is required"))?;
    let status = proto::CatchUpStatus::try_from(raw.status)
        .map_err(|_| invalid("invalid catch-up status"))?;
    let listings = CatchUpListings {
        wait_id: raw.wait_id,
        acknowledgements: raw.acknowledgements,
        listed_since_container_ids: StringSet::from_iter(raw.listed_since_container_ids),
        pending_generations: decode_generations(raw.pending_generations),
    };
    let pending = |listings| CatchUpPending {
        listings,
        listed_now_container_ids: StringSet::from_iter(raw.listed_now_container_ids),
    };
    match status {
        proto::CatchUpStatus::Idle => Ok(CatchUpState::Idle),
        proto::CatchUpStatus::AwaitingCrawl => Ok(CatchUpState::AwaitingCrawl(pending(listings))),
        proto::CatchUpStatus::AwaitingTurn => Ok(CatchUpState::AwaitingTurn(pending(listings))),
        proto::CatchUpStatus::Overdue => Ok(CatchUpState::Overdue(listings)),
        proto::CatchUpStatus::Unspecified => Err(invalid("catch-up status must be specified")),
    }
}

fn decode_generations(entries: Vec<proto::ContainerPendingGeneration>) -> StringMap<u64> {
    StringMap::from_pairs(
        entries
            .into_iter()
            .map(|entry| (entry.container_id, entry.generation)),
    )
}

fn encode_catch_up_state(state: CatchUpState) -> proto::CatchUpStateProto {
    let (status, listings, listed_now) = match state {
        CatchUpState::Idle => {
            return proto::CatchUpStateProto {
                status: proto::CatchUpStatus::Idle.into(),
                ..proto::CatchUpStateProto::default()
            };
        }
        CatchUpState::AwaitingCrawl(pending) => (
            proto::CatchUpStatus::AwaitingCrawl,
            pending.listings,
            pending.listed_now_container_ids,
        ),
        CatchUpState::AwaitingTurn(pending) => (
            proto::CatchUpStatus::AwaitingTurn,
            pending.listings,
            pending.listed_now_container_ids,
        ),
        CatchUpState::Overdue(listings) => {
            (proto::CatchUpStatus::Overdue, listings, StringSet::new())
        }
    };
    proto::CatchUpStateProto {
        status: status.into(),
        wait_id: listings.wait_id,
        acknowledgements: listings.acknowledgements,
        listed_now_container_ids: listed_now.into_iter().collect(),
        listed_since_container_ids: listings.listed_since_container_ids.into_iter().collect(),
        pending_generations: listings
            .pending_generations
            .into_sorted_vec()
            .into_iter()
            .map(
                |(container_id, generation)| proto::ContainerPendingGeneration {
                    container_id,
                    generation,
                },
            )
            .collect(),
    }
}

pub(super) fn handle_transition_catch_up(
    request: proto::TransitionCatchUpRequest,
) -> Result<proto::TransitionCatchUpResponse, ClientError> {
    let current = decode_catch_up_state(request.state)?;
    let event = read_variant!(request.event_kind, proto::CatchUpEventKind => CatchUpEvent {
        Acknowledged { wait_id: request.event_wait_id },
        CrawlSettled { wait_id: request.event_wait_id },
        TurnOverdue { wait_id: request.event_wait_id },
        Opened { container_id: request.event_container_id },
        AlreadyOwed { wait_id: request.event_wait_id, container_ids: request.event_container_ids },
        Listed {
            wait_id: request.event_wait_id,
            acknowledgements: request.event_acknowledgements,
            container_ids: request.event_container_ids,
            pending_generations: decode_generations(request.event_pending_generations),
        },
        PendingDiscovery { container_id: request.event_container_id },
        TurnTaken { wait_id: request.event_wait_id },
        Stopped,
    } else "invalid catch-up event kind");
    let (next, changed) = transition_catch_up(&current, &event);
    Ok(proto::TransitionCatchUpResponse {
        state: Some(encode_catch_up_state(next)),
        changed,
    })
}

pub(super) fn handle_transition_org_sync_pause_map(
    request: proto::TransitionOrgSyncPauseMapRequest,
) -> Result<proto::TransitionOrgSyncPauseMapResponse, ClientError> {
    let mut current = OrganizationSyncPauseMap::new();
    for entry in request.entries {
        let value = read_variant!(
            entry.status,
            proto::OrgSyncPauseEntryStatus => OrganizationSyncPauseEntry {
                Paused,
                ResumeOwed { nonce: entry.nonce },
            } else "invalid org sync pause entry status"
        );
        current.insert(entry.organization_id, value);
    }
    let resets = request
        .resume_nonces
        .into_iter()
        .map(|item| (item.organization_id, item.nonce));
    let event = read_variant!(
        request.event_kind,
        proto::OrgSyncPauseMapEventKind => OrganizationSyncPauseEvent {
            Loaded {
                paused: StringSet::from_iter(request.paused_organization_ids),
                resume_resets: StringMap::from_pairs(resets),
            },
            Replaced { paused: request.paused_organization_ids, resumed: resets.collect() },
            Cleared { expected_resets: StringMap::from_pairs(resets) },
        } else "invalid org sync pause map event kind"
    );
    let next = transition_org_sync_pause_map(&current, &event);
    let entries = next
        .into_sorted_vec()
        .into_iter()
        .map(|(organization_id, entry)| {
            let mut reply = proto::OrgSyncPauseEntry {
                organization_id,
                ..proto::OrgSyncPauseEntry::default()
            };
            write_variant!(
                reply,
                entry,
                OrganizationSyncPauseEntry => proto::OrgSyncPauseEntryStatus {
                    Paused,
                    ResumeOwed { nonce },
                }
            );
            reply
        })
        .collect();
    Ok(proto::TransitionOrgSyncPauseMapResponse { entries })
}

pub(super) fn handle_transition_unacknowledged_catch_up(
    request: proto::TransitionUnacknowledgedCatchUpRequest,
) -> Result<proto::TransitionUnacknowledgedCatchUpResponse, ClientError> {
    let current = read_variant!(
        request.status,
        proto::UnacknowledgedCatchUpStatus => UnacknowledgedCatchUpState {
            Stopped, Idle, Scheduled,
            Running { run_id: request.run_id },
        } else "invalid unacknowledged catch-up status"
    );
    let event = read_variant!(
        request.event_kind,
        proto::UnacknowledgedCatchUpEventKind => UnacknowledgedCatchUpEvent {
            Start { eligible: request.eligible },
            Evaluate { eligible: request.eligible },
            SweepStarted { run_id: request.event_run_id },
            TimerFired { eligible: request.eligible, run_id: request.event_run_id },
            SweepSettled { eligible: request.eligible, run_id: request.event_run_id },
            Stop,
        } else "invalid unacknowledged catch-up event kind"
    );
    let (next, effect) = transition_unacknowledged_catch_up(current, event);
    let effect = effect.to_wire();
    let mut reply = proto::TransitionUnacknowledgedCatchUpResponse {
        effect,
        ..proto::TransitionUnacknowledgedCatchUpResponse::default()
    };
    write_variant!(reply, next, UnacknowledgedCatchUpState => proto::UnacknowledgedCatchUpStatus {
        Stopped, Idle, Scheduled,
        Running { run_id },
    });
    Ok(reply)
}
