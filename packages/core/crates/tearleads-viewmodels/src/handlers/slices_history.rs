//! `SliceId::DocumentHistory` RPC handlers for
//! `tearleads.viewmodels.v1.SliceViewModelService`.

use tearleads_proto::viewmodels::v1::{
    DocHistoryCopyEventKind as ProtoCopyEvent, DocHistoryCopyStatus as ProtoCopyStatus,
    DocHistoryEventKind as ProtoHistEvent, DocHistoryRestoreEventKind as ProtoRestoreEvent,
    DocHistoryRestoreStatus as ProtoRestoreStatus, DocHistorySource as ProtoHistSource,
    DocHistoryStatus as ProtoHistStatus, DocHistoryVerificationEffectKind as ProtoVerEffect,
    DocHistoryVerificationEventKind as ProtoVerEvent,
    DocHistoryVerificationResultKind as ProtoVerResult,
    DocHistoryVerificationStatus as ProtoVerStatus, DocHistoryVersionEntry as ProtoVerEntry,
    TransitionDocumentHistoryCopyRequest, TransitionDocumentHistoryCopyResponse,
    TransitionDocumentHistoryRequest, TransitionDocumentHistoryResponse,
    TransitionDocumentHistoryRestoreRequest, TransitionDocumentHistoryRestoreResponse,
    TransitionDocumentHistoryVerificationRequest, TransitionDocumentHistoryVerificationResponse,
};

use super::wire::{WireEnum, invalid, wire_enums};
use crate::ViewModelError;
use crate::slices::history::{
    DocHistoryEvent, DocHistoryHandleAction, DocHistoryShownAction, DocHistorySource,
    DocHistoryState, transition_document_history,
};
use crate::slices::history_actions::{
    DocHistoryCopyEvent, DocHistoryCopyState, DocHistoryRestoreEvent, DocHistoryRestoreState,
    transition_document_history_copy, transition_document_history_restore,
};
use crate::slices::history_verification::{
    DocHistoryVerificationEffect, DocHistoryVerificationEvent, DocHistoryVerificationResult,
    DocHistoryVerificationState, DocHistoryVersionEntry, transition_document_history_verification,
};

wire_enums! {
    DocHistorySource = ProtoHistSource { Local, Signed }
    DocHistoryVerificationEffect = ProtoVerEffect { AbortStateRun, CloseStateSigned, CloseEventSigned }
}

fn decode_hist_request(
    req: TransitionDocumentHistoryRequest,
) -> Result<(DocHistoryState, DocHistoryEvent), ViewModelError> {
    let current = match ProtoHistStatus::try_from(req.status) {
        Ok(ProtoHistStatus::Loading) => DocHistoryState::Loading {
            run: req.current_run,
        },
        Ok(ProtoHistStatus::Unavailable) => DocHistoryState::Unavailable {
            run: req.current_run,
        },
        Ok(ProtoHistStatus::Failed) => DocHistoryState::Failed {
            run: req.current_run,
            message: req.current_message,
        },
        Ok(ProtoHistStatus::Ready) => DocHistoryState::Ready {
            run: req.current_run,
            source: DocHistorySource::from_wire(req.current_source)?,
            newer_available: req.current_newer_available,
            playing: req.current_playing,
            selected_index: req.current_selected_index,
            shown_index: req.current_shown_index,
            stops_len: req.current_stops_len,
            local_stops_len: req.current_local_stops_len,
        },
        _ => return Err(invalid("invalid DocHistoryStatus")),
    };
    let event = match ProtoHistEvent::try_from(req.event_kind) {
        Ok(ProtoHistEvent::OpenStarted) => DocHistoryEvent::OpenStarted { run: req.event_run },
        Ok(ProtoHistEvent::Opened) => DocHistoryEvent::Opened {
            run: req.event_run,
            has_history: req.event_has_history,
            stops_len: req.event_stops_len,
        },
        Ok(ProtoHistEvent::OpenFailed) => DocHistoryEvent::OpenFailed {
            run: req.event_run,
            message: req.event_message,
        },
        Ok(ProtoHistEvent::Seeked) => DocHistoryEvent::Seeked {
            index: req.event_index,
        },
        Ok(ProtoHistEvent::Stepped) => DocHistoryEvent::Stepped {
            delta: req.event_delta,
        },
        Ok(ProtoHistEvent::PlayToggled) => DocHistoryEvent::PlayToggled,
        Ok(ProtoHistEvent::Tick) => DocHistoryEvent::Tick,
        Ok(ProtoHistEvent::Shown) => DocHistoryEvent::Shown {
            same_history: req.event_same_history,
            shown_index: req.event_shown_index,
        },
        Ok(ProtoHistEvent::ReplayFailed) => DocHistoryEvent::ReplayFailed {
            same_history: req.event_same_history,
            message: req.event_message,
        },
        Ok(ProtoHistEvent::NewerFound) => DocHistoryEvent::NewerFound { run: req.event_run },
        Ok(ProtoHistEvent::SignedShown) => DocHistoryEvent::SignedShown {
            stops_len: req.event_stops_len,
        },
        Ok(ProtoHistEvent::LocalShown) => DocHistoryEvent::LocalShown,
        _ => return Err(invalid("invalid DocHistoryEventKind")),
    };
    Ok((current, event))
}

