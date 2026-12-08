//! Pure `SliceId::DocumentHistory` copy and restore state machines
//! (`documentHistoryCopyMachine.ts`, `documentHistoryRestoreMachine.ts`).

use crate::runtime::same_js_number;

fn opt_same_js_number(left: Option<f64>, right: Option<f64>) -> bool {
    match (left, right) {
        (Some(a), Some(b)) => same_js_number(a, b),
        (None, None) => true,
        _ => false,
    }
}

/// State for `documentHistoryCopyMachine.ts`.
#[derive(Debug, Clone, PartialEq)]
pub enum DocHistoryCopyState {
    /// Nothing asked.
    Idle,
    /// Waiting for user confirmation on stop `index`.
    Confirming {
        /// Stop index.
        index: f64,
        /// Displayed version timestamp, if known.
        version_time: Option<String>,
    },
    /// Copy write is in flight.
    Saving {
        /// Stop currently shown, or `None` while reloading.
        index: Option<f64>,
        /// Request run tag.
        run: f64,
    },
    /// Copy created (JS holds the created `DocumentSummary`).
    Saved {
        /// Stop where the outcome is reported, or `None` until one appears.
        index: Option<f64>,
    },
    /// Copy refused or failed.
    Refused {
        /// Stop where the refusal is reported, or `None` until one appears.
        index: Option<f64>,
    },
}

/// Event for [`DocHistoryCopyState`].
#[derive(Debug, Clone, PartialEq)]
pub enum DocHistoryCopyEvent {
    /// User asked to copy stop `index`.
    Requested {
        /// Stop index.
        index: f64,
        /// Displayed version timestamp, if known.
        version_time: Option<String>,
    },
    /// User cancelled confirmation.
    Cancelled,
    /// User confirmed copy with run tag `run`.
    Confirmed {
        /// Request run tag.
        run: f64,
    },
    /// Copy request settled.
    Finished {
        /// Request run tag.
        run: f64,
        /// Whether a non-null `DocumentSummary` was created.
        has_copy: bool,
    },
    /// The stop shown on screen changed (or disappeared when `None`).
    StopShown {
        /// Shown stop index, or `None`.
        index: Option<f64>,
    },
    /// Copy is no longer offered for the shown version.
    Withdrawn,
    /// Database or account scope changed.
    ScopeChanged,
}

fn transition_settled_copy_stop_shown(
    state: DocHistoryCopyState,
    ev_idx: Option<f64>,
) -> (DocHistoryCopyState, bool, bool) {
    let Some(next_idx) = ev_idx else {
        return (state, false, false);
    };
    match state {
        DocHistoryCopyState::Idle => (DocHistoryCopyState::Idle, false, false),
        DocHistoryCopyState::Confirming {
            index,
            version_time,
        } => {
            if same_js_number(index, next_idx) {
                (
                    DocHistoryCopyState::Confirming {
                        index,
                        version_time,
                    },
                    false,
                    false,
                )
            } else {
                (DocHistoryCopyState::Idle, false, true)
            }
        }
        DocHistoryCopyState::Saved { index } => {
            if opt_same_js_number(index, Some(next_idx)) {
                (DocHistoryCopyState::Saved { index }, false, false)
            } else if index.is_none() {
                (
                    DocHistoryCopyState::Saved {
                        index: Some(next_idx),
                    },
                    false,
                    true,
                )
            } else {
                (DocHistoryCopyState::Idle, false, true)
            }
        }
        DocHistoryCopyState::Refused { index } => {
            if opt_same_js_number(index, Some(next_idx)) {
                (DocHistoryCopyState::Refused { index }, false, false)
            } else if index.is_none() {
                (
                    DocHistoryCopyState::Refused {
                        index: Some(next_idx),
                    },
                    false,
                    true,
                )
            } else {
                (DocHistoryCopyState::Idle, false, true)
            }
        }
        DocHistoryCopyState::Saving { .. } => (state, false, false),
    }
}

