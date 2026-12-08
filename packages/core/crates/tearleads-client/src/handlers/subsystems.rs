//! RPC handler for `tearleads.client.v1.ClientSubsystemsService` (documents,
//! Loro, attachments, and container hydration machines).

use tearleads_proto::client::v1::{
    self as proto, HeldCopyCheckEventKind as ProtoHeldCopyEvent,
    HeldCopyCheckStatus as ProtoHeldCopyStatus, HeldCopyFinishResult as ProtoHeldCopyResult,
    JudgeLoroOrphanWindowRequest, JudgeLoroOrphanWindowResponse,
    LoroIsolationEventKind as ProtoIsoEvent, LoroIsolationStatus as ProtoIsoStatus,
    LoroOrphanVerdictKind as ProtoVerdictKind, LoroRuntimeHealthEventKind as ProtoHealthEvent,
    LoroRuntimeHealthStatus as ProtoHealthStatus, LoroWindowDrainEventKind as ProtoDrainEvent,
    LoroWindowDrainStatus as ProtoDrainStatus, LoroWindowKind as ProtoWindowKind,
    OwedListingReadEventKind as ProtoOwedEvent, OwedListingReadStatus as ProtoOwedStatus,
    RemovedSlotDetachEventKind as ProtoDetachEvent, RemovedSlotDetachStatus as ProtoDetachStatus,
    RemovedSlotSightingWrite as ProtoSightingWrite, TransitionConnectAttemptWaitRequest,
    TransitionConnectAttemptWaitResponse, TransitionDeferredEnrollmentRetryRequest,
    TransitionDeferredEnrollmentRetryResponse, TransitionHeldCopyCheckRequest,
    TransitionHeldCopyCheckResponse, TransitionHeldHeadRequest, TransitionHeldHeadResponse,
    TransitionLoroIsolationRequest, TransitionLoroIsolationResponse,
    TransitionLoroRuntimeHealthRequest, TransitionLoroRuntimeHealthResponse,
    TransitionLoroWindowDrainRequest, TransitionLoroWindowDrainResponse,
    TransitionOrganizationCreationRequest, TransitionOrganizationCreationResponse,
    TransitionOwedListingReadRequest, TransitionOwedListingReadResponse,
    TransitionPairingSessionRequest, TransitionPairingSessionResponse,
    TransitionReconnectRefreshRequest, TransitionReconnectRefreshResponse,
    TransitionRemovedSlotDetachRequest, TransitionRemovedSlotDetachResponse,
    TransitionTreeCatchUpRequest, TransitionTreeCatchUpResponse,
    TransitionUserEncryptionKeysRequest, TransitionUserEncryptionKeysResponse,
};

use super::{subsystems_containers, subsystems_identity};
use crate::ClientError;
use crate::subsystems::documents::{
    HeldCopyCheck, HeldCopyCheckEvent, HeldCopyUnavailableReason, OwedListingReadEvent,
    OwedListingReadStatus, RemovedSlotDetachEvent, RemovedSlotDetachState,
    RemovedSlotSightingWrite, transition_held_copy_check, transition_owed_listing_read,
    transition_removed_slot_detach,
};
use crate::subsystems::loro::{
    LoroIsolation, LoroRuntimeHealth, LoroRuntimeHealthEvent, LoroWindowDrain,
    LoroWindowDrainEvent, LoroWindowKind, OrphanVerdict, judge_orphan_window,
    transition_loro_isolation, transition_loro_runtime_health, transition_loro_window_drain,
};

pub(crate) struct ClientSubsystemsHandler;

fn invalid(msg: &str) -> ClientError {
    ClientError::InvalidArgument(msg.to_owned())
}

impl proto::ClientSubsystemsServiceHandler for ClientSubsystemsHandler {
    type Error = ClientError;

