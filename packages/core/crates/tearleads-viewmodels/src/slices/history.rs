//! Pure `SliceId::DocumentHistory` state machines (`documentHistoryMachine.ts`,
//! `documentHistoryCopyMachine.ts`, `documentHistoryRestoreMachine.ts`).

use crate::runtime::same_js_number;

fn opt_same_js_number(left: Option<f64>, right: Option<f64>) -> bool {
    match (left, right) {
        (Some(a), Some(b)) => same_js_number(a, b),
        (None, None) => true,
        _ => false,
    }
}

/// Active history source for `documentHistoryMachine.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DocHistorySource {
    /// This device's local capture.
    Local,
    /// Replay built from signed server uploads.
    Signed,
}

/// State for `documentHistoryMachine.ts`.
#[derive(Debug, Clone, PartialEq)]
pub enum DocHistoryState {
    /// Reading durable history.
    Loading {
        /// Effect run tag.
        run: f64,
    },
    /// No durable history exists.
    Unavailable {
        /// Effect run tag.
        run: f64,
    },
    /// Opening or replaying failed.
    Failed {
        /// Effect run tag.
        run: f64,
        /// Error message.
        message: String,
    },
    /// Durable history is open and interactive.
    Ready {
        /// Effect run tag.
        run: f64,
        /// Active source (`Local` or `Signed`).
        source: DocHistorySource,
        /// Whether newer durable edits arrived after capture.
        newer_available: bool,
        /// Whether timeline playback is active.
        playing: bool,
        /// Selected stop index.
        selected_index: f64,
        /// Index of the stop currently rendered on screen, if any.
        shown_index: Option<f64>,
        /// Stop count of the active history.
        stops_len: u32,
        /// Stop count of the underlying local capture (used when `source == Signed`).
        local_stops_len: u32,
    },
}

/// Event for [`DocHistoryState`].
#[derive(Debug, Clone, PartialEq)]
pub enum DocHistoryEvent {
    /// Opening a history run started.
    OpenStarted {
        /// New run tag.
        run: f64,
    },
    /// Open completed with an optional history of `stops_len`.
    Opened {
        /// Run tag.
        run: f64,
        /// Whether a non-null history was returned.
        has_history: bool,
        /// Stop count of the returned history.
        stops_len: u32,
    },
    /// Open failed.
    OpenFailed {
        /// Run tag.
        run: f64,
        /// Error message.
        message: String,
    },
    /// User scrubbed directly to `index`.
    Seeked {
        /// Requested stop index (may be out of bounds or non-finite).
        index: f64,
    },
    /// User stepped by `delta` (`-1` or `1`).
    Stepped {
        /// Relative step delta.
        delta: i32,
    },
    /// User toggled playback.
    PlayToggled,
    /// Playback timer ticked.
    Tick,
    /// A stop finished replaying.
    Shown {
        /// Whether the stop came from the currently active history object.
        same_history: bool,
        /// Replayed stop index.
        shown_index: f64,
    },
    /// Replaying a stop failed.
    ReplayFailed {
        /// Whether the failure came from the currently active history object.
        same_history: bool,
        /// Failure message.
        message: String,
    },
    /// Newer durable edits were observed for `run`.
    NewerFound {
        /// Run tag.
        run: f64,
    },
    /// Switch to the signed replay (`stops_len` stops).
    SignedShown {
        /// Stop count of the signed replay.
        stops_len: u32,
    },
    /// Switch back to the local capture.
    LocalShown,
}

/// How the JS wrapper updates its `shown` stop reference.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DocHistoryShownAction {
    /// Leave `shown` untouched.
    Keep,
    /// Clear `shown` to `null`.
    Clear,
    /// Replace `shown` with `event.stop`.
    UseEvent,
}

/// How the JS wrapper updates its `history` / `local` handle references.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DocHistoryHandleAction {
    /// Leave `history` (and `local`) untouched.
    Keep,
    /// Replace `history` with `event.history`.
    UseEvent,
    /// Move current `history` to `local` and set `history = event.signed`.
    SwapToSigned,
    /// Move current `local` back to `history`.
    RestoreLocal,
}

/// Outcome of transitioning [`DocHistoryState`].
#[derive(Debug, Clone, PartialEq)]
pub struct DocHistoryTransition {
    /// Resulting state.
    pub state: DocHistoryState,
    /// Update rule for the JS `shown` stop reference.
    pub shown_action: DocHistoryShownAction,
    /// Update rule for the JS `history`/`local` handles.
    pub history_action: DocHistoryHandleAction,
    /// Whether the state reference changed.
    pub changed: bool,
}

fn history_unchanged(state: DocHistoryState) -> DocHistoryTransition {
    DocHistoryTransition {
        state,
        shown_action: DocHistoryShownAction::Keep,
        history_action: DocHistoryHandleAction::Keep,
        changed: false,
    }
}

