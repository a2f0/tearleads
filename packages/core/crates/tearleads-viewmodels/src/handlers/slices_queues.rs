//! `SliceId::SyncQueues` and `SliceId::Explorer` RPC handlers for
//! `tearleads.viewmodels.v1.SliceViewModelService`.

use tearleads_proto::viewmodels::v1 as proto;
use tearleads_proto::{WireEnum, read_variant, wire_enums, write_variant};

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

wire_enums! {
    QueueReadLoopRerun = proto::QueueReadLoopRerun { None, Soon, Now };
    ExplorerUploadStatus = proto::ExplorerUploadStatus {
        Queued, Importing, Imported, Uploaded, Removed, Failed, Cancelled,
    };
    DocSummaryDirStatus = proto::DocSummaryDirStatus { Idle, Loading, LoadingWithReload, Disposed };
    QueueItemsSource = proto::QueueItemsSource { None, KeepState, UseEvent };
}

pub(crate) fn handle_queue_read(
    req: proto::TransitionQueueReadRequest,
) -> Result<proto::TransitionQueueReadResponse, ViewModelError> {
    let current = read_variant!(req.status, proto::QueueReadStatus => QueueReadState {
        Loading { read: req.current_read },
        Ready { read: req.current_read },
        Failed { read: req.current_read, message: req.current_message },
    });
    let event = read_variant!(req.event_kind, proto::QueueReadEventKind => QueueReadEvent {
        ReadStarted { read: req.event_read },
        ReadFinished { read: req.event_read },
        ReadFailed { read: req.event_read, message: req.event_message },
    });
    let (next, src, changed) = transition_queue_read(current, event);
    let items_source = src.to_wire();
    let mut reply = proto::TransitionQueueReadResponse {
        items_source,
        changed,
        ..proto::TransitionQueueReadResponse::default()
    };
    write_variant!(reply, next, QueueReadState => proto::QueueReadStatus {
        Loading { read },
        Ready { read },
        Failed { read, message },
    });
    Ok(reply)
}

pub(crate) fn handle_queue_read_loop(
    req: &proto::TransitionQueueReadLoopRequest,
) -> Result<proto::TransitionQueueReadLoopResponse, ViewModelError> {
    let current = read_variant!(req.status, proto::QueueReadLoopStatus => QueueReadLoopState {
        Idle { reads: req.current_reads },
        Waiting { reads: req.current_reads },
        Reading {
            reads: req.current_reads,
            rerun: QueueReadLoopRerun::from_wire(req.current_rerun)?,
        },
    });
    let event = read_variant!(req.event_kind, proto::QueueReadLoopEventKind => QueueReadLoopEvent {
        Requested { immediate: req.event_immediate },
        DelayElapsed,
        ReadSettled { watched: req.event_watched },
        Unwatched,
    });
    let (next, changed) = transition_queue_read_loop(current, event);
    let mut reply = proto::TransitionQueueReadLoopResponse {
        rerun: QueueReadLoopRerun::None.to_wire(),
        changed,
        ..proto::TransitionQueueReadLoopResponse::default()
    };
    write_variant!(reply, next, QueueReadLoopState => proto::QueueReadLoopStatus {
        Idle { reads },
        Waiting { reads },
        Reading { reads, rerun: rerun.to_wire() },
    });
    Ok(reply)
}

pub(crate) fn handle_explorer_upload_item(
    req: proto::TransitionExplorerUploadItemRequest,
) -> Result<proto::TransitionExplorerUploadItemResponse, ViewModelError> {
    let status = ExplorerUploadStatus::from_wire(req.status)?;
    let current = ExplorerUploadItemState {
        status,
        error: req.current_error,
        local_id: req.current_local_id,
        storage_keys: req.current_storage_keys,
    };
    let event = read_variant!(
        req.event_kind,
        proto::ExplorerUploadEventKind => ExplorerUploadItemEvent {
            ImportStarted,
            Imported { local_id: req.event_local_id, storage_keys: req.event_storage_keys },
            FileFailed { error: req.event_error },
            SelectionFailed { error: req.event_error },
            Cancelled, UploadConfirmed, DocumentMissing,
        }
    );
    let (next, changed) = transition_explorer_upload_item(current, event);
    let out_status = next.status.to_wire();
    Ok(proto::TransitionExplorerUploadItemResponse {
        status: out_status,
        error: next.error,
        local_id: next.local_id,
        storage_keys: next.storage_keys,
        changed,
    })
}

pub(crate) fn handle_document_summary_load(
    req: proto::TransitionDocumentSummaryLoadRequest,
) -> Result<proto::TransitionDocumentSummaryLoadResponse, ViewModelError> {
    let current = read_variant!(req.status, proto::DocSummaryLoadStatus => DocSummaryLoadState {
        Loading { request: req.current_request },
        Loaded,
        Missing { request: req.current_request },
        Failed { request: req.current_request, message: req.current_message },
    });
    let event = read_variant!(
        req.event_kind,
        proto::DocSummaryLoadEventKind => DocSummaryLoadEvent {
            Known { same_summary: req.event_same_summary },
            LoadStarted { request: req.event_request },
            LoadFinished { request: req.event_request, has_summary: req.event_has_summary },
            LoadFailed { request: req.event_request, message: req.event_message },
        }
    );
    let (next, use_event_summary, changed) = transition_document_summary_load(current, event);
    let mut reply = proto::TransitionDocumentSummaryLoadResponse {
        use_event_summary,
        changed,
        ..proto::TransitionDocumentSummaryLoadResponse::default()
    };
    write_variant!(reply, next, DocSummaryLoadState => proto::DocSummaryLoadStatus {
        Loading { request },
        Loaded,
        Missing { request },
        Failed { request, message },
    });
    Ok(reply)
}

pub(crate) fn handle_document_summary_directory(
    req: proto::TransitionDocumentSummaryDirectoryRequest,
) -> Result<proto::TransitionDocumentSummaryDirectoryResponse, ViewModelError> {
    let current = DocSummaryDirStatus::from_wire(req.status)?;
    let event = read_variant!(req.event_kind, proto::DocSummaryDirEventKind => DocSummaryDirEvent {
        LoadRequested, Persisted, PassStarted, LoopFinished, Disposed,
    });
    let (next, changed) = transition_document_summary_directory(current, event);
    let status = next.to_wire();
    Ok(proto::TransitionDocumentSummaryDirectoryResponse { status, changed })
}