pub(crate) fn handle_document_history(
    req: TransitionDocumentHistoryRequest,
) -> Result<TransitionDocumentHistoryResponse, ViewModelError> {
    let (current, event) = decode_hist_request(req)?;
    let tr = transition_document_history(current, event);
    let reply = |status: ProtoHistStatus| TransitionDocumentHistoryResponse {
        status: status.into(),
        clear_shown: tr.shown_action == DocHistoryShownAction::Clear,
        use_event_shown: tr.shown_action == DocHistoryShownAction::UseEvent,
        use_event_history: matches!(
            tr.history_action,
            DocHistoryHandleAction::UseEvent | DocHistoryHandleAction::SwapToSigned
        ),
        move_history_to_local: tr.history_action == DocHistoryHandleAction::SwapToSigned,
        restore_local_to_history: tr.history_action == DocHistoryHandleAction::RestoreLocal,
        changed: tr.changed,
        ..TransitionDocumentHistoryResponse::default()
    };
    Ok(match tr.state {
        DocHistoryState::Loading { run } => TransitionDocumentHistoryResponse {
            run,
            ..reply(ProtoHistStatus::Loading)
        },
        DocHistoryState::Unavailable { run } => TransitionDocumentHistoryResponse {
            run,
            ..reply(ProtoHistStatus::Unavailable)
        },
        DocHistoryState::Failed { run, message } => TransitionDocumentHistoryResponse {
            run,
            message,
            ..reply(ProtoHistStatus::Failed)
        },
        DocHistoryState::Ready {
            run,
            source,
            newer_available,
            playing,
            selected_index,
            ..
        } => TransitionDocumentHistoryResponse {
            run,
            source: source.to_wire(),
            newer_available,
            playing,
            selected_index,
            ..reply(ProtoHistStatus::Ready)
        },
    })
}

pub(crate) fn handle_document_history_copy(
    req: TransitionDocumentHistoryCopyRequest,
) -> Result<TransitionDocumentHistoryCopyResponse, ViewModelError> {
    let current = match ProtoCopyStatus::try_from(req.status) {
        Ok(ProtoCopyStatus::Idle) => DocHistoryCopyState::Idle,
        Ok(ProtoCopyStatus::Confirming) => DocHistoryCopyState::Confirming {
            index: req
                .current_index
                .ok_or_else(|| invalid("confirming copy requires current_index"))?,
            version_time: req.current_version_time,
        },
        Ok(ProtoCopyStatus::Saving) => DocHistoryCopyState::Saving {
            index: req.current_index,
            run: req.current_run,
        },
        Ok(ProtoCopyStatus::Saved) => DocHistoryCopyState::Saved {
            index: req.current_index,
        },
        Ok(ProtoCopyStatus::Refused) => DocHistoryCopyState::Refused {
            index: req.current_index,
        },
        _ => return Err(invalid("invalid DocHistoryCopyStatus")),
    };
    let event = match ProtoCopyEvent::try_from(req.event_kind) {
        Ok(ProtoCopyEvent::Requested) => DocHistoryCopyEvent::Requested {
            index: req
                .event_index
                .ok_or_else(|| invalid("requested copy requires event_index"))?,
            version_time: req.event_version_time,
        },
        Ok(ProtoCopyEvent::Cancelled) => DocHistoryCopyEvent::Cancelled,
        Ok(ProtoCopyEvent::Confirmed) => DocHistoryCopyEvent::Confirmed { run: req.event_run },
        Ok(ProtoCopyEvent::Finished) => DocHistoryCopyEvent::Finished {
            run: req.event_run,
            has_copy: req.event_has_copy,
        },
        Ok(ProtoCopyEvent::StopShown) => DocHistoryCopyEvent::StopShown {
            index: req.event_index,
        },
        Ok(ProtoCopyEvent::Withdrawn) => DocHistoryCopyEvent::Withdrawn,
        Ok(ProtoCopyEvent::ScopeChanged) => DocHistoryCopyEvent::ScopeChanged,
        _ => return Err(invalid("invalid DocHistoryCopyEventKind")),
    };
    let (next, use_event_copy, changed) = transition_document_history_copy(current, event);
    let reply = |status: ProtoCopyStatus| TransitionDocumentHistoryCopyResponse {
        status: status.into(),
        use_event_copy,
        changed,
        ..TransitionDocumentHistoryCopyResponse::default()
    };
    Ok(match next {
        DocHistoryCopyState::Idle => reply(ProtoCopyStatus::Idle),
        DocHistoryCopyState::Confirming {
            index,
            version_time,
        } => TransitionDocumentHistoryCopyResponse {
            index: Some(index),
            version_time,
            ..reply(ProtoCopyStatus::Confirming)
        },
        DocHistoryCopyState::Saving { index, run } => TransitionDocumentHistoryCopyResponse {
            index,
            run,
            ..reply(ProtoCopyStatus::Saving)
        },
        DocHistoryCopyState::Saved { index } => TransitionDocumentHistoryCopyResponse {
            index,
            ..reply(ProtoCopyStatus::Saved)
        },
        DocHistoryCopyState::Refused { index } => TransitionDocumentHistoryCopyResponse {
            index,
            ..reply(ProtoCopyStatus::Refused)
        },
    })
}

