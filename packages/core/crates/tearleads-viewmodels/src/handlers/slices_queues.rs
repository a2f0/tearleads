//! `SliceId::SyncQueues` and `SliceId::Explorer` RPC handlers for
//! `tearleads.viewmodels.v1.SliceViewModelService`.

use tearleads_proto::viewmodels::v1::{
    DocSummaryDirEventKind as ProtoDirEvent, DocSummaryDirStatus as ProtoDirStatus,
    DocSummaryLoadEventKind as ProtoLoadEvent, DocSummaryLoadStatus as ProtoLoadStatus,
    ExplorerUploadEventKind as ProtoUploadEvent, ExplorerUploadStatus as ProtoUploadStatus,
    QueueItemsSource as ProtoQueueItemsSource, QueueReadEventKind as ProtoQueueEvent,
    QueueReadLoopEventKind as ProtoLoopEvent, QueueReadLoopRerun as ProtoLoopRerun,
    QueueReadLoopStatus as ProtoLoopStatus, QueueReadStatus as ProtoQueueStatus,
    TransitionDocumentSummaryDirectoryRequest, TransitionDocumentSummaryDirectoryResponse,
    TransitionDocumentSummaryLoadRequest, TransitionDocumentSummaryLoadResponse,
    TransitionExplorerUploadItemRequest, TransitionExplorerUploadItemResponse,
    TransitionQueueReadLoopRequest, TransitionQueueReadLoopResponse, TransitionQueueReadRequest,
    TransitionQueueReadResponse,
};

use crate::ViewModelError;
use crate::slices::explorer::{
    DocSummaryDirEvent, DocSummaryDirStatus, DocSummaryLoadEvent, DocSummaryLoadState,
    ExplorerUploadItemEvent, ExplorerUploadItemState, ExplorerUploadStatus,
    transition_document_summary_directory, transition_document_summary_load,
    transition_explorer_upload_item,
};
use crate::slices::queues::{
    QueueItemsSource, QueueReadEvent, QueueReadLoopEvent, QueueReadLoopRerun, QueueReadLoopState,
    QueueReadState, transition_queue_read, transition_queue_read_loop,
};

fn invalid(msg: &str) -> ViewModelError {
    ViewModelError::InvalidArgument(msg.to_owned())
}

pub(crate) fn handle_queue_read(
    req: TransitionQueueReadRequest,
) -> Result<TransitionQueueReadResponse, ViewModelError> {
    let current = match ProtoQueueStatus::try_from(req.status) {
        Ok(ProtoQueueStatus::Loading) => QueueReadState::Loading {
            read: req.current_read,
        },
        Ok(ProtoQueueStatus::Ready) => QueueReadState::Ready {
            read: req.current_read,
        },
        Ok(ProtoQueueStatus::Failed) => QueueReadState::Failed {
            read: req.current_read,
            message: req.current_message,
        },
        _ => return Err(invalid("invalid QueueReadStatus")),
    };
    let event = match ProtoQueueEvent::try_from(req.event_kind) {
        Ok(ProtoQueueEvent::ReadStarted) => QueueReadEvent::ReadStarted {
            read: req.event_read,
        },
        Ok(ProtoQueueEvent::ReadFinished) => QueueReadEvent::ReadFinished {
            read: req.event_read,
        },
        Ok(ProtoQueueEvent::ReadFailed) => QueueReadEvent::ReadFailed {
            read: req.event_read,
            message: req.event_message,
        },
        _ => return Err(invalid("invalid QueueReadEventKind")),
    };
    let (next, src, changed) = transition_queue_read(current, event);
    let (status, read, message) = match next {
        QueueReadState::Loading { read } => (ProtoQueueStatus::Loading, read, String::new()),
        QueueReadState::Ready { read } => (ProtoQueueStatus::Ready, read, String::new()),
        QueueReadState::Failed { read, message } => (ProtoQueueStatus::Failed, read, message),
    };
    let items_source = match src {
        QueueItemsSource::None => ProtoQueueItemsSource::None,
        QueueItemsSource::KeepState => ProtoQueueItemsSource::KeepState,
        QueueItemsSource::UseEvent => ProtoQueueItemsSource::UseEvent,
    };
    Ok(TransitionQueueReadResponse {
        status: status.into(),
        read,
        message,
        items_source: items_source.into(),
        changed,
    })
}

