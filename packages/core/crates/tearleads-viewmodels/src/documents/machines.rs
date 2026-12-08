//! Pure document-type view and editing state machines
//! (`structuredDocumentEditingMachine.ts`, `todoListViewMachine.ts`,
//! `calendarDocumentMachine.ts`, `fileDocumentPdfPreviewMachine.ts`,
//! `primaryDocumentSaveMachine.ts`).

use crate::runtime::same_js_number;

/// Structured document edit/write-access mode (`structuredDocumentEditingMachine.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StructuredEditingStatus {
    /// Writable, showing edit fields.
    Editing,
    /// Read-only, no edit waiting.
    Locked,
    /// Writable, showing read view.
    Viewing,
    /// Read-only, waiting to enter edit mode once write access arrives.
    WaitingForWriteAccess,
}

/// Event for [`StructuredEditingStatus`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StructuredEditingEvent {
    /// User clicked Edit.
    EditEntered,
    /// Host requested initial editing on open.
    InitialEditRequested,
    /// User toggled view/edit mode.
    Toggled,
    /// Document write access changed.
    WriteAccessChanged {
        /// New `canWrite` state.
        can_write: bool,
    },
}

/// Pure transition for structured document editing mode. Returns `(next, changed)`.
#[must_use]
pub const fn transition_structured_editing(
    state: StructuredEditingStatus,
    event: StructuredEditingEvent,
) -> (StructuredEditingStatus, bool) {
    let next = match event {
        StructuredEditingEvent::InitialEditRequested => match state {
            StructuredEditingStatus::Locked => StructuredEditingStatus::WaitingForWriteAccess,
            StructuredEditingStatus::Viewing => StructuredEditingStatus::Editing,
            other => other,
        },
        StructuredEditingEvent::Toggled => match state {
            StructuredEditingStatus::Viewing => StructuredEditingStatus::Editing,
            StructuredEditingStatus::Editing => StructuredEditingStatus::Viewing,
            other => other,
        },
        StructuredEditingEvent::EditEntered => match state {
            StructuredEditingStatus::Viewing => StructuredEditingStatus::Editing,
            other => other,
        },
        StructuredEditingEvent::WriteAccessChanged { can_write } => match state {
            StructuredEditingStatus::Locked => {
                if can_write {
                    StructuredEditingStatus::Viewing
                } else {
                    StructuredEditingStatus::Locked
                }
            }
            StructuredEditingStatus::WaitingForWriteAccess => {
                if can_write {
                    StructuredEditingStatus::Editing
                } else {
                    StructuredEditingStatus::WaitingForWriteAccess
                }
            }
            StructuredEditingStatus::Viewing | StructuredEditingStatus::Editing => {
                if can_write {
                    state
                } else {
                    StructuredEditingStatus::Locked
                }
            }
        },
    };
    let changed = !matches!(
        (state, next),
        (
            StructuredEditingStatus::Editing,
            StructuredEditingStatus::Editing
        ) | (
            StructuredEditingStatus::Locked,
            StructuredEditingStatus::Locked
        ) | (
            StructuredEditingStatus::Viewing,
            StructuredEditingStatus::Viewing
        ) | (
            StructuredEditingStatus::WaitingForWriteAccess,
            StructuredEditingStatus::WaitingForWriteAccess
        )
    );
    (next, changed)
}

/// To-do list view / confirmation overlay state (`todoListViewMachine.ts`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TodoListViewState {
    /// Writable, showing the list.
    Browsing,
    /// Confirming clearing completed items; preserves open inline editor.
    ConfirmingClear {
        /// Item whose editor remains open behind the modal.
        return_item_id: Option<String>,
    },
    /// Confirming deleting `item_id`; preserves open inline editor.
    ConfirmingDelete {
        /// Target item to delete.
        item_id: String,
        /// Item whose editor remains open behind the modal.
        return_item_id: Option<String>,
    },
    /// Inline detail editor open for `item_id`.
    Editing {
        /// Active item ID.
        item_id: String,
    },
    /// Read-only.
    Locked,
}

/// Event for [`TodoListViewState`].
#[derive(Debug, Clone, PartialEq)]
pub enum TodoListViewEvent {
    /// Clear-completed modal requested.
    ClearRequested {
        /// Number of completed items.
        count: f64,
    },
    /// Confirmation dismissed.
    ConfirmationCancelled,
    /// Confirmation accepted.
    ConfirmationConfirmed {
        /// Whether `return_item_id` was included in `removedIds`.
        return_item_removed: bool,
    },
    /// Delete confirmation requested for `item_id`.
    DeleteRequested {
        /// Item to delete.
        item_id: String,
    },
    /// Close active inline editor.
    EditClosed,
    /// Open inline editor for `item_id`.
    EditOpened {
        /// Target item ID.
        item_id: String,
    },
    /// Underlying item list updated.
    ItemsChanged {
        /// Remaining completed count.
        completed_count: f64,
        /// Whether active/target `item_id` still exists.
        current_item_present: bool,
        /// Whether `return_item_id` still exists.
        return_item_present: bool,
    },
    /// Document write access changed.
    WriteAccessChanged {
        /// New `canWrite` state.
        can_write: bool,
    },
}