fn history_changed(
    state: DocHistoryState,
    shown_action: DocHistoryShownAction,
    history_action: DocHistoryHandleAction,
) -> DocHistoryTransition {
    DocHistoryTransition {
        state,
        shown_action,
        history_action,
        changed: true,
    }
}

fn clamp_history_index(last: f64, current_selected: f64, index: f64) -> f64 {
    if !index.is_finite() {
        return current_selected;
    }
    // Avoid `f64::clamp`, whose panic formatter pulls `core::num::imp::flt2dec`
    // (~15 KB of float formatting code/tables) into the `wasm32` binary. Using
    // `<= 0.0` also normalizes `-0.0` (e.g. `(-0.4).round()`) to `+0.0`,
    // matching JavaScript's `Math.max(0, Math.round(index))`.
    let rounded = index.round();
    if rounded <= 0.0 {
        0.0
    } else if rounded >= last {
        last
    } else {
        rounded
    }
}

#[allow(clippy::too_many_lines)]
fn transition_ready_history(
    state: DocHistoryState,
    event: DocHistoryEvent,
) -> DocHistoryTransition {
    let DocHistoryState::Ready {
        run,
        source,
        newer_available,
        playing,
        selected_index,
        shown_index,
        stops_len,
        local_stops_len,
    } = state
    else {
        return history_unchanged(state);
    };
    let last = f64::from(stops_len.saturating_sub(1));
    let rebuild =
        |next_playing: bool, next_selected: f64, next_newer: bool| DocHistoryState::Ready {
            run,
            source,
            newer_available: next_newer,
            playing: next_playing,
            selected_index: next_selected,
            shown_index,
            stops_len,
            local_stops_len,
        };

    match event {
        DocHistoryEvent::Seeked { index } => {
            let next_idx = clamp_history_index(last, selected_index, index);
            if same_js_number(next_idx, selected_index) && !playing {
                return history_unchanged(rebuild(playing, selected_index, newer_available));
            }
            history_changed(
                rebuild(false, next_idx, newer_available),
                DocHistoryShownAction::Keep,
                DocHistoryHandleAction::Keep,
            )
        }
        DocHistoryEvent::Stepped { delta } => {
            let next_idx =
                clamp_history_index(last, selected_index, selected_index + f64::from(delta));
            if same_js_number(next_idx, selected_index) && !playing {
                return history_unchanged(rebuild(playing, selected_index, newer_available));
            }
            history_changed(
                rebuild(false, next_idx, newer_available),
                DocHistoryShownAction::Keep,
                DocHistoryHandleAction::Keep,
            )
        }
        DocHistoryEvent::PlayToggled => {
            if playing {
                return history_changed(
                    rebuild(false, selected_index, newer_available),
                    DocHistoryShownAction::Keep,
                    DocHistoryHandleAction::Keep,
                );
            }
            if same_js_number(last, 0.0) {
                return history_unchanged(rebuild(playing, selected_index, newer_available));
            }
            let next_idx = if same_js_number(selected_index, last) {
                0.0
            } else {
                selected_index
            };
            history_changed(
                rebuild(true, next_idx, newer_available),
                DocHistoryShownAction::Keep,
                DocHistoryHandleAction::Keep,
            )
        }
        DocHistoryEvent::Tick => {
            if !playing || !opt_same_js_number(shown_index, Some(selected_index)) {
                return history_unchanged(rebuild(playing, selected_index, newer_available));
            }
            let next_idx = selected_index + 1.0;
            let (next_playing, clamped) = if next_idx >= last {
                (false, last)
            } else {
                (true, next_idx)
            };
            history_changed(
                rebuild(next_playing, clamped, newer_available),
                DocHistoryShownAction::Keep,
                DocHistoryHandleAction::Keep,
            )
        }
        DocHistoryEvent::Shown {
            same_history,
            shown_index: ev_idx,
        } => {
            if same_history && same_js_number(ev_idx, selected_index) {
                history_changed(
                    DocHistoryState::Ready {
                        run,
                        source,
                        newer_available,
                        playing,
                        selected_index,
                        shown_index: Some(ev_idx),
                        stops_len,
                        local_stops_len,
                    },
                    DocHistoryShownAction::UseEvent,
                    DocHistoryHandleAction::Keep,
                )
            } else {
                history_unchanged(rebuild(playing, selected_index, newer_available))
            }
        }
        DocHistoryEvent::ReplayFailed {
            same_history,
            message,
        } => {
            if same_history {
                history_changed(
                    DocHistoryState::Failed { run, message },
                    DocHistoryShownAction::Keep,
                    DocHistoryHandleAction::Keep,
                )
            } else {
                history_unchanged(rebuild(playing, selected_index, newer_available))
            }
        }
        DocHistoryEvent::NewerFound { run: ev_run } => {
            if same_js_number(ev_run, run) && !newer_available {
                history_changed(
                    rebuild(playing, selected_index, true),
                    DocHistoryShownAction::Keep,
                    DocHistoryHandleAction::Keep,
                )
            } else {
                history_unchanged(rebuild(playing, selected_index, newer_available))
            }
        }
        DocHistoryEvent::SignedShown {
            stops_len: signed_len,
        } => {
            if source == DocHistorySource::Local && signed_len > 0 {
                history_changed(
                    DocHistoryState::Ready {
                        run,
                        source: DocHistorySource::Signed,
                        newer_available,
                        playing: false,
                        selected_index: f64::from(signed_len.saturating_sub(1)),
                        shown_index: None,
                        stops_len: signed_len,
                        local_stops_len: stops_len,
                    },
                    DocHistoryShownAction::Clear,
                    DocHistoryHandleAction::SwapToSigned,
                )
            } else {
                history_unchanged(rebuild(playing, selected_index, newer_available))
            }
        }
        DocHistoryEvent::LocalShown => {
            if source == DocHistorySource::Signed {
                history_changed(
                    DocHistoryState::Ready {
                        run,
                        source: DocHistorySource::Local,
                        newer_available,
                        playing: false,
                        selected_index: f64::from(local_stops_len.saturating_sub(1)),
                        shown_index: None,
                        stops_len: local_stops_len,
                        local_stops_len: 0,
                    },
                    DocHistoryShownAction::Clear,
                    DocHistoryHandleAction::RestoreLocal,
                )
            } else {
                history_unchanged(rebuild(playing, selected_index, newer_available))
            }
        }
        DocHistoryEvent::OpenStarted { .. }
        | DocHistoryEvent::Opened { .. }
        | DocHistoryEvent::OpenFailed { .. } => {
            history_unchanged(rebuild(playing, selected_index, newer_available))
        }
    }
}