    fn transition_loro_runtime_health(
        &self,
        req: TransitionLoroRuntimeHealthRequest,
    ) -> Result<TransitionLoroRuntimeHealthResponse, Self::Error> {
        let current = match ProtoHealthStatus::try_from(req.status) {
            Ok(ProtoHealthStatus::Healthy) => LoroRuntimeHealth::Healthy,
            Ok(ProtoHealthStatus::RestartRequired) => LoroRuntimeHealth::RestartRequired,
            Ok(ProtoHealthStatus::Draining) => LoroRuntimeHealth::Draining {
                drain: req.current_drain,
            },
            Ok(ProtoHealthStatus::Ready) => LoroRuntimeHealth::Ready,
            _ => return Err(invalid("invalid LoroRuntimeHealthStatus")),
        };
        let event = match ProtoHealthEvent::try_from(req.event_kind) {
            Ok(ProtoHealthEvent::RuntimeFailed) => LoroRuntimeHealthEvent::RuntimeFailed,
            Ok(ProtoHealthEvent::RestartRequested) => LoroRuntimeHealthEvent::RestartRequested {
                drain: req.event_drain,
            },
            Ok(ProtoHealthEvent::WindowsDrained) => LoroRuntimeHealthEvent::WindowsDrained {
                drain: req.event_drain,
            },
            Ok(ProtoHealthEvent::WindowsReopened) => LoroRuntimeHealthEvent::WindowsReopened,
            _ => return Err(invalid("invalid LoroRuntimeHealthEventKind")),
        };
        let (next, changed) = transition_loro_runtime_health(current, event);
        let (status, drain) = match next {
            LoroRuntimeHealth::Healthy => (ProtoHealthStatus::Healthy, 0.0),
            LoroRuntimeHealth::RestartRequired => (ProtoHealthStatus::RestartRequired, 0.0),
            LoroRuntimeHealth::Draining { drain } => (ProtoHealthStatus::Draining, drain),
            LoroRuntimeHealth::Ready => (ProtoHealthStatus::Ready, 0.0),
        };
        Ok(TransitionLoroRuntimeHealthResponse {
            status: status.into(),
            drain,
            changed,
        })
    }

    fn transition_loro_window_drain(
        &self,
        req: TransitionLoroWindowDrainRequest,
    ) -> Result<TransitionLoroWindowDrainResponse, Self::Error> {
        let current = match ProtoDrainStatus::try_from(req.status) {
            Ok(ProtoDrainStatus::Open) => LoroWindowDrain::Open,
            Ok(ProtoDrainStatus::Draining) => LoroWindowDrain::Draining {
                drain: req.current_drain,
            },
            Ok(ProtoDrainStatus::Holding) => LoroWindowDrain::Holding {
                drain: req.current_drain,
                drained: req.current_drained,
            },
            _ => return Err(invalid("invalid LoroWindowDrainStatus")),
        };
        let event = match ProtoDrainEvent::try_from(req.event_kind) {
            Ok(ProtoDrainEvent::DrainRequested) => LoroWindowDrainEvent::DrainRequested {
                drain: req.event_drain,
                open_windows: req.open_windows,
            },
            Ok(ProtoDrainEvent::WindowsClosed) => LoroWindowDrainEvent::WindowsClosed,
            Ok(ProtoDrainEvent::WaitEnded) => LoroWindowDrainEvent::WaitEnded {
                drain: req.event_drain,
            },
            Ok(ProtoDrainEvent::HoldEnded) => LoroWindowDrainEvent::HoldEnded {
                drain: req.event_drain,
            },
            _ => return Err(invalid("invalid LoroWindowDrainEventKind")),
        };
        let (next, changed) = transition_loro_window_drain(current, event);
        let (status, drain, drained) = match next {
            LoroWindowDrain::Open => (ProtoDrainStatus::Open, 0.0, false),
            LoroWindowDrain::Draining { drain } => (ProtoDrainStatus::Draining, drain, false),
            LoroWindowDrain::Holding { drain, drained } => {
                (ProtoDrainStatus::Holding, drain, drained)
            }
        };
        Ok(TransitionLoroWindowDrainResponse {
            status: status.into(),
            drain,
            drained,
            changed,
        })
    }

