//! Pure `SliceId::Explorer` and `SliceId::DocumentSession` directory state
//! machines (`explorerUploadItemMachine.ts`, `documentSummaryLoadMachine.ts`,
//! `documentSummaryDirectoryMachine.ts`).

use crate::runtime::same_js_number;

/// Lifecycle status for `explorerUploadItemMachine.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExplorerUploadStatus {
    /// Waiting behind earlier files.
    Queued,
    /// Ingesting into a local document.
    Importing,
    /// Stored locally and awaiting remote sync confirmation.
    Imported,
    /// Synced remotely.
    Uploaded,
    /// Deleted before upload confirmation.
    Removed,
    /// Import or selection failed.
    Failed,
    /// Cancelled before import finished.
    Cancelled,
}

/// Mutable lifecycle fields of one Explorer upload item.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExplorerUploadItemState {
    /// Lifecycle status.
    pub status: ExplorerUploadStatus,
    /// Failure message, if any.
    pub error: Option<String>,
    /// Assigned local document ID after import.
    pub local_id: Option<String>,
    /// Attachment storage keys after import.
    pub storage_keys: Vec<String>,
}

/// Event for [`ExplorerUploadItemState`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExplorerUploadItemEvent {
    /// Import began.
    ImportStarted,
    /// Local document created.
    Imported {
        /// Local document ID.
        local_id: String,
        /// Attachment storage keys.
        storage_keys: Vec<String>,
    },
    /// This file failed (may already be imported).
    FileFailed {
        /// Failure message.
        error: String,
    },
    /// Whole selection was refused before import.
    SelectionFailed {
        /// Failure message.
        error: String,
    },
    /// Cancelled before import.
    Cancelled,
    /// SDK confirmed remote sync completed.
    UploadConfirmed,
    /// Document disappeared before confirmation.
    DocumentMissing,
}

/// Pure transition for `explorerUploadItemMachine.ts`.
#[must_use]
pub fn transition_explorer_upload_item(
    mut state: ExplorerUploadItemState,
    event: ExplorerUploadItemEvent,
) -> (ExplorerUploadItemState, bool) {
    let outstanding = matches!(
        state.status,
        ExplorerUploadStatus::Queued | ExplorerUploadStatus::Importing
    );
    let unfinished = outstanding || state.status == ExplorerUploadStatus::Imported;
    match event {
        ExplorerUploadItemEvent::ImportStarted if state.status == ExplorerUploadStatus::Queued => {
            state.status = ExplorerUploadStatus::Importing;
            (state, true)
        }
        ExplorerUploadItemEvent::Imported {
            local_id,
            storage_keys,
        } if outstanding => {
            state.status = ExplorerUploadStatus::Imported;
            state.local_id = Some(local_id);
            state.storage_keys = storage_keys;
            (state, true)
        }
        ExplorerUploadItemEvent::FileFailed { error } if unfinished => {
            state.status = ExplorerUploadStatus::Failed;
            state.error = Some(error);
            (state, true)
        }
        ExplorerUploadItemEvent::SelectionFailed { error } if outstanding => {
            state.status = ExplorerUploadStatus::Failed;
            state.error = Some(error);
            (state, true)
        }
        ExplorerUploadItemEvent::Cancelled if outstanding => {
            state.status = ExplorerUploadStatus::Cancelled;
            state.error = None;
            (state, true)
        }
        ExplorerUploadItemEvent::UploadConfirmed
            if state.status == ExplorerUploadStatus::Imported =>
        {
            state.status = ExplorerUploadStatus::Uploaded;
            (state, true)
        }
        ExplorerUploadItemEvent::DocumentMissing
            if state.status == ExplorerUploadStatus::Imported =>
        {
            state.status = ExplorerUploadStatus::Removed;
            (state, true)
        }
        _ => (state, false),
    }
}

/// State for `documentSummaryLoadMachine.ts`.
#[derive(Debug, Clone, PartialEq)]
pub enum DocSummaryLoadState {
    /// Loader is in flight.
    Loading {
        /// Request tag.
        request: f64,
    },
    /// Summary is available (held in JS).
    Loaded,
    /// Loader answered with `null`.
    Missing {
        /// Request tag.
        request: f64,
    },
    /// Loader threw.
    Failed {
        /// Request tag.
        request: f64,
        /// Error message.
        message: String,
    },
}