pub(crate) fn handle_document_history_restore(
    req: TransitionDocumentHistoryRestoreRequest,
) -> Result<TransitionDocumentHistoryRestoreResponse, ViewModelError> {
    let current = match ProtoRestoreStatus::try_from(req.status) {
        Ok(ProtoRestoreStatus::Idle) => DocHistoryRestoreState::Idle,
        Ok(ProtoRestoreStatus::Confirming) => DocHistoryRestoreState::Confirming {
            index: req.current_index,
            version_time: req.current_version_time,
        },
        Ok(ProtoRestoreStatus::Restoring) => DocHistoryRestoreState::Restoring {
            index: req.current_index,
            run: req.current_run,
        },
        Ok(ProtoRestoreStatus::Refused) => DocHistoryRestoreState::Refused,
        Ok(ProtoRestoreStatus::AttachmentsPartial) => DocHistoryRestoreState::AttachmentsPartial {
            failed_count: req.current_failed_count,
        },
        _ => return Err(invalid("invalid DocHistoryRestoreStatus")),
    };
    let event = match ProtoRestoreEvent::try_from(req.event_kind) {
        Ok(ProtoRestoreEvent::Requested) => DocHistoryRestoreEvent::Requested {
            index: req.event_index,
            version_time: req.event_version_time,
        },
        Ok(ProtoRestoreEvent::Cancelled) => DocHistoryRestoreEvent::Cancelled,
        Ok(ProtoRestoreEvent::Confirmed) => {
            DocHistoryRestoreEvent::Confirmed { run: req.event_run }
        }
        Ok(ProtoRestoreEvent::Finished) => DocHistoryRestoreEvent::Finished {
            run: req.event_run,
            restored: req.event_restored,
            failed_attachments: req.event_failed_attachments,
        },
        Ok(ProtoRestoreEvent::StopChanged) => DocHistoryRestoreEvent::StopChanged,
        _ => return Err(invalid("invalid DocHistoryRestoreEventKind")),
    };
    let (next, changed) = transition_document_history_restore(current, event);
    let reply = |status: ProtoRestoreStatus| TransitionDocumentHistoryRestoreResponse {
        status: status.into(),
        changed,
        ..TransitionDocumentHistoryRestoreResponse::default()
    };
    Ok(match next {
        DocHistoryRestoreState::Idle => reply(ProtoRestoreStatus::Idle),
        DocHistoryRestoreState::Confirming {
            index,
            version_time,
        } => TransitionDocumentHistoryRestoreResponse {
            index,
            version_time,
            ..reply(ProtoRestoreStatus::Confirming)
        },
        DocHistoryRestoreState::Restoring { index, run } => {
            TransitionDocumentHistoryRestoreResponse {
                index,
                run,
                ..reply(ProtoRestoreStatus::Restoring)
            }
        }
        DocHistoryRestoreState::Refused => reply(ProtoRestoreStatus::Refused),
        DocHistoryRestoreState::AttachmentsPartial { failed_count } => {
            TransitionDocumentHistoryRestoreResponse {
                failed_count,
                ..reply(ProtoRestoreStatus::AttachmentsPartial)
            }
        }
    })
}

fn convert_version(entries: Vec<ProtoVerEntry>) -> Vec<DocHistoryVersionEntry> {
    entries
        .into_iter()
        .map(|entry| DocHistoryVersionEntry {
            peer_id: entry.peer_id,
            counter: entry.counter,
        })
        .collect()
}