    fn judge_loro_orphan_window(
        &self,
        req: JudgeLoroOrphanWindowRequest,
    ) -> Result<JudgeLoroOrphanWindowResponse, Self::Error> {
        let kind = match ProtoWindowKind::try_from(req.window_kind) {
            Ok(ProtoWindowKind::Read) => LoroWindowKind::Read,
            Ok(ProtoWindowKind::History) => LoroWindowKind::History,
            _ => return Err(invalid("invalid LoroWindowKind")),
        };
        match judge_orphan_window(
            req.window_counts,
            &req.window_document_id,
            &req.window_judge,
            kind,
            &req.window_update_ids,
            &req.context_document_id,
            req.context_ended_failed,
            req.context_ended_hidden,
            &req.context_judge,
        ) {
            OrphanVerdict::Count { update_id } => Ok(JudgeLoroOrphanWindowResponse {
                verdict_kind: ProtoVerdictKind::Count.into(),
                update_id,
                suspects: Vec::new(),
            }),
            OrphanVerdict::Isolate { suspects } => Ok(JudgeLoroOrphanWindowResponse {
                verdict_kind: ProtoVerdictKind::Isolate.into(),
                update_id: String::new(),
                suspects,
            }),
            OrphanVerdict::Discard => Ok(JudgeLoroOrphanWindowResponse {
                verdict_kind: ProtoVerdictKind::Discard.into(),
                update_id: String::new(),
                suspects: Vec::new(),
            }),
        }
    }

    fn transition_loro_isolation(
        &self,
        req: TransitionLoroIsolationRequest,
    ) -> Result<TransitionLoroIsolationResponse, Self::Error> {
        let state = match ProtoIsoStatus::try_from(req.status) {
            Ok(ProtoIsoStatus::Free) => LoroIsolation::Free,
            Ok(ProtoIsoStatus::Isolating) => LoroIsolation::Isolating {
                document_id: req.current_document_id,
                suspects: req.current_suspects,
            },
            _ => return Err(invalid("invalid LoroIsolationStatus")),
        };
        let is_orphan = match ProtoIsoEvent::try_from(req.event_kind) {
            Ok(ProtoIsoEvent::OrphanIsolated) => true,
            Ok(ProtoIsoEvent::PageCommitted) => false,
            _ => return Err(invalid("invalid LoroIsolationEventKind")),
        };
        let next = transition_loro_isolation(
            state,
            is_orphan,
            &req.event_document_id,
            &req.event_update_ids,
            req.pull_completed,
        );
        match next {
            LoroIsolation::Free => Ok(TransitionLoroIsolationResponse {
                status: ProtoIsoStatus::Free.into(),
                document_id: String::new(),
                suspects: Vec::new(),
            }),
            LoroIsolation::Isolating {
                document_id,
                suspects,
            } => Ok(TransitionLoroIsolationResponse {
                status: ProtoIsoStatus::Isolating.into(),
                document_id,
                suspects,
            }),
        }
    }

