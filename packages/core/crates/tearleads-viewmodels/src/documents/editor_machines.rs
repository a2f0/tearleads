//! Calendar document editor, PDF preview, and primary document save state
//! machines (`calendarDocumentMachine.ts`, `fileDocumentPdfPreviewMachine.ts`,
//! `primaryDocumentSaveMachine.ts`).

use crate::runtime::same_js_number;

/// Standalone calendar document editor state (`calendarDocumentMachine.ts`).
#[derive(Debug, Clone, PartialEq)]
pub enum CalendarDocumentViewState {
    /// Browsing events.
    Browsing,
    /// Confirming deletion of `event_id`.
    ConfirmingDelete {
        /// Target event ID.
        event_id: String,
        /// Request ID to return to editing if cancelled.
        return_request_id: Option<f64>,
    },
    /// Creating a new event tagged with `request_id`.
    Creating {
        /// Request ID.
        request_id: f64,
    },
    /// Editing `event_id` tagged with `request_id`.
    Editing {
        /// Active event ID.
        event_id: String,
        /// Request ID.
        request_id: f64,
    },
    /// Read-only.
    Locked,
}

/// Event for [`CalendarDocumentViewState`].
#[derive(Debug, Clone, PartialEq)]
pub enum CalendarDocumentViewEvent {
    /// Open new-event form.
    CreateOpened {
        /// Request ID.
        request_id: f64,
    },
    /// New-event save completed.
    CreateSaved {
        /// Request ID.
        request_id: f64,
    },
    /// Delete confirmation cancelled.
    DeleteCancelled,
    /// Delete confirmation accepted.
    DeleteConfirmed {
        /// Target event ID.
        event_id: String,
    },
    /// Delete confirmation requested.
    DeleteRequested {
        /// Target event ID.
        event_id: String,
    },
    /// Open editor for `event_id`.
    EditOpened {
        /// Target event ID.
        event_id: String,
        /// Request ID.
        request_id: f64,
    },
    /// Edit save completed.
    EditSaved {
        /// Target event ID.
        event_id: String,
        /// Request ID.
        request_id: f64,
    },
    /// Close active create/edit form.
    EditorClosed,
    /// Events list changed.
    EventsChanged {
        /// Whether current `event_id` still exists.
        current_event_present: bool,
    },
    /// Write access changed.
    WriteAccessChanged {
        /// New `canWrite` state.
        can_write: bool,
    },
}

fn transition_calendar_delete(
    state: CalendarDocumentViewState,
    event: CalendarDocumentViewEvent,
    interactive: bool,
) -> (CalendarDocumentViewState, bool) {
    match event {
        CalendarDocumentViewEvent::DeleteRequested { event_id } => {
            if !interactive {
                return (state, false);
            }
            let return_request_id = match &state {
                CalendarDocumentViewState::Editing {
                    event_id: cur_id,
                    request_id,
                } if cur_id == &event_id => Some(*request_id),
                _ => None,
            };
            (
                CalendarDocumentViewState::ConfirmingDelete {
                    event_id,
                    return_request_id,
                },
                true,
            )
        }
        CalendarDocumentViewEvent::DeleteCancelled => match state {
            CalendarDocumentViewState::ConfirmingDelete {
                event_id,
                return_request_id: Some(request_id),
            } => (
                CalendarDocumentViewState::Editing {
                    event_id,
                    request_id,
                },
                true,
            ),
            CalendarDocumentViewState::ConfirmingDelete {
                return_request_id: None,
                ..
            } => (CalendarDocumentViewState::Browsing, true),
            other => (other, false),
        },
        CalendarDocumentViewEvent::DeleteConfirmed { event_id } => match state {
            CalendarDocumentViewState::ConfirmingDelete {
                event_id: cur_id, ..
            } if cur_id == event_id => (CalendarDocumentViewState::Browsing, true),
            other => (other, false),
        },
        _ => (state, false),
    }
}

