//! RPC handler for `tearleads.client.v1.ClientSubsystemsService` (documents,
//! Loro, attachments, and container hydration machines).

use tearleads_proto::client::v1 as proto;
use tearleads_proto::{WireEnum, forward_rpcs, read_variant, wire_enums, write_variant};

use super::{invalid, subsystems_containers, subsystems_identity};
use crate::ClientError;
use crate::subsystems::documents::{
    HeldCopyCheck, HeldCopyCheckEvent, HeldCopyUnavailableReason, OwedListingReadEvent,
    OwedListingReadStatus, RemovedSlotDetachEvent, RemovedSlotDetachState,
    RemovedSlotSightingWrite, transition_held_copy_check, transition_owed_listing_read,
    transition_removed_slot_detach,
};
use crate::subsystems::loro::{
    self, LoroIsolation, LoroRuntimeHealth, LoroRuntimeHealthEvent, LoroWindowDrain,
    LoroWindowDrainEvent, LoroWindowKind, OrphanVerdict, transition_loro_isolation,
    transition_loro_runtime_health, transition_loro_window_drain,
};

wire_enums! {
    OwedListingReadStatus = proto::OwedListingReadStatus { None, Owed, Retried, Withheld };
    RemovedSlotSightingWrite = proto::RemovedSlotSightingWrite { Keep, Record, Forget };
    LoroWindowKind = proto::LoroWindowKind { Read, History };
    HeldCopyUnavailableReason = proto::HeldCopyFinishResult { Missing, Damaged; Present };
}

pub(crate) struct ClientSubsystemsHandler;

impl proto::ClientSubsystemsServiceHandler for ClientSubsystemsHandler {
    type Error = ClientError;

    fn transition_loro_runtime_health(
        &self,
        req: proto::TransitionLoroRuntimeHealthRequest,
    ) -> Result<proto::TransitionLoroRuntimeHealthResponse, Self::Error> {
        let current = read_variant!(
            req.status,
            proto::LoroRuntimeHealthStatus => LoroRuntimeHealth {
                Healthy, RestartRequired,
                Draining { drain: req.current_drain },
                Ready,
            }
        );
        let event = read_variant!(
            req.event_kind,
            proto::LoroRuntimeHealthEventKind => LoroRuntimeHealthEvent {
                RuntimeFailed,
                RestartRequested { drain: req.event_drain },
                WindowsDrained { drain: req.event_drain },
                WindowsReopened,
            }
        );
        let (next, changed) = transition_loro_runtime_health(current, event);
        let mut reply = proto::TransitionLoroRuntimeHealthResponse {
            changed,
            ..proto::TransitionLoroRuntimeHealthResponse::default()
        };
        write_variant!(reply, next, LoroRuntimeHealth => proto::LoroRuntimeHealthStatus {
            Healthy, RestartRequired,
            Draining { drain },
            Ready,
        });
        Ok(reply)
    }

    fn transition_loro_window_drain(
        &self,
        req: proto::TransitionLoroWindowDrainRequest,
    ) -> Result<proto::TransitionLoroWindowDrainResponse, Self::Error> {
        let current = read_variant!(req.status, proto::LoroWindowDrainStatus => LoroWindowDrain {
            Open,
            Draining { drain: req.current_drain },
            Holding { drain: req.current_drain, drained: req.current_drained },
        });
        let event = read_variant!(
            req.event_kind,
            proto::LoroWindowDrainEventKind => LoroWindowDrainEvent {
                DrainRequested { drain: req.event_drain, open_windows: req.open_windows },
                WindowsClosed,
                WaitEnded { drain: req.event_drain },
                HoldEnded { drain: req.event_drain },
            }
        );
        let (next, changed) = transition_loro_window_drain(current, event);
        let mut reply = proto::TransitionLoroWindowDrainResponse {
            changed,
            ..proto::TransitionLoroWindowDrainResponse::default()
        };
        write_variant!(reply, next, LoroWindowDrain => proto::LoroWindowDrainStatus {
            Open,
            Draining { drain },
            Holding { drain, drained },
        });
        Ok(reply)
    }

