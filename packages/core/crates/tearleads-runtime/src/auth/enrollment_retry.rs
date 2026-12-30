//! Explicit state machine that repeats an enrollment which a sign-in left open, for as long as
//! that session lasts.

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_user_device_enrollment,
};
use tearleads_engine::auth::device_enrollment::USER_DEVICE_STATE_CONFLICT_CODE;
use tearleads_engine::sync::mutations::{
    CODE_CARRIED_REKEY_STAGE_TARGET_MISMATCH, is_retryable_stage_status,
};

use crate::auth::commands_remote_auth_enroll::{OpenEnrollment, SignInEnrollment};
use crate::auth::commands_remote_auth_parse::AuthWorkflowSpec;
use crate::auth::session_renewal::{
    RenewalFailure, SessionEvent, response_code, started_workflow_id,
};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort, format_epoch_ms_iso};
use crate::remote::remote_tape::{
    RemoteTapeSpec, RemoteWorkflowOpState, RemoteWorkflowStart, TapeSlot,
};
use crate::session_state::InstalledBlobEncryption;
use crate::sync::sync_runtime::WasmSyncRuntime;

const FIRST_WAIT_MS: u64 = 5_000;
const MAX_WAIT_MS: u64 = 600_000;
/// The attempt from which a failure that is neither clearly temporary nor final ends the retries.
const MAX_UNCLEAR_ATTEMPTS: u32 = 3;

/// Closed state of the enrollment that a sign-in left open.
#[derive(Debug, Default)]
pub(crate) enum EnrollmentRetry {
    /// There is none.
    #[default]
    Idle,
    /// Send it again at `at_ms`.
    Waiting {
        enrollment: Box<OpenEnrollment>,
        attempt: u32,
        at_ms: u64,
    },
    Sending {
        enrollment: Box<OpenEnrollment>,
        attempt: u32,
        workflow_id: u64,
    },
}

/// Typed events transitioning [`EnrollmentRetry`].
#[derive(Debug)]
pub(crate) enum EnrollmentRetryEvent {
    /// A sign-in installed its session.
    SignedIn(SignInEnrollment),
    Started {
        workflow_id: u64,
    },
    Failed {
        failure: RenewalFailure,
        now_ms: u64,
    },
    /// The request was dropped before an answer.
    Interrupted,
    /// The network is back, or a person asked to sync now.
    RetryNow,
    /// The enrollment is done, or its session is gone.
    Ended,
}

fn wait_ms(attempt: u32) -> u64 {
    FIRST_WAIT_MS
        .saturating_mul(1_u64 << attempt.min(16))
        .min(MAX_WAIT_MS)
}

/// Pure transition; events that do not apply to `state` leave it unchanged.
pub(crate) fn transition_enrollment_retry(
    state: EnrollmentRetry,
    event: EnrollmentRetryEvent,
) -> EnrollmentRetry {
    let wait = |enrollment, attempt, at_ms| EnrollmentRetry::Waiting {
        enrollment,
        attempt,
        at_ms,
    };
    match (state, event) {
        (
            _,
            EnrollmentRetryEvent::SignedIn(SignInEnrollment::Open {
                enrollment, now_ms, ..
            }),
        ) => wait(enrollment, 0, now_ms.saturating_add(wait_ms(0))),
        (_, EnrollmentRetryEvent::SignedIn(_) | EnrollmentRetryEvent::Ended) => {
            EnrollmentRetry::Idle
        }
        (
            EnrollmentRetry::Waiting {
                enrollment,
                attempt,
                ..
            },
            EnrollmentRetryEvent::Started { workflow_id },
        ) => EnrollmentRetry::Sending {
            enrollment,
            attempt,
            workflow_id,
        },
        (
            EnrollmentRetry::Waiting {
                enrollment,
                attempt,
                ..
            }
            | EnrollmentRetry::Sending {
                enrollment,
                attempt,
                ..
            },
            EnrollmentRetryEvent::Failed { failure, now_ms },
        ) => {
            let next = attempt.saturating_add(1);
            let gives_up = match failure {
                RenewalFailure::Final => true,
                RenewalFailure::Unclear => next >= MAX_UNCLEAR_ATTEMPTS,
                RenewalFailure::Temporary => false,
            };
            if gives_up {
                EnrollmentRetry::Idle
            } else {
                wait(enrollment, next, now_ms.saturating_add(wait_ms(next)))
            }
        }
        (
            EnrollmentRetry::Sending {
                enrollment,
                attempt,
                ..
            },
            EnrollmentRetryEvent::Interrupted,
        )
        | (
            EnrollmentRetry::Waiting {
                enrollment,
                attempt,
                ..
            },
            EnrollmentRetryEvent::RetryNow,
        ) => wait(enrollment, attempt, 0),
        (unchanged, _) => unchanged,
    }
}

