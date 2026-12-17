//! How each foreground workflow shares the sync HTTP slots.
//!
//! Every remote operation declares one [`WorkflowExecutionPolicy`], which decides
//! whether it needs a slot, what it may run beside, and whether it needs a
//! session. The slot rules themselves live in [`super::http_slots`].
//!
//! Aligned with `formal/tla/document-sync/SyncHttpSlotConcurrency.tla` and
//! `formal/lean/Tearleads/Sync/WorkflowPolicy.lean`.

use super::http_slots::{HttpSlotClass, HttpSlotContext, HttpSlotRefusal, admit_http_slot};

/// How one foreground workflow may run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkflowExecutionPolicy {
    /// Never sends a request, so it runs at once whatever is in flight.
    LocalOnly,
    /// Reads, and tolerates other work between its requests.
    ForegroundConcurrent {
        /// Whether the workflow sends the session.
        requires_session: bool,
        /// Whether the workflow keeps what it read in local rows. An open
        /// local-intent replay must not see those rows change.
        stores_rows: bool,
    },
    /// Changes state, or replays its requests against local rows, and runs alone.
    ForegroundExclusive {
        /// Whether the workflow sends the session.
        requires_session: bool,
    },
    /// Signs out, which cancels whatever else is in flight.
    PreemptAll,
}

impl WorkflowExecutionPolicy {
    /// Whether the workflow needs an installed session.
    #[must_use]
    pub const fn requires_session(self) -> bool {
        match self {
            Self::LocalOnly => false,
            Self::ForegroundConcurrent {
                requires_session, ..
            }
            | Self::ForegroundExclusive { requires_session } => requires_session,
            Self::PreemptAll => true,
        }
    }

    /// Class of the workflow's requests, or `None` if it sends none.
    #[must_use]
    pub const fn slot_class(self) -> Option<HttpSlotClass> {
        match self {
            Self::LocalOnly => None,
            Self::ForegroundConcurrent { .. } => Some(HttpSlotClass::ForegroundConcurrent),
            Self::ForegroundExclusive { .. } => Some(HttpSlotClass::ForegroundExclusive),
            Self::PreemptAll => Some(HttpSlotClass::Logout),
        }
    }

    /// Name of the policy in the table shared with the client SDK.
    #[must_use]
    pub const fn wire_name(self) -> &'static str {
        match self {
            Self::LocalOnly => "local",
            Self::ForegroundConcurrent { .. } => "concurrent",
            Self::ForegroundExclusive { .. } => "exclusive",
            Self::PreemptAll => "preempt",
        }
    }
}

/// Decides whether a workflow may go on now. `sends_request` says whether it has
/// a request ready: a read that answers itself from local state needs no slot,
/// while an exclusive workflow asks for its slot before it touches anything.
///
/// # Errors
/// Returns the [`HttpSlotRefusal`] that keeps the workflow waiting.
pub const fn admit_workflow(
    context: &HttpSlotContext,
    policy: WorkflowExecutionPolicy,
    sends_request: bool,
) -> Result<(), HttpSlotRefusal> {
    match policy.slot_class() {
        None => Ok(()),
        Some(HttpSlotClass::ForegroundConcurrent) if !sends_request => Ok(()),
        Some(class) => admit_http_slot(context, class, policy.requires_session()),
    }
}

#[cfg(test)]
mod tests {
    use super::super::http_slots::{
        ExclusiveDrainState, HttpSlotOccupancy, MAX_FOREGROUND_CONCURRENT_HTTP, SessionGate,
    };
    use super::*;

    const READ: WorkflowExecutionPolicy = WorkflowExecutionPolicy::ForegroundConcurrent {
        requires_session: true,
        stores_rows: true,
    };
    const EXCLUSIVE: WorkflowExecutionPolicy = WorkflowExecutionPolicy::ForegroundExclusive {
        requires_session: true,
    };

    const fn busy(session: SessionGate) -> HttpSlotContext {
        HttpSlotContext {
            occupancy: HttpSlotOccupancy {
                intent_replays: 1,
                discoveries: 1,
                other_background: 0,
                foreground_concurrent: MAX_FOREGROUND_CONCURRENT_HTTP,
                exclusive: 1,
                read_model_busy: true,
            },
            drain: ExclusiveDrainState::Draining { deadline_ms: 10 },
            session,
            now_ms: 1,
        }
    }

    #[test]
    fn local_answers_and_sign_out_never_wait() {
        for session in [
            SessionGate::Usable,
            SessionGate::RenewalPending,
            SessionGate::SignInRequired,
        ] {
            let context = busy(session);
            for sends_request in [false, true] {
                for policy in [
                    WorkflowExecutionPolicy::LocalOnly,
                    WorkflowExecutionPolicy::PreemptAll,
                ] {
                    assert_eq!(admit_workflow(&context, policy, sends_request), Ok(()));
                }
                assert!(admit_workflow(&context, EXCLUSIVE, sends_request).is_err());
            }
            assert_eq!(admit_workflow(&context, READ, false), Ok(()));
            assert!(admit_workflow(&context, READ, true).is_err());
        }
    }
}