/// Pure transition for [`CalendarDocumentViewState`]. Returns `(next, changed)`.
#[must_use]
pub fn transition_calendar_document_view(
    state: CalendarDocumentViewState,
    event: CalendarDocumentViewEvent,
) -> (CalendarDocumentViewState, bool) {
    let interactive = matches!(
        state,
        CalendarDocumentViewState::Browsing
            | CalendarDocumentViewState::Creating { .. }
            | CalendarDocumentViewState::Editing { .. }
    );
    match event {
        CalendarDocumentViewEvent::WriteAccessChanged { can_write } => {
            if !can_write {
                if matches!(state, CalendarDocumentViewState::Locked) {
                    (state, false)
                } else {
                    (CalendarDocumentViewState::Locked, true)
                }
            } else if matches!(state, CalendarDocumentViewState::Locked) {
                (CalendarDocumentViewState::Browsing, true)
            } else {
                (state, false)
            }
        }
        CalendarDocumentViewEvent::CreateOpened { request_id } => {
            if interactive {
                (CalendarDocumentViewState::Creating { request_id }, true)
            } else {
                (state, false)
            }
        }
        CalendarDocumentViewEvent::CreateSaved { request_id } => match state {
            CalendarDocumentViewState::Creating { request_id: cur }
                if same_js_number(cur, request_id) =>
            {
                (CalendarDocumentViewState::Browsing, true)
            }
            other => (other, false),
        },
        CalendarDocumentViewEvent::EditOpened {
            event_id,
            request_id,
        } => {
            if !interactive {
                return (state, false);
            }
            if matches!(
                &state,
                CalendarDocumentViewState::Editing { event_id: cur, .. } if cur == &event_id
            ) {
                (state, false)
            } else {
                (
                    CalendarDocumentViewState::Editing {
                        event_id,
                        request_id,
                    },
                    true,
                )
            }
        }
        CalendarDocumentViewEvent::EditSaved {
            event_id,
            request_id,
        } => match state {
            CalendarDocumentViewState::Editing {
                event_id: cur_id,
                request_id: cur_req,
            } if cur_id == event_id && same_js_number(cur_req, request_id) => {
                (CalendarDocumentViewState::Browsing, true)
            }
            other => (other, false),
        },
        CalendarDocumentViewEvent::EditorClosed => match state {
            CalendarDocumentViewState::Creating { .. }
            | CalendarDocumentViewState::Editing { .. } => {
                (CalendarDocumentViewState::Browsing, true)
            }
            other => (other, false),
        },
        CalendarDocumentViewEvent::EventsChanged {
            current_event_present,
        } => match state {
            CalendarDocumentViewState::Editing { .. }
            | CalendarDocumentViewState::ConfirmingDelete { .. }
                if !current_event_present =>
            {
                (CalendarDocumentViewState::Browsing, true)
            }
            other => (other, false),
        },
        delete_event => transition_calendar_delete(state, delete_event, interactive),
    }
}

/// PDF inline preview state (`fileDocumentPdfPreviewMachine.ts`).
#[derive(Debug, Clone, PartialEq)]
pub enum PdfPreviewState {
    /// No PDF to preview.
    Idle,
    /// Reading local bytes for `storage_key` under `run`.
    Loading {
        /// Effect run tag.
        run: f64,
        /// Attachment storage key.
        storage_key: String,
    },
    /// Bytes ready (kept in JS); optional external-open failure message.
    Loaded {
        /// Effect run tag.
        run: f64,
        /// Attachment storage key.
        storage_key: String,
        /// External-open error if any.
        open_error: Option<String>,
    },
    /// Local byte read failed.
    Failed {
        /// Effect run tag.
        run: f64,
        /// Attachment storage key.
        storage_key: String,
        /// Failure message.
        message: String,
    },
}

/// Event for [`PdfPreviewState`].
#[derive(Debug, Clone, PartialEq)]
pub enum PdfPreviewEvent {
    /// Clear preview to `Idle`.
    Cleared,
    /// Start reading `storage_key` under `run`.
    LoadStarted {
        /// Effect run tag.
        run: f64,
        /// Attachment storage key.
        storage_key: String,
    },
    /// Local bytes loaded for `run`.
    BytesLoaded {
        /// Effect run tag.
        run: f64,
    },
    /// Local byte load failed for `run`.
    LoadFailed {
        /// Effect run tag.
        run: f64,
        /// Error message.
        message: String,
    },
    /// External-open started for `run` (clears `open_error`).
    OpenStarted {
        /// Effect run tag.
        run: f64,
    },
    /// External-open failed for `run`.
    OpenFailed {
        /// Effect run tag.
        run: f64,
        /// Error message.
        message: String,
    },
}

