//! Pure sans-I/O coordinator pairing `Search` and `Calendar`
//! [`DocumentIndexMachineState`] instances with nested retain/release
//! reference counting (`documentIndexes.ts`).

use super::document_index::{
    DocumentIndexEffect, DocumentIndexEvent, DocumentIndexMachineState, DocumentIndexPass,
    DocumentIndexSnapshot, READY_INDEX_PASS, REFRESH_INDEX_PASS, transition_document_index,
};

/// Identifies one of the two coordinated local document indexes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum DocumentIndexName {
    /// Hybrid FTS5 document + container search index.
    Search,
    /// Calendar items & source ledger index.
    Calendar,
}

/// Pass-result events reported back to [`DocumentIndexesCoordinator`].
/// Lifecycle control (`Start`, `Stop`, `Request`) is owned exclusively by
/// `retain`, `release`, `dispose`, `on_runtime_ready_changed`, and `request_refresh`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DocumentIndexPassOutcome {
    /// Incremental progress reported by an in-flight pass.
    Progress {
        /// Pass identifier that produced this update.
        pass_id: u64,
        /// Count of indexed documents so far.
        indexed_count: u64,
        /// Total indexable documents.
        total_count: u64,
    },
    /// Pass finished cleanly.
    Completed {
        /// Pass identifier that completed.
        pass_id: u64,
        /// Count of indexed documents after the pass.
        indexed_count: u64,
        /// Documents newly indexed during this pass.
        indexed_this_run: u64,
        /// Total indexable documents.
        total_count: u64,
    },
    /// Pass failed with a non-abort error.
    Failed {
        /// Pass identifier that failed.
        pass_id: u64,
        /// Human-readable error message.
        message: String,
    },
    /// Pass ended without a result (aborted or database closed).
    Abandoned {
        /// Pass identifier that was abandoned.
        pass_id: u64,
    },
}

impl From<DocumentIndexPassOutcome> for DocumentIndexEvent {
    fn from(outcome: DocumentIndexPassOutcome) -> Self {
        match outcome {
            DocumentIndexPassOutcome::Progress {
                pass_id,
                indexed_count,
                total_count,
            } => Self::Progress {
                pass_id,
                indexed_count,
                total_count,
            },
            DocumentIndexPassOutcome::Completed {
                pass_id,
                indexed_count,
                indexed_this_run,
                total_count,
            } => Self::Completed {
                pass_id,
                indexed_count,
                indexed_this_run,
                total_count,
            },
            DocumentIndexPassOutcome::Failed { pass_id, message } => {
                Self::Failed { pass_id, message }
            }
            DocumentIndexPassOutcome::Abandoned { pass_id } => Self::Abandoned { pass_id },
        }
    }
}

/// Combined snapshot across both local document indexes (`DocumentIndexesSnapshot`).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct DocumentIndexesSnapshot {
    /// Search index snapshot.
    pub search: DocumentIndexSnapshot,
    /// Calendar index snapshot.
    pub calendar: DocumentIndexSnapshot,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum CoordinatorLifecycle {
    #[default]
    Released,
    Retained {
        ref_count: usize,
        database_ready: bool,
    },
    Disposed,
}

/// Pure sans-I/O coordinator pairing `Search` and `Calendar`
/// [`DocumentIndexMachineState`] instances with nested retain/release
/// reference counting (`documentIndexes.ts`).
#[derive(Debug, Clone, Default)]
pub struct DocumentIndexesCoordinator {
    lifecycle: CoordinatorLifecycle,
    search: DocumentIndexMachineState,
    calendar: DocumentIndexMachineState,
}

impl DocumentIndexesCoordinator {
    /// Creates a released coordinator with both index machines stopped.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns the combined snapshot for both indexes.
    #[must_use]
    pub fn snapshot(&self) -> DocumentIndexesSnapshot {
        DocumentIndexesSnapshot {
            search: self.search.snapshot.clone(),
            calendar: self.calendar.snapshot.clone(),
        }
    }