impl EnrollmentRetry {
    pub(crate) fn apply(&mut self, event: EnrollmentRetryEvent) {
        *self = transition_enrollment_retry(std::mem::take(self), event);
    }

    /// When the next try is due.
    #[cfg(test)]
    pub(crate) const fn due_at_ms(&self) -> Option<u64> {
        match self {
            Self::Waiting { at_ms, .. } => Some(*at_ms),
            _ => None,
        }
    }

    /// When the next try is due for `user_id`'s active session.
    pub(crate) fn due_at_ms_for(&self, user_id: Option<&str>) -> Option<u64> {
        match self {
            Self::Waiting {
                enrollment, at_ms, ..
            } if user_id == Some(enrollment.user_id.as_str()) => Some(*at_ms),
            _ => None,
        }
    }

    pub(crate) const fn in_flight_workflow_id(&self) -> Option<u64> {
        match self {
            Self::Sending { workflow_id, .. } => Some(*workflow_id),
            _ => None,
        }
    }

    /// Hands it to the runtime that takes over for `user_id`.
    pub(crate) fn handed_to(&mut self, user_id: &str) -> Self {
        self.apply(EnrollmentRetryEvent::Interrupted);
        match self {
            Self::Waiting { enrollment, .. } if enrollment.user_id == user_id => {
                std::mem::take(self)
            }
            _ => Self::Idle,
        }
    }
}

/// Shared HTTP status/code retry predicate for inline and background
/// personal-org rotation retries. Fails closed on `two_factor_*` `429`s,
/// `carried_rekey_stage_target_mismatch`, and non-stage `4xx` refusals.
pub(crate) fn is_retryable_rotation_http_status(status: u16, code: Option<&str>) -> bool {
    if is_retryable_stage_status(status, code) {
        return true;
    }
    match status {
        401 | 408 | 500..=599 => true,
        409 => code != Some(CODE_CARRIED_REKEY_STAGE_TARGET_MISMATCH),
        429 => !code.is_some_and(|c| c.starts_with("two_factor_")),
        _ => false,
    }
}

fn classify_rotation_status(status: u16, code: Option<&str>) -> RenewalFailure {
    if is_retryable_rotation_http_status(status, code) {
        RenewalFailure::Temporary
    } else if (400..=499).contains(&status) {
        RenewalFailure::Final
    } else {
        RenewalFailure::Unclear
    }
}

/// Classifies an HTTP response for background auth/rotation retries. Returns `None`
/// for non-captive-portal `2xx` responses so the caller can inspect the finished outcome.
pub(crate) fn classify_retry_http(
    response: &Result<HttpResponse, PortError>,
    retry_401_and_any_409: bool,
) -> Option<RenewalFailure> {
    let response = match response {
        Ok(response) => response,
        Err(PortError::Network(_)) => return Some(RenewalFailure::Temporary),
        Err(_) => return Some(RenewalFailure::Unclear),
    };
    if tearleads_engine::sync::error::is_captive_portal_http_response(response) {
        return Some(RenewalFailure::Temporary);
    }
    if (200..=299).contains(&response.status) {
        return None;
    }
    let code = response_code(response);
    if retry_401_and_any_409 {
        return Some(classify_rotation_status(response.status, code.as_deref()));
    }
    let is_temporary = matches!(response.status, 408 | 500..=599)
        || (response.status == 429
            && !code
                .as_deref()
                .is_some_and(|c| c.starts_with("two_factor_")))
        || (response.status == 409 && code.as_deref() == Some(USER_DEVICE_STATE_CONFLICT_CODE));
    Some(if is_temporary {
        RenewalFailure::Temporary
    } else if (400..=499).contains(&response.status) {
        RenewalFailure::Final
    } else {
        RenewalFailure::Unclear
    })
}