/// Pure transition for [`PdfPreviewState`]. Returns `(next, use_event_bytes, changed)`.
#[must_use]
pub fn transition_pdf_preview(
    state: PdfPreviewState,
    event: PdfPreviewEvent,
) -> (PdfPreviewState, bool, bool) {
    match event {
        PdfPreviewEvent::Cleared => {
            if matches!(state, PdfPreviewState::Idle) {
                (state, false, false)
            } else {
                (PdfPreviewState::Idle, false, true)
            }
        }
        PdfPreviewEvent::LoadStarted { run, storage_key } => {
            (PdfPreviewState::Loading { run, storage_key }, false, true)
        }
        PdfPreviewEvent::BytesLoaded { run } => match state {
            PdfPreviewState::Loading {
                run: cur,
                storage_key,
            } if same_js_number(cur, run) => (
                PdfPreviewState::Loaded {
                    run: cur,
                    storage_key,
                    open_error: None,
                },
                true,
                true,
            ),
            other => (other, false, false),
        },
        PdfPreviewEvent::LoadFailed { run, message } => match state {
            PdfPreviewState::Loading {
                run: cur,
                storage_key,
            } if same_js_number(cur, run) => (
                PdfPreviewState::Failed {
                    run: cur,
                    storage_key,
                    message,
                },
                false,
                true,
            ),
            other => (other, false, false),
        },
        PdfPreviewEvent::OpenStarted { run } => match state {
            PdfPreviewState::Loaded {
                run: cur,
                storage_key,
                open_error: Some(_),
            } if same_js_number(cur, run) => (
                PdfPreviewState::Loaded {
                    run: cur,
                    storage_key,
                    open_error: None,
                },
                false,
                true,
            ),
            other => (other, false, false),
        },
        PdfPreviewEvent::OpenFailed { run, message } => match state {
            PdfPreviewState::Loaded {
                run: cur,
                storage_key,
                open_error,
            } if same_js_number(cur, run) && open_error.as_deref() != Some(message.as_str()) => (
                PdfPreviewState::Loaded {
                    run: cur,
                    storage_key,
                    open_error: Some(message),
                },
                false,
                true,
            ),
            other => (other, false, false),
        },
    }
}

/// Primary document save status (`primaryDocumentSaveMachine.ts`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PrimaryDocumentSaveState {
    /// No save in flight.
    Idle,
    /// Save request in flight.
    Saving,
    /// Last save failed.
    Failed {
        /// Failure message.
        error: String,
    },
}

/// Event for [`PrimaryDocumentSaveState`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PrimaryDocumentSaveEvent {
    /// Start saving with a fresh request tag.
    Save,
    /// Current save succeeded.
    Saved {
        /// Whether event request matches active request.
        same_request: bool,
    },
    /// Current save failed.
    Failed {
        /// Whether event request matches active request.
        same_request: bool,
        /// Failure message.
        error: String,
    },
}

/// Pure transition for [`PrimaryDocumentSaveState`]. Returns `(next, use_event_request, changed)`.
#[must_use]
pub fn transition_primary_document_save(
    state: PrimaryDocumentSaveState,
    event: PrimaryDocumentSaveEvent,
) -> (PrimaryDocumentSaveState, bool, bool) {
    match event {
        PrimaryDocumentSaveEvent::Save => {
            if state == PrimaryDocumentSaveState::Saving {
                (state, false, false)
            } else {
                (PrimaryDocumentSaveState::Saving, true, true)
            }
        }
        PrimaryDocumentSaveEvent::Saved { same_request } => {
            if state == PrimaryDocumentSaveState::Saving && same_request {
                (PrimaryDocumentSaveState::Idle, false, true)
            } else {
                (state, false, false)
            }
        }
        PrimaryDocumentSaveEvent::Failed {
            same_request,
            error,
        } => {
            if state == PrimaryDocumentSaveState::Saving && same_request {
                (PrimaryDocumentSaveState::Failed { error }, false, true)
            } else {
                (state, false, false)
            }
        }
    }
}
