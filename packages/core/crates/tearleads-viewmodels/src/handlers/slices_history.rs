//! `SliceId::DocumentHistory` RPC handlers for
//! `tearleads.viewmodels.v1.SliceViewModelService`.

use tearleads_proto::viewmodels::v1 as proto;
use tearleads_proto::{WireEnum, read_variant, wire_enums, write_variant};

use super::invalid;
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
    DocHistorySource = proto::DocHistorySource { Local, Signed };
    DocHistoryVerificationEffect = proto::DocHistoryVerificationEffectKind {
        AbortStateRun, CloseStateSigned, CloseEventSigned,
    };
}

fn decode_hist_request(
    req: proto::TransitionDocumentHistoryRequest,
) -> Result<(DocHistoryState, DocHistoryEvent), ViewModelError> {
    let current = read_variant!(req.status, proto::DocHistoryStatus => DocHistoryState {
        Loading { run: req.current_run },
        Unavailable { run: req.current_run },
        Failed { run: req.current_run, message: req.current_message },
        Ready {
            run: req.current_run,
            source: DocHistorySource::from_wire(req.current_source)?,
            newer_available: req.current_newer_available,
            playing: req.current_playing,
            selected_index: req.current_selected_index,
            shown_index: req.current_shown_index,
            stops_len: req.current_stops_len,
            local_stops_len: req.current_local_stops_len,
        },
    });
    let event = read_variant!(req.event_kind, proto::DocHistoryEventKind => DocHistoryEvent {
        OpenStarted { run: req.event_run },
        Opened {
            run: req.event_run,
            has_history: req.event_has_history,
            stops_len: req.event_stops_len,
        },
        OpenFailed { run: req.event_run, message: req.event_message },
        Seeked { index: req.event_index },
        Stepped { delta: req.event_delta },
        PlayToggled, Tick,
        Shown { same_history: req.event_same_history, shown_index: req.event_shown_index },
        ReplayFailed { same_history: req.event_same_history, message: req.event_message },
        NewerFound { run: req.event_run },
        SignedShown { stops_len: req.event_stops_len },
        LocalShown,
    });
    Ok((current, event))
}

pub(crate) fn handle_document_history(
    req: proto::TransitionDocumentHistoryRequest,
) -> Result<proto::TransitionDocumentHistoryResponse, ViewModelError> {
    let (current, event) = decode_hist_request(req)?;
    let tr = transition_document_history(current, event);
    let mut reply = proto::TransitionDocumentHistoryResponse {
        clear_shown: tr.shown_action == DocHistoryShownAction::Clear,
        use_event_shown: tr.shown_action == DocHistoryShownAction::UseEvent,
        use_event_history: matches!(
            tr.history_action,
            DocHistoryHandleAction::UseEvent | DocHistoryHandleAction::SwapToSigned
        ),
        move_history_to_local: tr.history_action == DocHistoryHandleAction::SwapToSigned,
        restore_local_to_history: tr.history_action == DocHistoryHandleAction::RestoreLocal,
        changed: tr.changed,
        ..proto::TransitionDocumentHistoryResponse::default()
    };
    write_variant!(reply, tr.state, DocHistoryState => proto::DocHistoryStatus {
        Loading { run },
        Unavailable { run },
        Failed { run, message },
        Ready { run, source: source.to_wire(), newer_available, playing, selected_index; .. },
    });
    Ok(reply)
}

pub(crate) fn handle_document_history_copy(
    req: proto::TransitionDocumentHistoryCopyRequest,
) -> Result<proto::TransitionDocumentHistoryCopyResponse, ViewModelError> {
    let current = read_variant!(req.status, proto::DocHistoryCopyStatus => DocHistoryCopyState {
        Idle,
        Confirming {
            index: req
                .current_index
                .ok_or_else(|| invalid("confirming copy requires current_index"))?,
            version_time: req.current_version_time,
        },
        Saving { index: req.current_index, run: req.current_run },
        Saved { index: req.current_index },
        Refused { index: req.current_index },
    });
    let event = read_variant!(
        req.event_kind,
        proto::DocHistoryCopyEventKind => DocHistoryCopyEvent {
            Requested {
                index: req
                    .event_index
                    .ok_or_else(|| invalid("requested copy requires event_index"))?,
                version_time: req.event_version_time,
            },
            Cancelled,
            Confirmed { run: req.event_run },
            Finished { run: req.event_run, has_copy: req.event_has_copy },
            StopShown { index: req.event_index },
            Withdrawn, ScopeChanged,
        }
    );
    let (next, use_event_copy, changed) = transition_document_history_copy(current, event);
    let mut reply = proto::TransitionDocumentHistoryCopyResponse {
        use_event_copy,
        changed,
        ..proto::TransitionDocumentHistoryCopyResponse::default()
    };
    write_variant!(reply, next, DocHistoryCopyState => proto::DocHistoryCopyStatus {
        Idle,
        Confirming { index: Some(index), version_time },
        Saving { index, run },
        Saved { index },
        Refused { index },
    });
    Ok(reply)
}