pub(crate) fn classify_retry_failure(
    http_failure: Option<RenewalFailure>,
    result: &Value,
    retry_preparation_pending: bool,
) -> RenewalFailure {
    let code = result.get("errorCode").and_then(Value::as_str);
    let status = result
        .get("status")
        .and_then(Value::as_u64)
        .and_then(|n| u16::try_from(n).ok());
    let msg = result.get("error").and_then(Value::as_str).unwrap_or("");
    // Classify structured rotation payloads (`status` or `errorCode`) ahead of
    // `http_failure`, because a trailing stage-abandon `DELETE` can overwrite it.
    if retry_preparation_pending && (status.is_some() || code.is_some()) {
        return match code {
            Some(
                "storage_busy"
                | "storage_full"
                | "preparation_exhausted"
                | "recipient_behind"
                | "network_error",
            ) => RenewalFailure::Temporary,
            Some("replay_diverged" | "replay_diverged_outcome_unknown") => RenewalFailure::Unclear,
            _ => status.map_or(RenewalFailure::Final, |s| classify_rotation_status(s, code)),
        };
    }
    http_failure.unwrap_or_else(|| {
        if matches!(code, Some("storage_busy" | "storage_full"))
            || msg.starts_with("storage busy:")
            || msg.starts_with("storage full:")
        {
            RenewalFailure::Temporary
        } else if msg.starts_with("remote workflow aborted") {
            RenewalFailure::Unclear
        } else {
            RenewalFailure::Final
        }
    })
}

fn classify_enrollment_http(response: &Result<HttpResponse, PortError>) -> Option<RenewalFailure> {
    classify_retry_http(response, false)
}

fn classify_enrollment_failure(
    http_failure: Option<RenewalFailure>,
    result: &Value,
) -> RenewalFailure {
    classify_retry_failure(http_failure, result, false)
}

