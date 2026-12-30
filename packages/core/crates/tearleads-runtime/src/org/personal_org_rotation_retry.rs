//! Explicit state machine that finishes personal-organization key rotation in
//! the background after a failed or unanswered device removal, on restart/reload,
//! or when a surviving enrolled install learns of a newer user key epoch.

use serde_json::Value;
use tearleads_client::ports::{HttpResponse, PortError};

use crate::auth::commands_remote_auth_removal::{OpenPersonalOrgRotation, RemovalRotationOutcome};
use crate::auth::enrollment_retry::{classify_retry_failure, classify_retry_http};
use crate::auth::session_renewal::RenewalFailure;

#[path = "personal_org_rotation_drive.rs"]
mod drive;

const FIRST_WAIT_MS: u64 = 5_000;
const UNANSWERED_FIRST_WAIT_MS: u64 = 2_000;
const MAX_WAIT_MS: u64 = 30 * 60_000;
/// Maximum time a routine startup/reconnect stale-key check waits for background
/// sync lanes to go quiet before claiming an exclusive slot.
pub(crate) const MAX_QUIET_WAIT_MS: u64 = 10_000;
/// The attempt from which a failure that is neither clearly temporary nor final ends retries.
const MAX_UNCLEAR_ATTEMPTS: u32 = 3;

#[derive(Debug)]
enum RotationPhase {
    /// No explicit retry in progress; routine local-SQLite stale-key check state
    /// lives inside `Idle` so it cannot coexist with `Waiting` or `Sending`.
    Idle { local_check: LocalCheckState },
    /// Send personal-org rotation again at `at_ms`.
    Waiting {
        target: Box<OpenPersonalOrgRotation>,
        attempt: u32,
        at_ms: u64,
    },
    /// Background personal-org rotation workflow `workflow_id` is in flight.
    Sending {
        target: Box<OpenPersonalOrgRotation>,
        attempt: u32,
        workflow_id: u64,
    },
}

impl Default for RotationPhase {
    fn default() -> Self {
        Self::Idle {
            local_check: LocalCheckState::Idle,
        }
    }
}

/// Whether a routine local-SQLite stale-key check should run once sync is active.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum LocalCheckState {
    #[default]
    Idle,
    /// Armed; stamps `due_since` on the first active pump.
    Pending,
    /// Waiting for background sync to become quiet (or until `due_since + MAX_QUIET_WAIT_MS`).
    WaitingQuiet { due_since: u64 },
}

/// Explicit state machine for engine-driven personal-organization key rotation.
#[derive(Debug)]
pub(crate) struct PersonalOrgRotationRetry {
    phase: RotationPhase,
    /// Last `(user_id, organization_id, key_epoch_count)` confirmed clean/rotated
    /// in this runtime lifetime, so reconnects do not re-check the same epoch.
    last_checked: Option<(String, String, usize)>,
}

impl Default for PersonalOrgRotationRetry {
    fn default() -> Self {
        Self {
            // Check local SQLite once on every fresh runtime start (restart/reload).
            phase: RotationPhase::Idle {
                local_check: LocalCheckState::Pending,
            },
            last_checked: None,
        }
    }
}

/// Typed events transitioning [`PersonalOrgRotationRetry`].
#[derive(Debug)]
pub(crate) enum PersonalOrgRotationEvent {
    /// Inline personal-org rotation of `RemoveDevice` ended.
    RemovalFinished(RemovalRotationOutcome),
    /// A `RemoveDevice` request ended without an answer while a marker was stored.
    UnansweredRemoval {
        target: Box<OpenPersonalOrgRotation>,
        now_ms: u64,
    },
    /// Local state may have changed (session installed, WS acknowledged, trust committed).
    LocalCheckWanted,
    /// First active pump observed a `Pending` local check at `now_ms`.
    StampLocalCheck { now_ms: u64 },
    /// A background personal-org rotation workflow started.
    Started {
        target: Box<OpenPersonalOrgRotation>,
        workflow_id: u64,
    },
    /// A check completed with no unanswered removal pending (`rotated` or `none`).
    Finished {
        user_id: String,
        organization_id: String,
        key_epoch_count: Option<usize>,
    },
    /// Local SQLite showed nothing to check.
    Skipped,
    /// The check failed or saw `status: "unanswered"`.
    Failed {
        failure: RenewalFailure,
        now_ms: u64,
    },
    /// The in-flight workflow was interrupted (offline, session renewal, handover).
    Interrupted,
    /// Network returned or user requested manual retry.
    RetryNow,
    /// Session ended or switched users.
    Ended,
}

