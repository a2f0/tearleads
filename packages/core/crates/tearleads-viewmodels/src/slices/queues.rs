//! Pure `SliceId::SyncQueues` state machines (`queueReadMachine.ts`,
//! `queueReadLoopMachine.ts`).

use crate::runtime::same_js_number;

/// State for `queueReadMachine.ts`.
#[derive(Debug, Clone, PartialEq)]
pub enum QueueReadState {
    /// Queue has not settled yet.
    Loading {
        /// Newest read tag.
        read: f64,
    },
    /// Queue read succeeded.
    Ready {
        /// Newest read tag.
        read: f64,
    },
    /// Queue read failed while retaining previous rows.
    Failed {
        /// Newest read tag.
        read: f64,
        /// Error message.
        message: String,
    },
}

/// Event for [`QueueReadState`].
#[derive(Debug, Clone, PartialEq)]
pub enum QueueReadEvent {
    /// A new read started with tag `read`.
    ReadStarted {
        /// Read tag.
        read: f64,
    },
    /// Read `read` finished with rows.
    ReadFinished {
        /// Read tag.
        read: f64,
    },
    /// Read `read` threw an error.
    ReadFailed {
        /// Read tag.
        read: f64,
        /// Error message.
        message: String,
    },
}

/// Where the JS wrapper obtains the `items` array for the next [`QueueReadState`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QueueItemsSource {
    /// No items array (state is `loading`).
    None,
    /// Preserve previous state's items (`NO_ITEMS` if previously `loading`).
    KeepState,
    /// Use `event.items`.
    UseEvent,
}

/// Pure transition for `queueReadMachine.ts`.
#[must_use]
pub fn transition_queue_read(
    state: QueueReadState,
    event: QueueReadEvent,
) -> (QueueReadState, QueueItemsSource, bool) {
    let current_read = match &state {
        QueueReadState::Loading { read }
        | QueueReadState::Ready { read }
        | QueueReadState::Failed { read, .. } => *read,
    };
    match event {
        QueueReadEvent::ReadStarted { read } => {
            if read > current_read {
                let (next, src) = match state {
                    QueueReadState::Loading { .. } => {
                        (QueueReadState::Loading { read }, QueueItemsSource::None)
                    }
                    QueueReadState::Ready { .. } => {
                        (QueueReadState::Ready { read }, QueueItemsSource::KeepState)
                    }
                    QueueReadState::Failed { message, .. } => (
                        QueueReadState::Failed { read, message },
                        QueueItemsSource::KeepState,
                    ),
                };
                (next, src, true)
            } else {
                (state, QueueItemsSource::KeepState, false)
            }
        }
        QueueReadEvent::ReadFinished { read } => {
            if same_js_number(read, current_read) {
                (
                    QueueReadState::Ready { read },
                    QueueItemsSource::UseEvent,
                    true,
                )
            } else {
                (state, QueueItemsSource::KeepState, false)
            }
        }
        QueueReadEvent::ReadFailed { read, message } => {
            if same_js_number(read, current_read) {
                let src = if matches!(state, QueueReadState::Loading { .. }) {
                    QueueItemsSource::None
                } else {
                    QueueItemsSource::KeepState
                };
                (QueueReadState::Failed { read, message }, src, true)
            } else {
                (state, QueueItemsSource::KeepState, false)
            }
        }
    }
}

/// Follow-up rerun urgency for `queueReadLoopMachine.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QueueReadLoopRerun {
    /// No follow-up read queued.
    None,
    /// Follow-up read after coalescing delay.
    Soon,
    /// Immediate follow-up read once current settles.
    Now,
}

/// State for `queueReadLoopMachine.ts`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum QueueReadLoopState {
    /// Nothing scheduled.
    Idle {
        /// Total reads started so far.
        reads: f64,
    },
    /// Coalescing timer armed.
    Waiting {
        /// Total reads started so far.
        reads: f64,
    },
    /// One read is in flight.
    Reading {
        /// Total reads started so far.
        reads: f64,
        /// Pending follow-up urgency.
        rerun: QueueReadLoopRerun,
    },
}

/// Event for [`QueueReadLoopState`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QueueReadLoopEvent {
    /// Change signal (`immediate == false`) or view open / Refresh (`immediate == true`).
    Requested {
        /// Whether to bypass coalescing delay.
        immediate: bool,
    },
    /// Coalescing delay elapsed.
    DelayElapsed,
    /// In-flight read settled.
    ReadSettled {
        /// Whether at least one view is still watching.
        watched: bool,
    },
    /// Last view stopped watching.
    Unwatched,
}

/// Pure transition for `queueReadLoopMachine.ts`.
#[must_use]
pub fn transition_queue_read_loop(
    state: QueueReadLoopState,
    event: QueueReadLoopEvent,
) -> (QueueReadLoopState, bool) {
    match event {
        QueueReadLoopEvent::Requested { immediate } => match state {
            QueueReadLoopState::Reading { reads, rerun } => {
                let next_rerun = if immediate || rerun == QueueReadLoopRerun::Now {
                    QueueReadLoopRerun::Now
                } else {
                    QueueReadLoopRerun::Soon
                };
                if next_rerun == rerun {
                    (state, false)
                } else {
                    (
                        QueueReadLoopState::Reading {
                            reads,
                            rerun: next_rerun,
                        },
                        true,
                    )
                }
            }
            QueueReadLoopState::Idle { reads } => {
                if immediate {
                    (
                        QueueReadLoopState::Reading {
                            reads: reads + 1.0,
                            rerun: QueueReadLoopRerun::None,
                        },
                        true,
                    )
                } else {
                    (QueueReadLoopState::Waiting { reads }, true)
                }
            }
            QueueReadLoopState::Waiting { reads } => {
                if immediate {
                    (
                        QueueReadLoopState::Reading {
                            reads: reads + 1.0,
                            rerun: QueueReadLoopRerun::None,
                        },
                        true,
                    )
                } else {
                    (state, false)
                }
            }
        },
        QueueReadLoopEvent::DelayElapsed => match state {
            QueueReadLoopState::Waiting { reads } => (
                QueueReadLoopState::Reading {
                    reads: reads + 1.0,
                    rerun: QueueReadLoopRerun::None,
                },
                true,
            ),
            other => (other, false),
        },
        QueueReadLoopEvent::ReadSettled { watched } => match state {
            QueueReadLoopState::Reading { reads, rerun } => {
                if !watched || rerun == QueueReadLoopRerun::None {
                    (QueueReadLoopState::Idle { reads }, true)
                } else if rerun == QueueReadLoopRerun::Now {
                    (
                        QueueReadLoopState::Reading {
                            reads: reads + 1.0,
                            rerun: QueueReadLoopRerun::None,
                        },
                        true,
                    )
                } else {
                    (QueueReadLoopState::Waiting { reads }, true)
                }
            }
            other => (other, false),
        },
        QueueReadLoopEvent::Unwatched => match state {
            QueueReadLoopState::Waiting { reads } => (QueueReadLoopState::Idle { reads }, true),
            QueueReadLoopState::Reading { reads, rerun } if rerun != QueueReadLoopRerun::None => (
                QueueReadLoopState::Reading {
                    reads,
                    rerun: QueueReadLoopRerun::None,
                },
                true,
            ),
            other => (other, false),
        },
    }
}