    fn judge_loro_orphan_window(
        &self,
        req: proto::JudgeLoroOrphanWindowRequest,
    ) -> Result<proto::JudgeLoroOrphanWindowResponse, Self::Error> {
        let kind = LoroWindowKind::from_wire(req.window_kind)?;
        let verdict = loro::judge_orphan_window(
            &loro::OrphanWindow {
                counts: req.window_counts,
                document_id: &req.window_document_id,
                judge: &req.window_judge,
                kind,
                update_ids: &req.window_update_ids,
            },
            &loro::OrphanClaimContext {
                document_id: &req.context_document_id,
                ended_failed: req.context_ended_failed,
                ended_hidden: req.context_ended_hidden,
                judge: &req.context_judge,
            },
        );
        Ok(orphan_verdict_response(verdict))
    }

    fn transition_loro_isolation(
        &self,
        req: proto::TransitionLoroIsolationRequest,
    ) -> Result<proto::TransitionLoroIsolationResponse, Self::Error> {
        let state = read_variant!(req.status, proto::LoroIsolationStatus => LoroIsolation {
            Free,
            Isolating { document_id: req.current_document_id, suspects: req.current_suspects },
        });
        let is_orphan = read_variant!(req.event_kind, proto::LoroIsolationEventKind {
            OrphanIsolated => true,
            PageCommitted => false,
        });
        let next = transition_loro_isolation(
            state,
            is_orphan,
            &req.event_document_id,
            &req.event_update_ids,
            req.pull_completed,
        );
        let mut reply = proto::TransitionLoroIsolationResponse::default();
        write_variant!(reply, next, LoroIsolation => proto::LoroIsolationStatus {
            Free,
            Isolating { document_id, suspects },
        });
        Ok(reply)
    }

    fn transition_held_copy_check(
        &self,
        req: proto::TransitionHeldCopyCheckRequest,
    ) -> Result<proto::TransitionHeldCopyCheckResponse, Self::Error> {
        let current = read_variant!(req.status, proto::HeldCopyCheckStatus => HeldCopyCheck {
            Unchecked,
            Checking { attempt: req.current_attempt },
            Verified,
            Unavailable { reason: HeldCopyUnavailableReason::from_wire(req.current_reason)? },
        });
        let event = read_variant!(
            req.event_kind,
            proto::HeldCopyCheckEventKind => HeldCopyCheckEvent {
                CheckStarted { attempt: req.event_attempt, same_copy: req.same_copy },
                CheckFinished {
                    attempt: req.event_attempt,
                    result: read_variant!(req.finish_result, proto::HeldCopyFinishResult {
                        Present => None,
                        Missing => Some(HeldCopyUnavailableReason::Missing),
                        Damaged => Some(HeldCopyUnavailableReason::Damaged),
                    }),
                },
                CheckAbandoned { attempt: req.event_attempt },
                CopyWritten,
            }
        );
        let out = transition_held_copy_check(current, event);
        let mut reply = proto::TransitionHeldCopyCheckResponse {
            use_event_copy: out.use_event_copy,
            changed: out.changed,
            ..proto::TransitionHeldCopyCheckResponse::default()
        };
        write_variant!(reply, out.next, HeldCopyCheck => proto::HeldCopyCheckStatus {
            Unchecked,
            Checking { attempt },
            Verified,
            Unavailable { reason: reason.to_wire() },
        });
        Ok(reply)
    }

