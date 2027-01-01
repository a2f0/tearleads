//! Document-type view and editing state-machine RPC handlers for
//! `tearleads.viewmodels.v1.DocumentProjectorService`.

use tearleads_proto::viewmodels::v1 as proto;
use tearleads_proto::{WireEnum, read_variant, wire_enums, write_variant};

use crate::ViewModelError;
use crate::documents::editor_machines::{
    CalendarDocumentViewEvent, CalendarDocumentViewState, PdfPreviewEvent, PdfPreviewState,
    PrimaryDocumentSaveEvent, PrimaryDocumentSaveState, transition_calendar_document_view,
    transition_pdf_preview, transition_primary_document_save,
};
use crate::documents::machines::{
    StructuredEditingEvent, StructuredEditingStatus, TodoListViewEvent, TodoListViewState,
    transition_structured_editing, transition_todo_list_view,
};

wire_enums! {
    StructuredEditingStatus = proto::StructuredEditingStatus {
        Editing, Locked, Viewing, WaitingForWriteAccess,
    };
}

pub(crate) fn handle_structured_editing(
    req: &proto::TransitionStructuredDocumentEditingRequest,
) -> Result<proto::TransitionStructuredDocumentEditingResponse, ViewModelError> {
    let status = StructuredEditingStatus::from_wire(req.status)?;
    let event = read_variant!(
        req.event_kind,
        proto::StructuredEditingEventKind => StructuredEditingEvent {
            EditEntered, InitialEditRequested, Toggled,
            WriteAccessChanged { can_write: req.can_write },
        }
    );
    let (next, changed) = transition_structured_editing(status, event);
    let out = next.to_wire();
    Ok(proto::TransitionStructuredDocumentEditingResponse {
        status: out,
        changed,
    })
}

pub(crate) fn handle_todo_list_view(
    req: proto::TransitionTodoListViewRequest,
) -> Result<proto::TransitionTodoListViewResponse, ViewModelError> {
    let current = read_variant!(req.status, proto::TodoListViewStatus => TodoListViewState {
        Browsing,
        ConfirmingClear { return_item_id: req.current_return_item_id },
        ConfirmingDelete {
            item_id: req.current_item_id,
            return_item_id: req.current_return_item_id,
        },
        Editing { item_id: req.current_item_id },
        Locked,
    });
    let event = read_variant!(req.event_kind, proto::TodoListViewEventKind => TodoListViewEvent {
        ClearRequested { count: req.count },
        ConfirmationCancelled,
        ConfirmationConfirmed { return_item_removed: req.return_item_removed },
        DeleteRequested { item_id: req.event_item_id },
        EditClosed,
        EditOpened { item_id: req.event_item_id },
        ItemsChanged {
            completed_count: req.completed_count,
            current_item_present: req.current_item_present,
            return_item_present: req.return_item_present,
        },
        WriteAccessChanged { can_write: req.can_write },
    });
    let (next, changed) = transition_todo_list_view(current, event);
    let mut reply = proto::TransitionTodoListViewResponse {
        changed,
        ..proto::TransitionTodoListViewResponse::default()
    };
    write_variant!(reply, next, TodoListViewState => proto::TodoListViewStatus {
        Browsing,
        ConfirmingClear { return_item_id },
        ConfirmingDelete { item_id, return_item_id },
        Editing { item_id },
        Locked,
    });
    Ok(reply)
}