/// Pure transition for `documentHistoryCopyMachine.ts`.
/// Returns `(next_state, use_event_copy, changed)`.
#[must_use]
pub fn transition_document_history_copy(
    state: DocHistoryCopyState,
    event: DocHistoryCopyEvent,
) -> (DocHistoryCopyState, bool, bool) {
    if matches!(event, DocHistoryCopyEvent::ScopeChanged) {
        return if matches!(state, DocHistoryCopyState::Idle) {
            (state, false, false)
        } else {
            (DocHistoryCopyState::Idle, false, true)
        };
    }
    if let DocHistoryCopyState::Saving { index, run } = state {
        return match event {
            DocHistoryCopyEvent::StopShown { index: ev_idx } => {
                if opt_same_js_number(ev_idx, index) {
                    (DocHistoryCopyState::Saving { index, run }, false, false)
                } else {
                    (
                        DocHistoryCopyState::Saving { index: ev_idx, run },
                        false,
                        true,
                    )
                }
            }
            DocHistoryCopyEvent::Finished {
                run: ev_run,
                has_copy,
            } if same_js_number(ev_run, run) => {
                if has_copy {
                    (DocHistoryCopyState::Saved { index }, true, true)
                } else {
                    (DocHistoryCopyState::Refused { index }, false, true)
                }
            }
            _ => (DocHistoryCopyState::Saving { index, run }, false, false),
        };
    }
    match event {
        DocHistoryCopyEvent::Requested {
            index,
            version_time,
        } => (
            DocHistoryCopyState::Confirming {
                index,
                version_time,
            },
            false,
            true,
        ),
        DocHistoryCopyEvent::Cancelled => match state {
            DocHistoryCopyState::Confirming { .. } => (DocHistoryCopyState::Idle, false, true),
            other => (other, false, false),
        },
        DocHistoryCopyEvent::StopShown { index: ev_idx } => {
            transition_settled_copy_stop_shown(state, ev_idx)
        }
        DocHistoryCopyEvent::Confirmed { run } => match state {
            DocHistoryCopyState::Confirming { index, .. } => (
                DocHistoryCopyState::Saving {
                    index: Some(index),
                    run,
                },
                false,
                true,
            ),
            other => (other, false, false),
        },
        DocHistoryCopyEvent::Withdrawn => match state {
            DocHistoryCopyState::Confirming { index, .. } => (
                DocHistoryCopyState::Refused { index: Some(index) },
                false,
                true,
            ),
            other => (other, false, false),
        },
        DocHistoryCopyEvent::Finished { .. } | DocHistoryCopyEvent::ScopeChanged => {
            (state, false, false)
        }
    }
}

/// State for `documentHistoryRestoreMachine.ts`.
#[derive(Debug, Clone, PartialEq)]
pub enum DocHistoryRestoreState {
    /// Nothing asked.
    Idle,
    /// Waiting for confirmation on stop `index`.
    Confirming {
        /// Stop index.
        index: f64,
        /// Version timestamp, if known.
        version_time: Option<String>,
    },
    /// Restore write is in flight.
    Restoring {
        /// Stop index.
        index: f64,
        /// Request run tag.
        run: f64,
    },
    /// Last restore was refused.
    Refused,
    /// Text/fields restored, but `failed_count` missing attachments could not be recovered.
    AttachmentsPartial {
        /// Number of unrecovered attachments.
        failed_count: f64,
    },
}

/// Event for [`DocHistoryRestoreState`].
#[derive(Debug, Clone, PartialEq)]
pub enum DocHistoryRestoreEvent {
    /// User asked to restore stop `index`.
    Requested {
        /// Stop index.
        index: f64,
        /// Version timestamp, if known.
        version_time: Option<String>,
    },
    /// User cancelled confirmation or dismissed refusal.
    Cancelled,
    /// User confirmed restore with run tag `run`.
    Confirmed {
        /// Request run tag.
        run: f64,
    },
    /// Restore request settled.
    Finished {
        /// Request run tag.
        run: f64,
        /// Whether text/fields persisted.
        restored: bool,
        /// Optional count of unrecovered attachments.
        failed_attachments: Option<f64>,
    },
    /// User moved to another stop.
    StopChanged,
}

/// Pure transition for `documentHistoryRestoreMachine.ts`.
#[must_use]
pub fn transition_document_history_restore(
    state: DocHistoryRestoreState,
    event: DocHistoryRestoreEvent,
) -> (DocHistoryRestoreState, bool) {
    if let DocHistoryRestoreState::Restoring { index, run } = state {
        return match event {
            DocHistoryRestoreEvent::Finished {
                run: ev_run,
                restored,
                failed_attachments,
            } if same_js_number(ev_run, run) => {
                if !restored {
                    (DocHistoryRestoreState::Refused, true)
                } else if let Some(count) = failed_attachments.filter(|c| *c > 0.0) {
                    (
                        DocHistoryRestoreState::AttachmentsPartial {
                            failed_count: count,
                        },
                        true,
                    )
                } else {
                    (DocHistoryRestoreState::Idle, true)
                }
            }
            _ => (DocHistoryRestoreState::Restoring { index, run }, false),
        };
    }
    match event {
        DocHistoryRestoreEvent::Requested {
            index,
            version_time,
        } => (
            DocHistoryRestoreState::Confirming {
                index,
                version_time,
            },
            true,
        ),
        DocHistoryRestoreEvent::Cancelled | DocHistoryRestoreEvent::StopChanged => {
            if matches!(state, DocHistoryRestoreState::Idle) {
                (state, false)
            } else {
                (DocHistoryRestoreState::Idle, true)
            }
        }
        DocHistoryRestoreEvent::Confirmed { run } => match state {
            DocHistoryRestoreState::Confirming { index, .. } => {
                (DocHistoryRestoreState::Restoring { index, run }, true)
            }
            other => (other, false),
        },
        DocHistoryRestoreEvent::Finished { .. } => (state, false),
    }
}
