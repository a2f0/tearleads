//! Document-type view and editing state-machine RPC handlers for
//! `tearleads.viewmodels.v1.DocumentProjectorService`.

use tearleads_proto::viewmodels::v1::{
    CalendarDocumentViewEventKind as ProtoCalEvent, CalendarDocumentViewStatus as ProtoCalStatus,
    PdfPreviewEventKind as ProtoPdfEvent, PdfPreviewStatus as ProtoPdfStatus,
    PrimaryDocumentSaveEventKind as ProtoSaveEvent, PrimaryDocumentSaveStatus as ProtoSaveStatus,
    StructuredEditingEventKind as ProtoEditEvent, StructuredEditingStatus as ProtoEditStatus,
    TodoListViewEventKind as ProtoTodoEvent, TodoListViewStatus as ProtoTodoStatus,
    TransitionCalendarDocumentViewRequest, TransitionCalendarDocumentViewResponse,
    TransitionPdfPreviewRequest, TransitionPdfPreviewResponse,
    TransitionPrimaryDocumentSaveRequest, TransitionPrimaryDocumentSaveResponse,
    TransitionStructuredDocumentEditingRequest, TransitionStructuredDocumentEditingResponse,
    TransitionTodoListViewRequest, TransitionTodoListViewResponse,
};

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

fn invalid(msg: &str) -> ViewModelError {
    ViewModelError::InvalidArgument(msg.to_owned())
}

pub(crate) fn handle_structured_editing(
    req: &TransitionStructuredDocumentEditingRequest,
) -> Result<TransitionStructuredDocumentEditingResponse, ViewModelError> {
    let status = match ProtoEditStatus::try_from(req.status) {
        Ok(ProtoEditStatus::Editing) => StructuredEditingStatus::Editing,
        Ok(ProtoEditStatus::Locked) => StructuredEditingStatus::Locked,
        Ok(ProtoEditStatus::Viewing) => StructuredEditingStatus::Viewing,
        Ok(ProtoEditStatus::WaitingForWriteAccess) => {
            StructuredEditingStatus::WaitingForWriteAccess
        }
        _ => return Err(invalid("invalid StructuredEditingStatus")),
    };
    let event = match ProtoEditEvent::try_from(req.event_kind) {
        Ok(ProtoEditEvent::EditEntered) => StructuredEditingEvent::EditEntered,
        Ok(ProtoEditEvent::InitialEditRequested) => StructuredEditingEvent::InitialEditRequested,
        Ok(ProtoEditEvent::Toggled) => StructuredEditingEvent::Toggled,
        Ok(ProtoEditEvent::WriteAccessChanged) => StructuredEditingEvent::WriteAccessChanged {
            can_write: req.can_write,
        },
        _ => return Err(invalid("invalid StructuredEditingEventKind")),
    };
    let (next, changed) = transition_structured_editing(status, event);
    let out = match next {
        StructuredEditingStatus::Editing => ProtoEditStatus::Editing,
        StructuredEditingStatus::Locked => ProtoEditStatus::Locked,
        StructuredEditingStatus::Viewing => ProtoEditStatus::Viewing,
        StructuredEditingStatus::WaitingForWriteAccess => ProtoEditStatus::WaitingForWriteAccess,
    };
    Ok(TransitionStructuredDocumentEditingResponse {
        status: out.into(),
        changed,
    })
}

pub(crate) fn handle_todo_list_view(
    req: TransitionTodoListViewRequest,
) -> Result<TransitionTodoListViewResponse, ViewModelError> {
    let current = match ProtoTodoStatus::try_from(req.status) {
        Ok(ProtoTodoStatus::Browsing) => TodoListViewState::Browsing,
        Ok(ProtoTodoStatus::ConfirmingClear) => TodoListViewState::ConfirmingClear {
            return_item_id: req.current_return_item_id,
        },
        Ok(ProtoTodoStatus::ConfirmingDelete) => TodoListViewState::ConfirmingDelete {
            item_id: req.current_item_id,
            return_item_id: req.current_return_item_id,
        },
        Ok(ProtoTodoStatus::Editing) => TodoListViewState::Editing {
            item_id: req.current_item_id,
        },
        Ok(ProtoTodoStatus::Locked) => TodoListViewState::Locked,
        _ => return Err(invalid("invalid TodoListViewStatus")),
    };
    let event = match ProtoTodoEvent::try_from(req.event_kind) {
        Ok(ProtoTodoEvent::ClearRequested) => {
            TodoListViewEvent::ClearRequested { count: req.count }
        }
        Ok(ProtoTodoEvent::ConfirmationCancelled) => TodoListViewEvent::ConfirmationCancelled,
        Ok(ProtoTodoEvent::ConfirmationConfirmed) => TodoListViewEvent::ConfirmationConfirmed {
            return_item_removed: req.return_item_removed,
        },
        Ok(ProtoTodoEvent::DeleteRequested) => TodoListViewEvent::DeleteRequested {
            item_id: req.event_item_id,
        },
        Ok(ProtoTodoEvent::EditClosed) => TodoListViewEvent::EditClosed,
        Ok(ProtoTodoEvent::EditOpened) => TodoListViewEvent::EditOpened {
            item_id: req.event_item_id,
        },
        Ok(ProtoTodoEvent::ItemsChanged) => TodoListViewEvent::ItemsChanged {
            completed_count: req.completed_count,
            current_item_present: req.current_item_present,
            return_item_present: req.return_item_present,
        },
        Ok(ProtoTodoEvent::WriteAccessChanged) => TodoListViewEvent::WriteAccessChanged {
            can_write: req.can_write,
        },
        _ => return Err(invalid("invalid TodoListViewEventKind")),
    };
    let (next, changed) = transition_todo_list_view(current, event);
    let (status, item_id, return_item_id) = match next {
        TodoListViewState::Browsing => (ProtoTodoStatus::Browsing, String::new(), None),
        TodoListViewState::ConfirmingClear { return_item_id } => (
            ProtoTodoStatus::ConfirmingClear,
            String::new(),
            return_item_id,
        ),
        TodoListViewState::ConfirmingDelete {
            item_id,
            return_item_id,
        } => (ProtoTodoStatus::ConfirmingDelete, item_id, return_item_id),
        TodoListViewState::Editing { item_id } => (ProtoTodoStatus::Editing, item_id, None),
        TodoListViewState::Locked => (ProtoTodoStatus::Locked, String::new(), None),
    };
    Ok(TransitionTodoListViewResponse {
        status: status.into(),
        item_id,
        return_item_id,
        changed,
    })
}