    fn transition_owed_listing_read(
        &self,
        req: proto::TransitionOwedListingReadRequest,
    ) -> Result<proto::TransitionOwedListingReadResponse, Self::Error> {
        let current = OwedListingReadStatus::from_wire(req.status)?;
        let event = read_variant!(
            req.event_kind,
            proto::OwedListingReadEventKind => OwedListingReadEvent {
                Observed { revision: req.event_revision },
                Paid {
                    revision: req
                        .event_revision
                        .ok_or_else(|| invalid("Paid requires event_revision"))?,
                },
                Unpaid {
                    revision: req
                        .event_revision
                        .ok_or_else(|| invalid("Unpaid requires event_revision"))?,
                },
                CursorRead { withheld: req.cursor_withheld },
            }
        );
        let out = transition_owed_listing_read(current, req.current_revision.as_deref(), &event);
        let status = out.next.to_wire();
        Ok(proto::TransitionOwedListingReadResponse {
            status,
            use_event_read: out.use_event_read,
            changed: out.changed,
        })
    }

    fn transition_removed_slot_detach(
        &self,
        req: proto::TransitionRemovedSlotDetachRequest,
    ) -> Result<proto::TransitionRemovedSlotDetachResponse, Self::Error> {
        let current = read_variant!(
            req.status,
            proto::RemovedSlotDetachStatus => RemovedSlotDetachState {
                None, Seen,
                Refused {
                    binding_id: req.current_binding_id,
                    version_vector: req.current_version_vector,
                },
            }
        );
        let event = read_variant!(
            req.event_kind,
            proto::RemovedSlotDetachEventKind => RemovedSlotDetachEvent {
                Recorded, Restored,
                DetachRefused {
                    binding_id: req.event_binding_id,
                    version_vector: req.event_version_vector,
                },
                Settled,
            }
        );
        let (next, write, changed) = transition_removed_slot_detach(current, event);
        let sighting_write = write.to_wire();
        let mut reply = proto::TransitionRemovedSlotDetachResponse {
            sighting_write,
            changed,
            ..proto::TransitionRemovedSlotDetachResponse::default()
        };
        write_variant!(reply, next, RemovedSlotDetachState => proto::RemovedSlotDetachStatus {
            None, Seen,
            Refused { binding_id, version_vector },
        });
        Ok(reply)
    }

    forward_rpcs! {
        proto;
        transition_connect_attempt_wait(TransitionConnectAttemptWaitRequest)
            -> TransitionConnectAttemptWaitResponse
            = subsystems_containers::handle_connect_attempt_wait;
        transition_reconnect_refresh(TransitionReconnectRefreshRequest)
            -> TransitionReconnectRefreshResponse
            = subsystems_containers::handle_reconnect_refresh;
        transition_tree_catch_up(TransitionTreeCatchUpRequest) -> TransitionTreeCatchUpResponse
            = subsystems_containers::handle_tree_catch_up;
        transition_held_head(TransitionHeldHeadRequest) -> TransitionHeldHeadResponse
            = subsystems_identity::handle_held_head;
        transition_organization_creation(TransitionOrganizationCreationRequest)
            -> TransitionOrganizationCreationResponse
            = |request| subsystems_identity::handle_organization_creation(&request);
        transition_pairing_session(TransitionPairingSessionRequest)
            -> TransitionPairingSessionResponse
            = subsystems_identity::handle_pairing_session;
        transition_user_encryption_keys(TransitionUserEncryptionKeysRequest)
            -> TransitionUserEncryptionKeysResponse
            = subsystems_identity::handle_user_encryption_keys;
    }
}

fn orphan_verdict_response(verdict: OrphanVerdict) -> proto::JudgeLoroOrphanWindowResponse {
    match verdict {
        OrphanVerdict::Count { update_id } => proto::JudgeLoroOrphanWindowResponse {
            verdict_kind: proto::LoroOrphanVerdictKind::Count.into(),
            update_id,
            suspects: Vec::new(),
        },
        OrphanVerdict::Isolate { suspects } => proto::JudgeLoroOrphanWindowResponse {
            verdict_kind: proto::LoroOrphanVerdictKind::Isolate.into(),
            update_id: String::new(),
            suspects,
        },
        OrphanVerdict::Discard => proto::JudgeLoroOrphanWindowResponse {
            verdict_kind: proto::LoroOrphanVerdictKind::Discard.into(),
            update_id: String::new(),
            suspects: Vec::new(),
        },
    }
}