/// Event for [`DocSummaryLoadState`].
#[derive(Debug, Clone, PartialEq)]
pub enum DocSummaryLoadEvent {
    /// Caller already holds the summary.
    Known {
        /// Whether `event.documentSummary === state.documentSummary`.
        same_summary: bool,
    },
    /// Loader started request `request`.
    LoadStarted {
        /// Request tag.
        request: f64,
    },
    /// Loader finished request `request`.
    LoadFinished {
        /// Request tag.
        request: f64,
        /// Whether a non-null summary was returned.
        has_summary: bool,
    },
    /// Loader threw for request `request`.
    LoadFailed {
        /// Request tag.
        request: f64,
        /// Error message.
        message: String,
    },
}

/// Pure transition for `documentSummaryLoadMachine.ts`.
/// Returns `(next_state, use_event_summary, changed)`.
#[must_use]
pub fn transition_document_summary_load(
    state: DocSummaryLoadState,
    event: DocSummaryLoadEvent,
) -> (DocSummaryLoadState, bool, bool) {
    let awaits = |req: f64| match state {
        DocSummaryLoadState::Loading { request } | DocSummaryLoadState::Missing { request } => {
            same_js_number(request, req)
        }
        _ => false,
    };
    match event {
        DocSummaryLoadEvent::Known { same_summary } => {
            if matches!(state, DocSummaryLoadState::Loaded) && same_summary {
                (state, false, false)
            } else {
                (DocSummaryLoadState::Loaded, true, true)
            }
        }
        DocSummaryLoadEvent::LoadStarted { request } => {
            if matches!(state, DocSummaryLoadState::Missing { .. }) {
                (DocSummaryLoadState::Missing { request }, false, true)
            } else {
                (DocSummaryLoadState::Loading { request }, false, true)
            }
        }
        DocSummaryLoadEvent::LoadFinished {
            request,
            has_summary,
        } => {
            if !awaits(request) {
                return (state, false, false);
            }
            if has_summary {
                (DocSummaryLoadState::Loaded, true, true)
            } else {
                (DocSummaryLoadState::Missing { request }, false, true)
            }
        }
        DocSummaryLoadEvent::LoadFailed { request, message } => {
            if awaits(request) {
                (
                    DocSummaryLoadState::Failed { request, message },
                    false,
                    true,
                )
            } else {
                (state, false, false)
            }
        }
    }
}

/// State for `documentSummaryDirectoryMachine.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DocSummaryDirStatus {
    /// No query in flight.
    Idle,
    /// One query in flight, no reload queued.
    Loading,
    /// One query in flight with one reload queued behind it.
    LoadingWithReload,
    /// Unsubscribed; ignores all events.
    Disposed,
}

/// Event for [`DocSummaryDirStatus`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DocSummaryDirEvent {
    /// `load()` requested.
    LoadRequested,
    /// Live write landed.
    Persisted,
    /// Loop started another pass.
    PassStarted,
    /// Loop exited.
    LoopFinished,
    /// Subscription disposed.
    Disposed,
}

/// Pure transition for `documentSummaryDirectoryMachine.ts`.
#[must_use]
pub const fn transition_document_summary_directory(
    state: DocSummaryDirStatus,
    event: DocSummaryDirEvent,
) -> (DocSummaryDirStatus, bool) {
    if matches!(state, DocSummaryDirStatus::Disposed) {
        return (state, false);
    }
    match event {
        DocSummaryDirEvent::LoadRequested => match state {
            DocSummaryDirStatus::Idle => (DocSummaryDirStatus::Loading, true),
            DocSummaryDirStatus::Loading => (DocSummaryDirStatus::LoadingWithReload, true),
            other => (other, false),
        },
        DocSummaryDirEvent::Persisted => match state {
            DocSummaryDirStatus::Loading => (DocSummaryDirStatus::LoadingWithReload, true),
            other => (other, false),
        },
        DocSummaryDirEvent::PassStarted => match state {
            DocSummaryDirStatus::LoadingWithReload => (DocSummaryDirStatus::Loading, true),
            other => (other, false),
        },
        DocSummaryDirEvent::LoopFinished => match state {
            DocSummaryDirStatus::Idle => (state, false),
            _ => (DocSummaryDirStatus::Idle, true),
        },
        DocSummaryDirEvent::Disposed => (DocSummaryDirStatus::Disposed, true),
    }
}