pub(crate) fn handle_calendar_document_view(
    req: TransitionCalendarDocumentViewRequest,
) -> Result<TransitionCalendarDocumentViewResponse, ViewModelError> {
    let current = match ProtoCalStatus::try_from(req.status) {
        Ok(ProtoCalStatus::Browsing) => CalendarDocumentViewState::Browsing,
        Ok(ProtoCalStatus::ConfirmingDelete) => CalendarDocumentViewState::ConfirmingDelete {
            event_id: req.current_event_id,
            return_request_id: req.current_return_request_id,
        },
        Ok(ProtoCalStatus::Creating) => CalendarDocumentViewState::Creating {
            request_id: req.current_request_id,
        },
        Ok(ProtoCalStatus::Editing) => CalendarDocumentViewState::Editing {
            event_id: req.current_event_id,
            request_id: req.current_request_id,
        },
        Ok(ProtoCalStatus::Locked) => CalendarDocumentViewState::Locked,
        _ => return Err(invalid("invalid CalendarDocumentViewStatus")),
    };
    let event = match ProtoCalEvent::try_from(req.event_kind) {
        Ok(ProtoCalEvent::CreateOpened) => CalendarDocumentViewEvent::CreateOpened {
            request_id: req.event_request_id,
        },
        Ok(ProtoCalEvent::CreateSaved) => CalendarDocumentViewEvent::CreateSaved {
            request_id: req.event_request_id,
        },
        Ok(ProtoCalEvent::DeleteCancelled) => CalendarDocumentViewEvent::DeleteCancelled,
        Ok(ProtoCalEvent::DeleteConfirmed) => CalendarDocumentViewEvent::DeleteConfirmed {
            event_id: req.event_id,
        },
        Ok(ProtoCalEvent::DeleteRequested) => CalendarDocumentViewEvent::DeleteRequested {
            event_id: req.event_id,
        },
        Ok(ProtoCalEvent::EditOpened) => CalendarDocumentViewEvent::EditOpened {
            event_id: req.event_id,
            request_id: req.event_request_id,
        },
        Ok(ProtoCalEvent::EditSaved) => CalendarDocumentViewEvent::EditSaved {
            event_id: req.event_id,
            request_id: req.event_request_id,
        },
        Ok(ProtoCalEvent::EditorClosed) => CalendarDocumentViewEvent::EditorClosed,
        Ok(ProtoCalEvent::EventsChanged) => CalendarDocumentViewEvent::EventsChanged {
            current_event_present: req.current_event_present,
        },
        Ok(ProtoCalEvent::WriteAccessChanged) => CalendarDocumentViewEvent::WriteAccessChanged {
            can_write: req.can_write,
        },
        _ => return Err(invalid("invalid CalendarDocumentViewEventKind")),
    };
    let (next, changed) = transition_calendar_document_view(current, event);
    let (status, event_id, request_id, return_request_id) = match next {
        CalendarDocumentViewState::Browsing => (ProtoCalStatus::Browsing, String::new(), 0.0, None),
        CalendarDocumentViewState::ConfirmingDelete {
            event_id,
            return_request_id,
        } => (
            ProtoCalStatus::ConfirmingDelete,
            event_id,
            0.0,
            return_request_id,
        ),
        CalendarDocumentViewState::Creating { request_id } => {
            (ProtoCalStatus::Creating, String::new(), request_id, None)
        }
        CalendarDocumentViewState::Editing {
            event_id,
            request_id,
        } => (ProtoCalStatus::Editing, event_id, request_id, None),
        CalendarDocumentViewState::Locked => (ProtoCalStatus::Locked, String::new(), 0.0, None),
    };
    Ok(TransitionCalendarDocumentViewResponse {
        status: status.into(),
        event_id,
        request_id,
        return_request_id,
        changed,
    })
}