fn wait_ms(attempt: u32) -> u64 {
    FIRST_WAIT_MS
        .saturating_mul(1_u64 << attempt.min(16))
        .min(MAX_WAIT_MS)
}

fn apply_removal_outcome(
    mut state: PersonalOrgRotationRetry,
    outcome: RemovalRotationOutcome,
) -> PersonalOrgRotationRetry {
    match outcome {
        RemovalRotationOutcome::Unchanged => state,
        RemovalRotationOutcome::NeedsLocalCheck => {
            if let RotationPhase::Idle { local_check } = &mut state.phase {
                *local_check = LocalCheckState::Pending;
            }
            state
        }
        RemovalRotationOutcome::Settled {
            user_id,
            organization_id,
            key_epoch_count,
        } => {
            state.phase = RotationPhase::Idle {
                local_check: LocalCheckState::Idle,
            };
            state.last_checked = Some((user_id, organization_id, key_epoch_count));
            state
        }
        RemovalRotationOutcome::Refused => {
            state.phase = RotationPhase::Idle {
                local_check: LocalCheckState::Idle,
            };
            state
        }
        RemovalRotationOutcome::Open { rotation, now_ms } => {
            state.phase = RotationPhase::Waiting {
                target: rotation,
                attempt: 0,
                at_ms: now_ms.saturating_add(wait_ms(0)),
            };
            state
        }
    }
}

fn apply_rotation_failure(
    mut state: PersonalOrgRotationRetry,
    failure: RenewalFailure,
    now_ms: u64,
) -> PersonalOrgRotationRetry {
    match std::mem::take(&mut state.phase) {
        RotationPhase::Waiting {
            target, attempt, ..
        }
        | RotationPhase::Sending {
            target, attempt, ..
        } => {
            let next = attempt.saturating_add(1);
            let gives_up = match failure {
                RenewalFailure::Final => true,
                RenewalFailure::Unclear => next >= MAX_UNCLEAR_ATTEMPTS,
                RenewalFailure::Temporary => false,
            };
            if !gives_up {
                state.phase = RotationPhase::Waiting {
                    target,
                    attempt: next,
                    at_ms: now_ms.saturating_add(wait_ms(next)),
                };
            }
        }
        idle @ RotationPhase::Idle { .. } => {
            state.phase = idle;
        }
    }
    state
}