pub(crate) fn handle_queue_read_loop(
    req: &TransitionQueueReadLoopRequest,
) -> Result<TransitionQueueReadLoopResponse, ViewModelError> {
    let current = match ProtoLoopStatus::try_from(req.status) {
        Ok(ProtoLoopStatus::Idle) => QueueReadLoopState::Idle {
            reads: req.current_reads,
        },
        Ok(ProtoLoopStatus::Waiting) => QueueReadLoopState::Waiting {
            reads: req.current_reads,
        },
        Ok(ProtoLoopStatus::Reading) => {
            let rerun = match ProtoLoopRerun::try_from(req.current_rerun) {
                Ok(ProtoLoopRerun::None) => QueueReadLoopRerun::None,
                Ok(ProtoLoopRerun::Soon) => QueueReadLoopRerun::Soon,
                Ok(ProtoLoopRerun::Now) => QueueReadLoopRerun::Now,
                _ => return Err(invalid("invalid QueueReadLoopRerun")),
            };
            QueueReadLoopState::Reading {
                reads: req.current_reads,
                rerun,
            }
        }
        _ => return Err(invalid("invalid QueueReadLoopStatus")),
    };
    let event = match ProtoLoopEvent::try_from(req.event_kind) {
        Ok(ProtoLoopEvent::Requested) => QueueReadLoopEvent::Requested {
            immediate: req.event_immediate,
        },
        Ok(ProtoLoopEvent::DelayElapsed) => QueueReadLoopEvent::DelayElapsed,
        Ok(ProtoLoopEvent::ReadSettled) => QueueReadLoopEvent::ReadSettled {
            watched: req.event_watched,
        },
        Ok(ProtoLoopEvent::Unwatched) => QueueReadLoopEvent::Unwatched,
        _ => return Err(invalid("invalid QueueReadLoopEventKind")),
    };
    let (next, changed) = transition_queue_read_loop(current, event);
    let (status, reads, rerun) = match next {
        QueueReadLoopState::Idle { reads } => (ProtoLoopStatus::Idle, reads, ProtoLoopRerun::None),
        QueueReadLoopState::Waiting { reads } => {
            (ProtoLoopStatus::Waiting, reads, ProtoLoopRerun::None)
        }
        QueueReadLoopState::Reading { reads, rerun } => (
            ProtoLoopStatus::Reading,
            reads,
            match rerun {
                QueueReadLoopRerun::None => ProtoLoopRerun::None,
                QueueReadLoopRerun::Soon => ProtoLoopRerun::Soon,
                QueueReadLoopRerun::Now => ProtoLoopRerun::Now,
            },
        ),
    };
    Ok(TransitionQueueReadLoopResponse {
        status: status.into(),
        reads,
        rerun: rerun.into(),
        changed,
    })
}

pub(crate) fn handle_explorer_upload_item(
    req: TransitionExplorerUploadItemRequest,
) -> Result<TransitionExplorerUploadItemResponse, ViewModelError> {
    let status = match ProtoUploadStatus::try_from(req.status) {
        Ok(ProtoUploadStatus::Queued) => ExplorerUploadStatus::Queued,
        Ok(ProtoUploadStatus::Importing) => ExplorerUploadStatus::Importing,
        Ok(ProtoUploadStatus::Imported) => ExplorerUploadStatus::Imported,
        Ok(ProtoUploadStatus::Uploaded) => ExplorerUploadStatus::Uploaded,
        Ok(ProtoUploadStatus::Removed) => ExplorerUploadStatus::Removed,
        Ok(ProtoUploadStatus::Failed) => ExplorerUploadStatus::Failed,
        Ok(ProtoUploadStatus::Cancelled) => ExplorerUploadStatus::Cancelled,
        _ => return Err(invalid("invalid ExplorerUploadStatus")),
    };
    let current = ExplorerUploadItemState {
        status,
        error: req.current_error,
        local_id: req.current_local_id,
        storage_keys: req.current_storage_keys,
    };
    let event = match ProtoUploadEvent::try_from(req.event_kind) {
        Ok(ProtoUploadEvent::ImportStarted) => ExplorerUploadItemEvent::ImportStarted,
        Ok(ProtoUploadEvent::Imported) => ExplorerUploadItemEvent::Imported {
            local_id: req.event_local_id,
            storage_keys: req.event_storage_keys,
        },
        Ok(ProtoUploadEvent::FileFailed) => ExplorerUploadItemEvent::FileFailed {
            error: req.event_error,
        },
        Ok(ProtoUploadEvent::SelectionFailed) => ExplorerUploadItemEvent::SelectionFailed {
            error: req.event_error,
        },
        Ok(ProtoUploadEvent::Cancelled) => ExplorerUploadItemEvent::Cancelled,
        Ok(ProtoUploadEvent::UploadConfirmed) => ExplorerUploadItemEvent::UploadConfirmed,
        Ok(ProtoUploadEvent::DocumentMissing) => ExplorerUploadItemEvent::DocumentMissing,
        _ => return Err(invalid("invalid ExplorerUploadEventKind")),
    };
    let (next, changed) = transition_explorer_upload_item(current, event);
    let out_status = match next.status {
        ExplorerUploadStatus::Queued => ProtoUploadStatus::Queued,
        ExplorerUploadStatus::Importing => ProtoUploadStatus::Importing,
        ExplorerUploadStatus::Imported => ProtoUploadStatus::Imported,
        ExplorerUploadStatus::Uploaded => ProtoUploadStatus::Uploaded,
        ExplorerUploadStatus::Removed => ProtoUploadStatus::Removed,
        ExplorerUploadStatus::Failed => ProtoUploadStatus::Failed,
        ExplorerUploadStatus::Cancelled => ProtoUploadStatus::Cancelled,
    };
    Ok(TransitionExplorerUploadItemResponse {
        status: out_status.into(),
        error: next.error,
        local_id: next.local_id,
        storage_keys: next.storage_keys,
        changed,
    })
}