pub(crate) fn handle_pdf_preview(
    req: TransitionPdfPreviewRequest,
) -> Result<TransitionPdfPreviewResponse, ViewModelError> {
    let current = match ProtoPdfStatus::try_from(req.status) {
        Ok(ProtoPdfStatus::Idle) => PdfPreviewState::Idle,
        Ok(ProtoPdfStatus::Loading) => PdfPreviewState::Loading {
            run: req.current_run,
            storage_key: req.current_storage_key,
        },
        Ok(ProtoPdfStatus::Loaded) => PdfPreviewState::Loaded {
            run: req.current_run,
            storage_key: req.current_storage_key,
            open_error: req.current_open_error,
        },
        Ok(ProtoPdfStatus::Failed) => PdfPreviewState::Failed {
            run: req.current_run,
            storage_key: req.current_storage_key,
            message: req.current_message,
        },
        _ => return Err(invalid("invalid PdfPreviewStatus")),
    };
    let event = match ProtoPdfEvent::try_from(req.event_kind) {
        Ok(ProtoPdfEvent::Cleared) => PdfPreviewEvent::Cleared,
        Ok(ProtoPdfEvent::LoadStarted) => PdfPreviewEvent::LoadStarted {
            run: req.event_run,
            storage_key: req.event_storage_key,
        },
        Ok(ProtoPdfEvent::BytesLoaded) => PdfPreviewEvent::BytesLoaded { run: req.event_run },
        Ok(ProtoPdfEvent::LoadFailed) => PdfPreviewEvent::LoadFailed {
            run: req.event_run,
            message: req.event_message,
        },
        Ok(ProtoPdfEvent::OpenStarted) => PdfPreviewEvent::OpenStarted { run: req.event_run },
        Ok(ProtoPdfEvent::OpenFailed) => PdfPreviewEvent::OpenFailed {
            run: req.event_run,
            message: req.event_message,
        },
        _ => return Err(invalid("invalid PdfPreviewEventKind")),
    };
    let (next, use_event_bytes, changed) = transition_pdf_preview(current, event);
    let (status, run, storage_key, open_error, message) = match next {
        PdfPreviewState::Idle => (
            ProtoPdfStatus::Idle,
            0.0,
            String::new(),
            None,
            String::new(),
        ),
        PdfPreviewState::Loading { run, storage_key } => (
            ProtoPdfStatus::Loading,
            run,
            storage_key,
            None,
            String::new(),
        ),
        PdfPreviewState::Loaded {
            run,
            storage_key,
            open_error,
        } => (
            ProtoPdfStatus::Loaded,
            run,
            storage_key,
            open_error,
            String::new(),
        ),
        PdfPreviewState::Failed {
            run,
            storage_key,
            message,
        } => (ProtoPdfStatus::Failed, run, storage_key, None, message),
    };
    Ok(TransitionPdfPreviewResponse {
        status: status.into(),
        run,
        storage_key,
        open_error,
        message,
        use_event_bytes,
        changed,
    })
}

pub(crate) fn handle_primary_document_save(
    req: TransitionPrimaryDocumentSaveRequest,
) -> Result<TransitionPrimaryDocumentSaveResponse, ViewModelError> {
    let current = match ProtoSaveStatus::try_from(req.status) {
        Ok(ProtoSaveStatus::Idle) => PrimaryDocumentSaveState::Idle,
        Ok(ProtoSaveStatus::Saving) => PrimaryDocumentSaveState::Saving,
        Ok(ProtoSaveStatus::Failed) => PrimaryDocumentSaveState::Failed {
            error: req.current_error,
        },
        _ => return Err(invalid("invalid PrimaryDocumentSaveStatus")),
    };
    let event = match ProtoSaveEvent::try_from(req.event_kind) {
        Ok(ProtoSaveEvent::Save) => PrimaryDocumentSaveEvent::Save,
        Ok(ProtoSaveEvent::Saved) => PrimaryDocumentSaveEvent::Saved {
            same_request: req.same_request,
        },
        Ok(ProtoSaveEvent::Failed) => PrimaryDocumentSaveEvent::Failed {
            same_request: req.same_request,
            error: req.event_error,
        },
        _ => return Err(invalid("invalid PrimaryDocumentSaveEventKind")),
    };
    let (next, use_event_request, changed) = transition_primary_document_save(current, event);
    let (status, error) = match next {
        PrimaryDocumentSaveState::Idle => (ProtoSaveStatus::Idle, String::new()),
        PrimaryDocumentSaveState::Saving => (ProtoSaveStatus::Saving, String::new()),
        PrimaryDocumentSaveState::Failed { error } => (ProtoSaveStatus::Failed, error),
    };
    Ok(TransitionPrimaryDocumentSaveResponse {
        status: status.into(),
        error,
        use_event_request,
        changed,
    })
}