impl WasmSyncRuntime {
    pub(crate) fn try_start_open_enrollment<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) {
        let EnrollmentRetry::Waiting {
            enrollment, at_ms, ..
        } = &self.enrollment_retry
        else {
            return;
        };
        let is_its_session = |id: &str| id == enrollment.user_id;
        if *at_ms > now_ms
            || !self
                .engine
                .session()
                .is_some_and(|session| is_its_session(&session.user_id))
        {
            return;
        }
        let mut storage = HostStoragePort::new(host);
        match get_user_device_enrollment(
            &mut storage,
            &self.engine.config().api_origin,
            &enrollment.user_id,
        ) {
            Ok(Some(row)) if row.status == DeviceEnrollmentStatus::Enrolled => {
                self.enrollment_retry.apply(EnrollmentRetryEvent::Ended);
                return;
            }
            Err(err) if crate::cmd_errors::is_deferrable_repo_err(&err) => {
                self.enrollment_retry.apply(EnrollmentRetryEvent::Failed {
                    failure: RenewalFailure::Temporary,
                    now_ms,
                });
                return;
            }
            Err(_) => {
                self.enrollment_retry.apply(EnrollmentRetryEvent::Ended);
                return;
            }
            // Note: `DeviceEnrollmentStatus::Removed` intentionally falls through to
            // `EnrollDevice { from_retry: true }` so the engine revokes the untied root
            // session via `POST /auth/logout` without re-enrolling the removed install.
            Ok(_) => {}
        }
        let spec = AuthWorkflowSpec::EnrollDevice(Box::new(
            crate::auth::commands_remote_auth_parse::EnrollDeviceSpec {
                user_id: enrollment.user_id.clone(),
                root_keys: enrollment.root_keys.clone(),
                label: None,
                descriptor: enrollment.descriptor.clone(),
                from_retry: true,
            },
        ));
        let policy = spec.operation().policy();
        // A refusal holds other work back for a moment, so that this gets its turn.
        if self.admit_foreground(policy, None, false, now_ms).is_err() {
            return;
        }
        let (start_effects, finished) = self.start_remote_tape(
            host,
            RemoteWorkflowStart {
                spec: RemoteTapeSpec::AuthWorkflow(Box::new(spec)),
                now_ms,
                now_iso: format_epoch_ms_iso(now_ms),
                claim_token_digest: None,
            },
            TapeSlot::Exclusive,
        );
        let started = started_workflow_id(&start_effects).filter(|_| finished.is_none());
        effects.extend(start_effects);
        if let Some(workflow_id) = started {
            self.enrollment_retry
                .apply(EnrollmentRetryEvent::Started { workflow_id });
        } else if let Some(result) = finished {
            self.finish_open_enrollment_result(&result, None, now_ms);
        } else {
            self.enrollment_retry.apply(EnrollmentRetryEvent::Failed {
                failure: RenewalFailure::Unclear,
                now_ms,
            });
        }
    }

    /// Advances a workflow by one answer. Returns its result once it ends if a
    /// caller waits for it, or when an engine-driven shared-org rotation run
    /// finishes (so `SyncStatus.last_workflow_result` remains observable to
    /// diagnostics and test harnesses such as `sharedRotationRuns.ts`).
    pub(crate) fn deliver_workflow<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        blob_encryption: Option<&InstalledBlobEncryption>,
        op: RemoteWorkflowOpState,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) -> Option<Value> {
        let workflow_id = Some(op.workflow_id());
        if self.session_renewal.in_flight_workflow_id() == workflow_id {
            self.deliver_session_renewal(host, blob_encryption, op, response, effects);
        } else if self.enrollment_retry.in_flight_workflow_id() == workflow_id {
            self.deliver_open_enrollment(host, blob_encryption, op, response, effects);
        } else if self.personal_org_rotation.in_flight_workflow_id() == workflow_id {
            self.deliver_personal_org_rotation(host, blob_encryption, op, response, effects);
        } else if self.shared_org_rotation.in_flight_workflow_id() == workflow_id {
            return self.deliver_shared_org_rotation(host, blob_encryption, op, response, effects);
        } else {
            return self.deliver_remote_workflow(host, blob_encryption, op, response, effects);
        }
        None
    }

    fn finish_open_enrollment_result(
        &mut self,
        result: &Value,
        http_failure: Option<RenewalFailure>,
        now_ms: u64,
    ) {
        if result.get("ok").and_then(Value::as_bool) == Some(true) {
            self.enrollment_retry.apply(EnrollmentRetryEvent::Ended);
            let outcome = result.get("data").and_then(|data| data.get("outcome"));
            if outcome.and_then(Value::as_str) == Some("removed") {
                if let Some(user_id) = self.engine.session().map(|s| s.user_id.clone()) {
                    self.stop_for_removed(&user_id);
                }
                self.session_renewal.apply(SessionEvent::Refused { now_ms });
                self.session_renewal.apply(SessionEvent::Failed {
                    failure: RenewalFailure::Final,
                    now_ms,
                });
            } else {
                self.personal_org_rotation.apply(
                    crate::org::personal_org_rotation_retry::PersonalOrgRotationEvent::LocalCheckWanted,
                );
                self.note_shared_org_rotation_wanted(None, now_ms);
            }
        } else {
            let failure = classify_enrollment_failure(http_failure, result);
            self.enrollment_retry
                .apply(EnrollmentRetryEvent::Failed { failure, now_ms });
        }
    }

    /// Advances the retry in flight by one answer.
    ///
    /// If it finds that the device was removed, its session is over. The page then signs in again,
    /// and hears of the removal.
    fn deliver_open_enrollment<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        blob_encryption: Option<&InstalledBlobEncryption>,
        op: RemoteWorkflowOpState,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) {
        let http_failure = classify_enrollment_http(&response);
        let Some(result) =
            self.deliver_remote_workflow(host, blob_encryption, op, response, effects)
        else {
            return;
        };
        self.finish_open_enrollment_result(&result, http_failure, host.now_ms());
    }

    /// Drops any in-flight retry workflow and ends further enrollment retries.
    pub(crate) fn end_enrollment_retry(&mut self) {
        if let Some(workflow_id) = self.enrollment_retry.in_flight_workflow_id() {
            self.driver.drop_remote_workflow(workflow_id);
        }
        self.enrollment_retry.apply(EnrollmentRetryEvent::Ended);
    }

    /// Drops the engine's own workflows, which no caller waits for.
    pub(crate) fn drop_own_workflows(&mut self) {
        let own = [
            self.session_renewal.in_flight_workflow_id(),
            self.enrollment_retry.in_flight_workflow_id(),
            self.personal_org_rotation.in_flight_workflow_id(),
            self.shared_org_rotation.in_flight_workflow_id(),
        ];
        for workflow_id in own.into_iter().flatten() {
            self.driver.drop_remote_workflow(workflow_id);
        }
    }
}

#[cfg(test)]
#[path = "tests_enrollment_retry.rs"]
mod tests;