/// Pure transition for `documentHistoryMachine.ts`.
#[must_use]
pub fn transition_document_history(
    state: DocHistoryState,
    event: DocHistoryEvent,
) -> DocHistoryTransition {
    if let DocHistoryEvent::OpenStarted { run } = event {
        return history_changed(
            DocHistoryState::Loading { run },
            DocHistoryShownAction::Keep,
            DocHistoryHandleAction::Keep,
        );
    }
    if matches!(state, DocHistoryState::Ready { .. }) {
        return transition_ready_history(state, event);
    }
    let DocHistoryState::Loading { run } = state else {
        return history_unchanged(state);
    };
    match event {
        DocHistoryEvent::OpenFailed {
            run: ev_run,
            message,
        } if same_js_number(ev_run, run) => history_changed(
            DocHistoryState::Failed { run, message },
            DocHistoryShownAction::Keep,
            DocHistoryHandleAction::Keep,
        ),
        DocHistoryEvent::Opened {
            run: ev_run,
            has_history,
            stops_len,
        } if same_js_number(ev_run, run) => {
            if !has_history || stops_len == 0 {
                return history_changed(
                    DocHistoryState::Unavailable { run },
                    DocHistoryShownAction::Keep,
                    DocHistoryHandleAction::Keep,
                );
            }
            history_changed(
                DocHistoryState::Ready {
                    run,
                    source: DocHistorySource::Local,
                    newer_available: false,
                    playing: false,
                    selected_index: f64::from(stops_len.saturating_sub(1)),
                    shown_index: None,
                    stops_len,
                    local_stops_len: 0,
                },
                DocHistoryShownAction::Clear,
                DocHistoryHandleAction::UseEvent,
            )
        }
        _ => history_unchanged(DocHistoryState::Loading { run }),
    }
}

#[cfg(test)]
mod tests {
    use super::clamp_history_index;

    #[test]
    fn clamp_history_index_handles_bounds_negative_zero_and_non_finite() {
        assert_eq!(
            clamp_history_index(5.0, 2.0, f64::NAN).to_bits(),
            2.0_f64.to_bits()
        );
        assert_eq!(
            clamp_history_index(5.0, 2.0, f64::INFINITY).to_bits(),
            2.0_f64.to_bits()
        );
        assert_eq!(
            clamp_history_index(5.0, 2.0, -0.4).to_bits(),
            0.0_f64.to_bits()
        );
        assert_eq!(
            clamp_history_index(5.0, 2.0, -3.0).to_bits(),
            0.0_f64.to_bits()
        );
        assert_eq!(
            clamp_history_index(5.0, 2.0, 9.0).to_bits(),
            5.0_f64.to_bits()
        );
        assert_eq!(
            clamp_history_index(5.0, 2.0, 2.6).to_bits(),
            3.0_f64.to_bits()
        );
    }
}