fn resume_or_browse_todo(item_id: Option<String>) -> TodoListViewState {
    match item_id {
        Some(id) => TodoListViewState::Editing { item_id: id },
        None => TodoListViewState::Browsing,
    }
}

/// Pure transition for [`TodoListViewState`]. Returns `(next, changed)`.
#[must_use]
pub fn transition_todo_list_view(
    state: TodoListViewState,
    event: TodoListViewEvent,
) -> (TodoListViewState, bool) {
    let interactive = matches!(
        state,
        TodoListViewState::Browsing | TodoListViewState::Editing { .. }
    );
    match event {
        TodoListViewEvent::WriteAccessChanged { can_write } => {
            if !can_write {
                if state == TodoListViewState::Locked {
                    (state, false)
                } else {
                    (TodoListViewState::Locked, true)
                }
            } else if state == TodoListViewState::Locked {
                (TodoListViewState::Browsing, true)
            } else {
                (state, false)
            }
        }
        TodoListViewEvent::EditOpened { item_id } => {
            if !interactive {
                return (state, false);
            }
            if matches!(&state, TodoListViewState::Editing { item_id: cur } if cur == &item_id) {
                (state, false)
            } else {
                (TodoListViewState::Editing { item_id }, true)
            }
        }
        TodoListViewEvent::EditClosed => {
            if matches!(state, TodoListViewState::Editing { .. }) {
                (TodoListViewState::Browsing, true)
            } else {
                (state, false)
            }
        }
        TodoListViewEvent::DeleteRequested { item_id } => {
            if !interactive {
                return (state, false);
            }
            let return_item_id = match state {
                TodoListViewState::Editing { item_id: cur } => Some(cur),
                _ => None,
            };
            (
                TodoListViewState::ConfirmingDelete {
                    item_id,
                    return_item_id,
                },
                true,
            )
        }
        TodoListViewEvent::ClearRequested { count } => {
            if !interactive || count <= 0.0 || count.is_nan() {
                return (state, false);
            }
            let return_item_id = match state {
                TodoListViewState::Editing { item_id: cur } => Some(cur),
                _ => None,
            };
            (TodoListViewState::ConfirmingClear { return_item_id }, true)
        }
        TodoListViewEvent::ConfirmationCancelled => match state {
            TodoListViewState::ConfirmingDelete { return_item_id, .. }
            | TodoListViewState::ConfirmingClear { return_item_id } => {
                (resume_or_browse_todo(return_item_id), true)
            }
            other => (other, false),
        },
        TodoListViewEvent::ConfirmationConfirmed {
            return_item_removed,
        } => match state {
            TodoListViewState::ConfirmingDelete {
                item_id,
                return_item_id,
            } => {
                let kept = return_item_id.filter(|ret| ret != &item_id && !return_item_removed);
                (resume_or_browse_todo(kept), true)
            }
            TodoListViewState::ConfirmingClear { return_item_id } => {
                let kept = return_item_id.filter(|_| !return_item_removed);
                (resume_or_browse_todo(kept), true)
            }
            other => (other, false),
        },
        TodoListViewEvent::ItemsChanged {
            completed_count,
            current_item_present,
            return_item_present,
        } => transition_todo_items_changed(
            state,
            completed_count,
            current_item_present,
            return_item_present,
        ),
    }
}

fn transition_todo_items_changed(
    state: TodoListViewState,
    completed_count: f64,
    current_item_present: bool,
    return_item_present: bool,
) -> (TodoListViewState, bool) {
    match state {
        TodoListViewState::ConfirmingClear { return_item_id } => {
            let kept = return_item_id.clone().filter(|_| return_item_present);
            if same_js_number(completed_count, 0.0) {
                return (resume_or_browse_todo(kept), true);
            }
            if kept == return_item_id {
                (TodoListViewState::ConfirmingClear { return_item_id }, false)
            } else {
                (
                    TodoListViewState::ConfirmingClear {
                        return_item_id: None,
                    },
                    true,
                )
            }
        }
        TodoListViewState::ConfirmingDelete {
            item_id,
            return_item_id,
        } => {
            let kept = return_item_id.clone().filter(|_| return_item_present);
            if !current_item_present {
                return (resume_or_browse_todo(kept), true);
            }
            if kept == return_item_id {
                (
                    TodoListViewState::ConfirmingDelete {
                        item_id,
                        return_item_id,
                    },
                    false,
                )
            } else {
                (
                    TodoListViewState::ConfirmingDelete {
                        item_id,
                        return_item_id: None,
                    },
                    true,
                )
            }
        }
        TodoListViewState::Editing { item_id } => {
            if current_item_present {
                (TodoListViewState::Editing { item_id }, false)
            } else {
                (TodoListViewState::Browsing, true)
            }
        }
        other => (other, false),
    }
}