fn decode_ver_request(
    req: TransitionDocumentHistoryVerificationRequest,
) -> Result<(DocHistoryVerificationState, DocHistoryVerificationEvent), ViewModelError> {
    let current = match ProtoVerStatus::try_from(req.status) {
        Ok(ProtoVerStatus::Idle) => DocHistoryVerificationState::Idle,
        Ok(ProtoVerStatus::Checking) => DocHistoryVerificationState::Checking {
            run: req.current_run,
            capture_version: convert_version(req.current_capture_version),
        },
        Ok(ProtoVerStatus::Verified) => DocHistoryVerificationState::Verified {
            run: req.current_run,
        },
        Ok(ProtoVerStatus::Mismatch) => DocHistoryVerificationState::Mismatch {
            run: req.current_run,
        },
        Ok(ProtoVerStatus::Unavailable) => DocHistoryVerificationState::Unavailable {
            run: req.current_run,
            reason: req.current_reason,
            content_key_epoch: req.current_content_key_epoch,
        },
        Ok(ProtoVerStatus::Failed) => DocHistoryVerificationState::Failed {
            run: req.current_run,
            message: req.current_message,
        },
        _ => return Err(invalid("invalid DocHistoryVerificationStatus")),
    };
    let event = match ProtoVerEvent::try_from(req.event_kind) {
        Ok(ProtoVerEvent::Requested) => {
            DocHistoryVerificationEvent::Requested { run: req.event_run }
        }
        Ok(ProtoVerEvent::Progressed) => {
            DocHistoryVerificationEvent::Progressed { run: req.event_run }
        }
        Ok(ProtoVerEvent::Settled) => {
            let result = match ProtoVerResult::try_from(req.event_result_kind) {
                Ok(ProtoVerResult::Null) => DocHistoryVerificationResult::Null,
                Ok(ProtoVerResult::UnavailablePlain) => {
                    DocHistoryVerificationResult::UnavailablePlain {
                        reason: req.event_unavailable_reason,
                    }
                }
                Ok(ProtoVerResult::UnavailableEpochUnreachable) => {
                    DocHistoryVerificationResult::UnavailableEpochUnreachable {
                        content_key_epoch: req.event_content_key_epoch.ok_or_else(|| {
                            invalid("epoch_key_unreachable requires event_content_key_epoch")
                        })?,
                    }
                }
                Ok(ProtoVerResult::Verified) => DocHistoryVerificationResult::Verified {
                    local_version: convert_version(req.event_local_version),
                },
                Ok(ProtoVerResult::Mismatch) => DocHistoryVerificationResult::Mismatch {
                    local_version: convert_version(req.event_local_version),
                },
                _ => return Err(invalid("invalid DocHistoryVerificationResultKind")),
            };
            DocHistoryVerificationEvent::Settled {
                run: req.event_run,
                result,
            }
        }
        Ok(ProtoVerEvent::Failed) => DocHistoryVerificationEvent::Failed {
            run: req.event_run,
            message: req.event_message,
        },
        Ok(ProtoVerEvent::CaptureChanged) => DocHistoryVerificationEvent::CaptureChanged,
        _ => return Err(invalid("invalid DocHistoryVerificationEventKind")),
    };
    Ok((current, event))
}

pub(crate) fn handle_document_history_verification(
    req: TransitionDocumentHistoryVerificationRequest,
) -> Result<TransitionDocumentHistoryVerificationResponse, ViewModelError> {
    let (current, event) = decode_ver_request(req)?;
    let step = transition_document_history_verification(current, event);
    let effects = step.effects.into_iter().map(WireEnum::to_wire).collect();
    let reply = |status: ProtoVerStatus| TransitionDocumentHistoryVerificationResponse {
        status: status.into(),
        effects,
        use_event_progress: step.use_event_progress,
        use_event_result: step.use_event_result,
        changed: step.changed,
        ..TransitionDocumentHistoryVerificationResponse::default()
    };
    Ok(match step.state {
        DocHistoryVerificationState::Idle => reply(ProtoVerStatus::Idle),
        DocHistoryVerificationState::Checking { run, .. } => {
            TransitionDocumentHistoryVerificationResponse {
                run,
                ..reply(ProtoVerStatus::Checking)
            }
        }
        DocHistoryVerificationState::Verified { run } => {
            TransitionDocumentHistoryVerificationResponse {
                run,
                ..reply(ProtoVerStatus::Verified)
            }
        }
        DocHistoryVerificationState::Mismatch { run } => {
            TransitionDocumentHistoryVerificationResponse {
                run,
                ..reply(ProtoVerStatus::Mismatch)
            }
        }
        DocHistoryVerificationState::Unavailable {
            run,
            reason,
            content_key_epoch,
        } => TransitionDocumentHistoryVerificationResponse {
            run,
            reason,
            content_key_epoch,
            ..reply(ProtoVerStatus::Unavailable)
        },
        DocHistoryVerificationState::Failed { run, message } => {
            TransitionDocumentHistoryVerificationResponse {
                run,
                message,
                ..reply(ProtoVerStatus::Failed)
            }
        }
    })
}