    /// Retains the coordinator. The first retain starts both machines and, if
    /// `database_ready` is `true`, returns initial `READY_INDEX_PASS` work.
    pub fn retain(&mut self, database_ready: bool) -> Vec<(DocumentIndexName, DocumentIndexPass)> {
        match self.lifecycle {
            CoordinatorLifecycle::Disposed => Vec::new(),
            CoordinatorLifecycle::Retained {
                ref_count,
                database_ready: prev_ready,
            } => {
                self.lifecycle = CoordinatorLifecycle::Retained {
                    ref_count: ref_count.saturating_add(1),
                    database_ready: prev_ready,
                };
                Vec::new()
            }
            CoordinatorLifecycle::Released => {
                self.lifecycle = CoordinatorLifecycle::Retained {
                    ref_count: 1,
                    database_ready,
                };
                let _ = self.apply_both(&DocumentIndexEvent::Start);
                if database_ready {
                    self.apply_both(&DocumentIndexEvent::Request(READY_INDEX_PASS))
                } else {
                    Vec::new()
                }
            }
        }
    }

    /// Releases one retain count; when the count reaches zero, stops both
    /// machines cleanly.
    pub fn release(&mut self) {
        if let CoordinatorLifecycle::Retained {
            ref_count,
            database_ready,
        } = self.lifecycle
        {
            if ref_count > 1 {
                self.lifecycle = CoordinatorLifecycle::Retained {
                    ref_count: ref_count - 1,
                    database_ready,
                };
            } else {
                self.lifecycle = CoordinatorLifecycle::Released;
                let _ = self.apply_both(&DocumentIndexEvent::Stop);
            }
        }
    }

    /// Permanently disposes the coordinator and stops both machines.
    pub fn dispose(&mut self) {
        let was_retained = matches!(self.lifecycle, CoordinatorLifecycle::Retained { .. });
        self.lifecycle = CoordinatorLifecycle::Disposed;
        if was_retained {
            let _ = self.apply_both(&DocumentIndexEvent::Stop);
        }
    }

    /// Notifies a runtime readiness transition (e.g., database opened).
    pub fn on_runtime_ready_changed(
        &mut self,
        database_ready: bool,
    ) -> Vec<(DocumentIndexName, DocumentIndexPass)> {
        let CoordinatorLifecycle::Retained {
            ref_count,
            database_ready: was_ready,
        } = self.lifecycle
        else {
            return Vec::new();
        };
        self.lifecycle = CoordinatorLifecycle::Retained {
            ref_count,
            database_ready,
        };
        if database_ready && !was_ready {
            self.apply_both(&DocumentIndexEvent::Request(READY_INDEX_PASS))
        } else {
            Vec::new()
        }
    }

    /// Requests a refresh pass across both indexes (e.g., after a local save,
    /// deletion, or window focus).
    pub fn request_refresh(&mut self) -> Vec<(DocumentIndexName, DocumentIndexPass)> {
        match self.lifecycle {
            CoordinatorLifecycle::Retained {
                database_ready: true,
                ..
            } => self.apply_both(&DocumentIndexEvent::Request(REFRESH_INDEX_PASS)),
            _ => Vec::new(),
        }
    }

    /// Reports a pass outcome (`Progress`, `Completed`, `Failed`, or
    /// `Abandoned`) for one named index, returning any coalesced follow-up pass.
    pub fn report_outcome(
        &mut self,
        name: DocumentIndexName,
        outcome: DocumentIndexPassOutcome,
    ) -> Option<DocumentIndexPass> {
        self.dispatch_event(name, outcome.into())
    }

    fn dispatch_event(
        &mut self,
        name: DocumentIndexName,
        event: DocumentIndexEvent,
    ) -> Option<DocumentIndexPass> {
        let slot = match name {
            DocumentIndexName::Search => &mut self.search,
            DocumentIndexName::Calendar => &mut self.calendar,
        };
        let prev = std::mem::take(slot);
        let tr = transition_document_index(prev, event);
        *slot = tr.state;
        match tr.effect {
            DocumentIndexEffect::Begin(pass) => Some(pass),
            DocumentIndexEffect::None => None,
        }
    }

    fn apply_both(
        &mut self,
        event: &DocumentIndexEvent,
    ) -> Vec<(DocumentIndexName, DocumentIndexPass)> {
        let mut passes = Vec::new();
        for name in [DocumentIndexName::Search, DocumentIndexName::Calendar] {
            if let Some(pass) = self.dispatch_event(name, event.clone()) {
                passes.push((name, pass));
            }
        }
        passes
    }
}