    fn transition_held_copy_check(
        &self,
        req: TransitionHeldCopyCheckRequest,
    ) -> Result<TransitionHeldCopyCheckResponse, Self::Error> {
        let current = match ProtoHeldCopyStatus::try_from(req.status) {
            Ok(ProtoHeldCopyStatus::Unchecked) => HeldCopyCheck::Unchecked,
            Ok(ProtoHeldCopyStatus::Checking) => HeldCopyCheck::Checking {
                attempt: req.current_attempt,
            },
            Ok(ProtoHeldCopyStatus::Verified) => HeldCopyCheck::Verified,
            Ok(ProtoHeldCopyStatus::Unavailable) => {
                let reason = match ProtoHeldCopyResult::try_from(req.current_reason) {
                    Ok(ProtoHeldCopyResult::Missing) => HeldCopyUnavailableReason::Missing,
                    Ok(ProtoHeldCopyResult::Damaged) => HeldCopyUnavailableReason::Damaged,
                    _ => return Err(invalid("invalid HeldCopyUnavailableReason")),
                };
                HeldCopyCheck::Unavailable { reason }
            }
            _ => return Err(invalid("invalid HeldCopyCheckStatus")),
        };
        let event = match ProtoHeldCopyEvent::try_from(req.event_kind) {
            Ok(ProtoHeldCopyEvent::CheckStarted) => HeldCopyCheckEvent::CheckStarted {
                attempt: req.event_attempt,
                same_copy: req.same_copy,
            },
            Ok(ProtoHeldCopyEvent::CheckFinished) => {
                let result = match ProtoHeldCopyResult::try_from(req.finish_result) {
                    Ok(ProtoHeldCopyResult::Present) => None,
                    Ok(ProtoHeldCopyResult::Missing) => Some(HeldCopyUnavailableReason::Missing),
                    Ok(ProtoHeldCopyResult::Damaged) => Some(HeldCopyUnavailableReason::Damaged),
                    _ => return Err(invalid("invalid HeldCopyFinishResult")),
                };
                HeldCopyCheckEvent::CheckFinished {
                    attempt: req.event_attempt,
                    result,
                }
            }
            Ok(ProtoHeldCopyEvent::CheckAbandoned) => HeldCopyCheckEvent::CheckAbandoned {
                attempt: req.event_attempt,
            },
            Ok(ProtoHeldCopyEvent::CopyWritten) => HeldCopyCheckEvent::CopyWritten,
            _ => return Err(invalid("invalid HeldCopyCheckEventKind")),
        };
        let out = transition_held_copy_check(current, event);
        let (status, attempt, reason) = match out.next {
            HeldCopyCheck::Unchecked => (
                ProtoHeldCopyStatus::Unchecked,
                0.0,
                ProtoHeldCopyResult::Unspecified,
            ),
            HeldCopyCheck::Checking { attempt } => (
                ProtoHeldCopyStatus::Checking,
                attempt,
                ProtoHeldCopyResult::Unspecified,
            ),
            HeldCopyCheck::Verified => (
                ProtoHeldCopyStatus::Verified,
                0.0,
                ProtoHeldCopyResult::Unspecified,
            ),
            HeldCopyCheck::Unavailable { reason } => (
                ProtoHeldCopyStatus::Unavailable,
                0.0,
                match reason {
                    HeldCopyUnavailableReason::Missing => ProtoHeldCopyResult::Missing,
                    HeldCopyUnavailableReason::Damaged => ProtoHeldCopyResult::Damaged,
                },
            ),
        };
        Ok(TransitionHeldCopyCheckResponse {
            status: status.into(),
            attempt,
            reason: reason.into(),
            use_event_copy: out.use_event_copy,
            changed: out.changed,
        })
    }

    fn transition_owed_listing_read(
        &self,
        req: TransitionOwedListingReadRequest,
    ) -> Result<TransitionOwedListingReadResponse, Self::Error> {
        let current = match ProtoOwedStatus::try_from(req.status) {
            Ok(ProtoOwedStatus::None) => OwedListingReadStatus::None,
            Ok(ProtoOwedStatus::Owed) => OwedListingReadStatus::Owed,
            Ok(ProtoOwedStatus::Retried) => OwedListingReadStatus::Retried,
            Ok(ProtoOwedStatus::Withheld) => OwedListingReadStatus::Withheld,
            _ => return Err(invalid("invalid OwedListingReadStatus")),
        };
        let event = match ProtoOwedEvent::try_from(req.event_kind) {
            Ok(ProtoOwedEvent::Observed) => OwedListingReadEvent::Observed {
                revision: req.event_revision,
            },
            Ok(ProtoOwedEvent::Paid) => OwedListingReadEvent::Paid {
                revision: req
                    .event_revision
                    .ok_or_else(|| invalid("Paid requires event_revision"))?,
            },
            Ok(ProtoOwedEvent::Unpaid) => OwedListingReadEvent::Unpaid {
                revision: req
                    .event_revision
                    .ok_or_else(|| invalid("Unpaid requires event_revision"))?,
            },
            Ok(ProtoOwedEvent::CursorRead) => OwedListingReadEvent::CursorRead {
                withheld: req.cursor_withheld,
            },
            _ => return Err(invalid("invalid OwedListingReadEventKind")),
        };
        let out = transition_owed_listing_read(current, req.current_revision.as_deref(), &event);
        let status = match out.next {
            OwedListingReadStatus::None => ProtoOwedStatus::None,
            OwedListingReadStatus::Owed => ProtoOwedStatus::Owed,
            OwedListingReadStatus::Retried => ProtoOwedStatus::Retried,
            OwedListingReadStatus::Withheld => ProtoOwedStatus::Withheld,
        };
        Ok(TransitionOwedListingReadResponse {
            status: status.into(),
            use_event_read: out.use_event_read,
            changed: out.changed,
        })
    }

