//! Pure state machine for [`super::org_read_model::reconcile_organization_read_model`].

use tearleads_client::repos::RepoError;

use crate::sync::SyncError;

pub(super) const MAX_STALE_RETRIES: usize = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum RecoveryBudget {
    Full,
    CursorResetUsed,
    BindingRecoveryUsed,
    Exhausted,
}

impl RecoveryBudget {
    const fn consume_cursor_reset(self) -> Option<Self> {
        match self {
            Self::Full => Some(Self::CursorResetUsed),
            Self::BindingRecoveryUsed => Some(Self::Exhausted),
            Self::CursorResetUsed | Self::Exhausted => None,
        }
    }

    const fn consume_binding_recovery(self) -> Option<Self> {
        match self {
            Self::Full => Some(Self::BindingRecoveryUsed),
            Self::CursorResetUsed => Some(Self::Exhausted),
            Self::BindingRecoveryUsed | Self::Exhausted => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct ReconcileState {
    pub(super) request_cursor: Option<String>,
    pub(super) expected_local_cursor: Option<String>,
    pub(super) recovery: RecoveryBudget,
    pub(super) stale_retries: usize,
    pub(super) pages_applied: usize,
}

pub(super) enum ReconcileEvent {
    InvalidCursor(SyncError),
    Stale {
        refreshed_cursor: Option<String>,
    },
    Applied {
        refreshed_cursor: Option<String>,
        next_cursor: String,
        has_more: bool,
    },
    BindingCorruption(RepoError),
}

pub(super) enum ReconcileStep {
    Continue(ReconcileState),
    PurgeAndContinue(ReconcileState),
    Complete { pages_applied: usize },
}

pub(super) fn transition_reconcile(
    state: ReconcileState,
    event: ReconcileEvent,
) -> Result<ReconcileStep, SyncError> {
    match event {
        ReconcileEvent::InvalidCursor(err) => {
            if state.request_cursor.is_none() {
                return Err(err);
            }
            let Some(next_recovery) = state.recovery.consume_cursor_reset() else {
                return Err(err);
            };
            Ok(ReconcileStep::Continue(ReconcileState {
                request_cursor: None,
                recovery: next_recovery,
                ..state
            }))
        }
        ReconcileEvent::Stale { refreshed_cursor } => {
            if state.stale_retries >= MAX_STALE_RETRIES {
                return Err(SyncError::Protocol(
                    "organization read-model cursor moved concurrently past retry budget"
                        .to_owned(),
                ));
            }
            Ok(ReconcileStep::Continue(ReconcileState {
                request_cursor: refreshed_cursor.clone(),
                expected_local_cursor: refreshed_cursor,
                stale_retries: state.stale_retries + 1,
                ..state
            }))
        }
        ReconcileEvent::Applied {
            refreshed_cursor,
            next_cursor,
            has_more,
        } => {
            let pages_applied = state.pages_applied + 1;
            if !has_more {
                return Ok(ReconcileStep::Complete { pages_applied });
            }
            Ok(ReconcileStep::Continue(ReconcileState {
                expected_local_cursor: refreshed_cursor.or_else(|| Some(next_cursor.clone())),
                request_cursor: Some(next_cursor),
                pages_applied,
                ..state
            }))
        }
        ReconcileEvent::BindingCorruption(err) => {
            let Some(next_recovery) = state.recovery.consume_binding_recovery() else {
                return Err(SyncError::Repo(err));
            };
            Ok(ReconcileStep::PurgeAndContinue(ReconcileState {
                request_cursor: None,
                expected_local_cursor: None,
                recovery: next_recovery,
                ..state
            }))
        }
    }
}