/// Pure transition for [`PersonalOrgRotationRetry`].
pub(crate) fn transition_personal_org_rotation(
    mut state: PersonalOrgRotationRetry,
    event: PersonalOrgRotationEvent,
) -> PersonalOrgRotationRetry {
    match event {
        PersonalOrgRotationEvent::Ended => PersonalOrgRotationRetry::default(),
        PersonalOrgRotationEvent::RemovalFinished(outcome) => apply_removal_outcome(state, outcome),
        PersonalOrgRotationEvent::UnansweredRemoval { target, now_ms } => {
            state.phase = RotationPhase::Waiting {
                target,
                attempt: 0,
                at_ms: now_ms.saturating_add(UNANSWERED_FIRST_WAIT_MS),
            };
            state
        }
        PersonalOrgRotationEvent::LocalCheckWanted => {
            // Reset both `Idle` and stale `WaitingQuiet` (e.g. across a WS drop)
            // so the next acknowledgement re-stamps a fresh quiet-wait deadline.
            if let RotationPhase::Idle { local_check } = &mut state.phase {
                *local_check = LocalCheckState::Pending;
            }
            state
        }
        PersonalOrgRotationEvent::StampLocalCheck { now_ms } => {
            if let RotationPhase::Idle { local_check } = &mut state.phase
                && *local_check == LocalCheckState::Pending
            {
                *local_check = LocalCheckState::WaitingQuiet { due_since: now_ms };
            }
            state
        }
        PersonalOrgRotationEvent::Started {
            target,
            workflow_id,
        } => {
            let attempt = match state.phase {
                RotationPhase::Waiting { attempt, .. } => attempt,
                RotationPhase::Idle { .. } => 0,
                RotationPhase::Sending { .. } => return state,
            };
            state.phase = RotationPhase::Sending {
                target,
                attempt,
                workflow_id,
            };
            state
        }
        PersonalOrgRotationEvent::Finished {
            user_id,
            organization_id,
            key_epoch_count,
        } => {
            state.phase = RotationPhase::Idle {
                local_check: LocalCheckState::Idle,
            };
            if let Some(count) = key_epoch_count {
                state.last_checked = Some((user_id, organization_id, count));
            }
            state
        }
        PersonalOrgRotationEvent::Skipped => {
            if let RotationPhase::Idle { local_check } = &mut state.phase {
                *local_check = LocalCheckState::Idle;
            }
            state
        }
        PersonalOrgRotationEvent::Failed { failure, now_ms } => {
            apply_rotation_failure(state, failure, now_ms)
        }
        PersonalOrgRotationEvent::Interrupted => {
            if matches!(state.phase, RotationPhase::Sending { .. })
                && let RotationPhase::Sending {
                    target, attempt, ..
                } = std::mem::take(&mut state.phase)
            {
                state.phase = RotationPhase::Waiting {
                    target,
                    attempt,
                    at_ms: 0,
                };
            }
            state
        }
        PersonalOrgRotationEvent::RetryNow => {
            match &mut state.phase {
                RotationPhase::Waiting { at_ms, .. } => *at_ms = 0,
                RotationPhase::Idle { local_check } => *local_check = LocalCheckState::Pending,
                RotationPhase::Sending { .. } => {}
            }
            state
        }
    }
}

impl PersonalOrgRotationRetry {
    pub(crate) fn apply(&mut self, event: PersonalOrgRotationEvent) {
        let prev = std::mem::replace(
            self,
            Self {
                phase: RotationPhase::default(),
                last_checked: None,
            },
        );
        *self = transition_personal_org_rotation(prev, event);
    }

    pub(crate) const fn in_flight_workflow_id(&self) -> Option<u64> {
        match self.phase {
            RotationPhase::Sending { workflow_id, .. } => Some(workflow_id),
            _ => None,
        }
    }

    /// When a waiting retry or quiet-wait deadline is next due for `user_id`.
    pub(crate) fn due_at_ms_for(
        &self,
        user_id: Option<&str>,
        realtime_acknowledged: bool,
    ) -> Option<u64> {
        match &self.phase {
            RotationPhase::Waiting { target, at_ms, .. }
                if user_id == Some(target.user_id.as_str()) =>
            {
                Some(*at_ms)
            }
            RotationPhase::Idle {
                local_check: LocalCheckState::WaitingQuiet { due_since },
            } if user_id.is_some() && realtime_acknowledged => {
                Some(due_since.saturating_add(MAX_QUIET_WAIT_MS))
            }
            _ => None,
        }
    }

    #[cfg(test)]
    pub(crate) const fn waiting_at_ms(&self) -> Option<u64> {
        match self.phase {
            RotationPhase::Waiting { at_ms, .. } => Some(at_ms),
            _ => None,
        }
    }

    /// Hands retry state and `last_checked` to the runtime taking over for `user_id`.
    pub(crate) fn handed_to(&mut self, user_id: &str) -> Self {
        self.apply(PersonalOrgRotationEvent::Interrupted);
        let phase = match &self.phase {
            RotationPhase::Waiting { target, .. } if target.user_id == user_id => {
                std::mem::take(&mut self.phase)
            }
            _ => RotationPhase::Idle {
                local_check: LocalCheckState::Pending,
            },
        };
        let last_checked = self
            .last_checked
            .take()
            .filter(|(uid, _, _)| uid == user_id);
        Self {
            phase,
            last_checked,
        }
    }
}

fn classify_rotation_http(response: &Result<HttpResponse, PortError>) -> Option<RenewalFailure> {
    classify_retry_http(response, true)
}

fn classify_rotation_failure(
    http_failure: Option<RenewalFailure>,
    result: &Value,
) -> RenewalFailure {
    classify_retry_failure(http_failure, result, true)
}

#[cfg(test)]
#[path = "tests_personal_org_rotation_retry.rs"]
mod tests;