    fn transition_removed_slot_detach(
        &self,
        req: TransitionRemovedSlotDetachRequest,
    ) -> Result<TransitionRemovedSlotDetachResponse, Self::Error> {
        let current = match ProtoDetachStatus::try_from(req.status) {
            Ok(ProtoDetachStatus::None) => RemovedSlotDetachState::None,
            Ok(ProtoDetachStatus::Seen) => RemovedSlotDetachState::Seen,
            Ok(ProtoDetachStatus::Refused) => RemovedSlotDetachState::Refused {
                binding_id: req.current_binding_id,
                version_vector: req.current_version_vector,
            },
            _ => return Err(invalid("invalid RemovedSlotDetachStatus")),
        };
        let event = match ProtoDetachEvent::try_from(req.event_kind) {
            Ok(ProtoDetachEvent::Recorded) => RemovedSlotDetachEvent::Recorded,
            Ok(ProtoDetachEvent::Restored) => RemovedSlotDetachEvent::Restored,
            Ok(ProtoDetachEvent::DetachRefused) => RemovedSlotDetachEvent::DetachRefused {
                binding_id: req.event_binding_id,
                version_vector: req.event_version_vector,
            },
            Ok(ProtoDetachEvent::Settled) => RemovedSlotDetachEvent::Settled,
            _ => return Err(invalid("invalid RemovedSlotDetachEventKind")),
        };
        let (next, write, changed) = transition_removed_slot_detach(current, event);
        let (status, binding_id, version_vector) = match next {
            RemovedSlotDetachState::None => (ProtoDetachStatus::None, String::new(), String::new()),
            RemovedSlotDetachState::Seen => (ProtoDetachStatus::Seen, String::new(), String::new()),
            RemovedSlotDetachState::Refused {
                binding_id,
                version_vector,
            } => (ProtoDetachStatus::Refused, binding_id, version_vector),
        };
        let sighting_write = match write {
            RemovedSlotSightingWrite::Keep => ProtoSightingWrite::Keep,
            RemovedSlotSightingWrite::Record => ProtoSightingWrite::Record,
            RemovedSlotSightingWrite::Forget => ProtoSightingWrite::Forget,
        };
        Ok(TransitionRemovedSlotDetachResponse {
            status: status.into(),
            binding_id,
            version_vector,
            sighting_write: sighting_write.into(),
            changed,
        })
    }

    fn transition_connect_attempt_wait(
        &self,
        req: TransitionConnectAttemptWaitRequest,
    ) -> Result<TransitionConnectAttemptWaitResponse, Self::Error> {
        subsystems_containers::handle_connect_attempt_wait(req)
    }

    fn transition_reconnect_refresh(
        &self,
        req: TransitionReconnectRefreshRequest,
    ) -> Result<TransitionReconnectRefreshResponse, Self::Error> {
        subsystems_containers::handle_reconnect_refresh(req)
    }

    fn transition_tree_catch_up(
        &self,
        req: TransitionTreeCatchUpRequest,
    ) -> Result<TransitionTreeCatchUpResponse, Self::Error> {
        subsystems_containers::handle_tree_catch_up(req)
    }

    fn transition_held_head(
        &self,
        req: TransitionHeldHeadRequest,
    ) -> Result<TransitionHeldHeadResponse, Self::Error> {
        subsystems_identity::handle_held_head(req)
    }

    fn transition_organization_creation(
        &self,
        req: TransitionOrganizationCreationRequest,
    ) -> Result<TransitionOrganizationCreationResponse, Self::Error> {
        subsystems_identity::handle_organization_creation(&req)
    }

    fn transition_deferred_enrollment_retry(
        &self,
        req: TransitionDeferredEnrollmentRetryRequest,
    ) -> Result<TransitionDeferredEnrollmentRetryResponse, Self::Error> {
        subsystems_identity::handle_deferred_enrollment_retry(req)
    }

    fn transition_pairing_session(
        &self,
        req: TransitionPairingSessionRequest,
    ) -> Result<TransitionPairingSessionResponse, Self::Error> {
        subsystems_identity::handle_pairing_session(req)
    }

    fn transition_user_encryption_keys(
        &self,
        req: TransitionUserEncryptionKeysRequest,
    ) -> Result<TransitionUserEncryptionKeysResponse, Self::Error> {
        subsystems_identity::handle_user_encryption_keys(req)
    }
}