pub(crate) fn handle_document_history_restore(
    req: proto::TransitionDocumentHistoryRestoreRequest,
) -> Result<proto::TransitionDocumentHistoryRestoreResponse, ViewModelError> {
    let current = read_variant!(
        req.status,
        proto::DocHistoryRestoreStatus => DocHistoryRestoreState {
            Idle,
            Confirming { index: req.current_index, version_time: req.current_version_time },
            Restoring { index: req.current_index, run: req.current_run },
            Refused,
            AttachmentsPartial { failed_count: req.current_failed_count },
        }
    );
    let event = read_variant!(
        req.event_kind,
        proto::DocHistoryRestoreEventKind => DocHistoryRestoreEvent {
            Requested { index: req.event_index, version_time: req.event_version_time },
            Cancelled,
            Confirmed { run: req.event_run },
            Finished {
                run: req.event_run,
                restored: req.event_restored,
                failed_attachments: req.event_failed_attachments,
            },
            StopChanged,
        }
    );
    let (next, changed) = transition_document_history_restore(current, event);
    let mut reply = proto::TransitionDocumentHistoryRestoreResponse {
        changed,
        ..proto::TransitionDocumentHistoryRestoreResponse::default()
    };
    write_variant!(reply, next, DocHistoryRestoreState => proto::DocHistoryRestoreStatus {
        Idle,
        Confirming { index, version_time },
        Restoring { index, run },
        Refused,
        AttachmentsPartial { failed_count },
    });
    Ok(reply)
}

fn convert_version(entries: Vec<proto::DocHistoryVersionEntry>) -> Vec<DocHistoryVersionEntry> {
    entries
        .into_iter()
        .map(|entry| DocHistoryVersionEntry {
            peer_id: entry.peer_id,
            counter: entry.counter,
        })
        .collect()
}

fn decode_ver_request(
    req: proto::TransitionDocumentHistoryVerificationRequest,
) -> Result<(DocHistoryVerificationState, DocHistoryVerificationEvent), ViewModelError> {
    let current = read_variant!(
        req.status,
        proto::DocHistoryVerificationStatus => DocHistoryVerificationState {
            Idle,
            Checking {
                run: req.current_run,
                capture_version: convert_version(req.current_capture_version),
            },
            Verified { run: req.current_run },
            Mismatch { run: req.current_run },
            Unavailable {
                run: req.current_run,
                reason: req.current_reason,
                content_key_epoch: req.current_content_key_epoch,
            },
            Failed { run: req.current_run, message: req.current_message },
        }
    );
    let event = read_variant!(
        req.event_kind,
        proto::DocHistoryVerificationEventKind => DocHistoryVerificationEvent {
            Requested { run: req.event_run },
            Progressed { run: req.event_run },
            Settled {
                run: req.event_run,
                result: read_variant!(
                    req.event_result_kind,
                    proto::DocHistoryVerificationResultKind => DocHistoryVerificationResult {
                        Null,
                        UnavailablePlain { reason: req.event_unavailable_reason },
                        UnavailableEpochUnreachable {
                            content_key_epoch: req.event_content_key_epoch.ok_or_else(|| {
                                invalid("epoch_key_unreachable requires event_content_key_epoch")
                            })?,
                        },
                        Verified { local_version: convert_version(req.event_local_version) },
                        Mismatch { local_version: convert_version(req.event_local_version) },
                    }
                ),
            },
            Failed { run: req.event_run, message: req.event_message },
            CaptureChanged,
        }
    );
    Ok((current, event))
}

pub(crate) fn handle_document_history_verification(
    req: proto::TransitionDocumentHistoryVerificationRequest,
) -> Result<proto::TransitionDocumentHistoryVerificationResponse, ViewModelError> {
    let (current, event) = decode_ver_request(req)?;
    let step = transition_document_history_verification(current, event);
    let effects = step.effects.into_iter().map(WireEnum::to_wire).collect();
    let mut reply = proto::TransitionDocumentHistoryVerificationResponse {
        effects,
        use_event_progress: step.use_event_progress,
        use_event_result: step.use_event_result,
        changed: step.changed,
        ..proto::TransitionDocumentHistoryVerificationResponse::default()
    };
    write_variant!(
        reply,
        step.state,
        DocHistoryVerificationState => proto::DocHistoryVerificationStatus {
            Idle,
            Checking { run; .. },
            Verified { run },
            Mismatch { run },
            Unavailable { run, reason, content_key_epoch },
            Failed { run, message },
        }
    );
    Ok(reply)
}