pub(crate) fn handle_calendar_document_view(
    req: proto::TransitionCalendarDocumentViewRequest,
) -> Result<proto::TransitionCalendarDocumentViewResponse, ViewModelError> {
    let current = read_variant!(
        req.status,
        proto::CalendarDocumentViewStatus => CalendarDocumentViewState {
            Browsing,
            ConfirmingDelete {
                event_id: req.current_event_id,
                return_request_id: req.current_return_request_id,
            },
            Creating { request_id: req.current_request_id },
            Editing { event_id: req.current_event_id, request_id: req.current_request_id },
            Locked,
        }
    );
    let event = read_variant!(
        req.event_kind,
        proto::CalendarDocumentViewEventKind => CalendarDocumentViewEvent {
            CreateOpened { request_id: req.event_request_id },
            CreateSaved { request_id: req.event_request_id },
            DeleteCancelled,
            DeleteConfirmed { event_id: req.event_id },
            DeleteRequested { event_id: req.event_id },
            EditOpened { event_id: req.event_id, request_id: req.event_request_id },
            EditSaved { event_id: req.event_id, request_id: req.event_request_id },
            EditorClosed,
            EventsChanged { current_event_present: req.current_event_present },
            WriteAccessChanged { can_write: req.can_write },
        }
    );
    let (next, changed) = transition_calendar_document_view(current, event);
    let mut reply = proto::TransitionCalendarDocumentViewResponse {
        changed,
        ..proto::TransitionCalendarDocumentViewResponse::default()
    };
    write_variant!(reply, next, CalendarDocumentViewState => proto::CalendarDocumentViewStatus {
        Browsing,
        ConfirmingDelete { event_id, return_request_id },
        Creating { request_id },
        Editing { event_id, request_id },
        Locked,
    });
    Ok(reply)
}

pub(crate) fn handle_pdf_preview(
    req: proto::TransitionPdfPreviewRequest,
) -> Result<proto::TransitionPdfPreviewResponse, ViewModelError> {
    let current = read_variant!(req.status, proto::PdfPreviewStatus => PdfPreviewState {
        Idle,
        Loading { run: req.current_run, storage_key: req.current_storage_key },
        Loaded {
            run: req.current_run,
            storage_key: req.current_storage_key,
            open_error: req.current_open_error,
        },
        Failed {
            run: req.current_run,
            storage_key: req.current_storage_key,
            message: req.current_message,
        },
    });
    let event = read_variant!(req.event_kind, proto::PdfPreviewEventKind => PdfPreviewEvent {
        Cleared,
        LoadStarted { run: req.event_run, storage_key: req.event_storage_key },
        BytesLoaded { run: req.event_run },
        LoadFailed { run: req.event_run, message: req.event_message },
        OpenStarted { run: req.event_run },
        OpenFailed { run: req.event_run, message: req.event_message },
    });
    let (next, use_event_bytes, changed) = transition_pdf_preview(current, event);
    let mut reply = proto::TransitionPdfPreviewResponse {
        use_event_bytes,
        changed,
        ..proto::TransitionPdfPreviewResponse::default()
    };
    write_variant!(reply, next, PdfPreviewState => proto::PdfPreviewStatus {
        Idle,
        Loading { run, storage_key },
        Loaded { run, storage_key, open_error },
        Failed { run, storage_key, message },
    });
    Ok(reply)
}

pub(crate) fn handle_primary_document_save(
    req: proto::TransitionPrimaryDocumentSaveRequest,
) -> Result<proto::TransitionPrimaryDocumentSaveResponse, ViewModelError> {
    let current = read_variant!(
        req.status,
        proto::PrimaryDocumentSaveStatus => PrimaryDocumentSaveState {
            Idle, Saving,
            Failed { error: req.current_error },
        }
    );
    let event = read_variant!(
        req.event_kind,
        proto::PrimaryDocumentSaveEventKind => PrimaryDocumentSaveEvent {
            Save,
            Saved { same_request: req.same_request },
            Failed { same_request: req.same_request, error: req.event_error },
        }
    );
    let (next, use_event_request, changed) = transition_primary_document_save(current, event);
    let mut reply = proto::TransitionPrimaryDocumentSaveResponse {
        use_event_request,
        changed,
        ..proto::TransitionPrimaryDocumentSaveResponse::default()
    };
    write_variant!(reply, next, PrimaryDocumentSaveState => proto::PrimaryDocumentSaveStatus {
        Idle, Saving,
        Failed { error },
    });
    Ok(reply)
}