pub(crate) fn handle_document_summary_load(
    req: TransitionDocumentSummaryLoadRequest,
) -> Result<TransitionDocumentSummaryLoadResponse, ViewModelError> {
    let current = match ProtoLoadStatus::try_from(req.status) {
        Ok(ProtoLoadStatus::Loading) => DocSummaryLoadState::Loading {
            request: req.current_request,
        },
        Ok(ProtoLoadStatus::Loaded) => DocSummaryLoadState::Loaded,
        Ok(ProtoLoadStatus::Missing) => DocSummaryLoadState::Missing {
            request: req.current_request,
        },
        Ok(ProtoLoadStatus::Failed) => DocSummaryLoadState::Failed {
            request: req.current_request,
            message: req.current_message,
        },
        _ => return Err(invalid("invalid DocSummaryLoadStatus")),
    };
    let event = match ProtoLoadEvent::try_from(req.event_kind) {
        Ok(ProtoLoadEvent::Known) => DocSummaryLoadEvent::Known {
            same_summary: req.event_same_summary,
        },
        Ok(ProtoLoadEvent::LoadStarted) => DocSummaryLoadEvent::LoadStarted {
            request: req.event_request,
        },
        Ok(ProtoLoadEvent::LoadFinished) => DocSummaryLoadEvent::LoadFinished {
            request: req.event_request,
            has_summary: req.event_has_summary,
        },
        Ok(ProtoLoadEvent::LoadFailed) => DocSummaryLoadEvent::LoadFailed {
            request: req.event_request,
            message: req.event_message,
        },
        _ => return Err(invalid("invalid DocSummaryLoadEventKind")),
    };
    let (next, use_event_summary, changed) = transition_document_summary_load(current, event);
    let (status, request, message) = match next {
        DocSummaryLoadState::Loading { request } => {
            (ProtoLoadStatus::Loading, request, String::new())
        }
        DocSummaryLoadState::Loaded => (ProtoLoadStatus::Loaded, 0.0, String::new()),
        DocSummaryLoadState::Missing { request } => {
            (ProtoLoadStatus::Missing, request, String::new())
        }
        DocSummaryLoadState::Failed { request, message } => {
            (ProtoLoadStatus::Failed, request, message)
        }
    };
    Ok(TransitionDocumentSummaryLoadResponse {
        status: status.into(),
        request,
        message,
        use_event_summary,
        changed,
    })
}

pub(crate) fn handle_document_summary_directory(
    req: TransitionDocumentSummaryDirectoryRequest,
) -> Result<TransitionDocumentSummaryDirectoryResponse, ViewModelError> {
    let current = match ProtoDirStatus::try_from(req.status) {
        Ok(ProtoDirStatus::Idle) => DocSummaryDirStatus::Idle,
        Ok(ProtoDirStatus::Loading) => DocSummaryDirStatus::Loading,
        Ok(ProtoDirStatus::LoadingWithReload) => DocSummaryDirStatus::LoadingWithReload,
        Ok(ProtoDirStatus::Disposed) => DocSummaryDirStatus::Disposed,
        _ => return Err(invalid("invalid DocSummaryDirStatus")),
    };
    let event = match ProtoDirEvent::try_from(req.event_kind) {
        Ok(ProtoDirEvent::LoadRequested) => DocSummaryDirEvent::LoadRequested,
        Ok(ProtoDirEvent::Persisted) => DocSummaryDirEvent::Persisted,
        Ok(ProtoDirEvent::PassStarted) => DocSummaryDirEvent::PassStarted,
        Ok(ProtoDirEvent::LoopFinished) => DocSummaryDirEvent::LoopFinished,
        Ok(ProtoDirEvent::Disposed) => DocSummaryDirEvent::Disposed,
        _ => return Err(invalid("invalid DocSummaryDirEventKind")),
    };
    let (next, changed) = transition_document_summary_directory(current, event);
    let status = match next {
        DocSummaryDirStatus::Idle => ProtoDirStatus::Idle,
        DocSummaryDirStatus::Loading => ProtoDirStatus::Loading,
        DocSummaryDirStatus::LoadingWithReload => ProtoDirStatus::LoadingWithReload,
        DocSummaryDirStatus::Disposed => ProtoDirStatus::Disposed,
    };
    Ok(TransitionDocumentSummaryDirectoryResponse {
        status: status.into(),
        changed,
    })
}
