//! Explicit state machine replacing an API session the server refused with
//! `401 session_refresh_required`: the engine pauses sync, signs in again with
//! the enrolled device key, and hands the new token to its hosts.

use std::fmt;

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_client::sync::http_slots::{HttpSlotClass, HttpSlotUse};
use tearleads_core::hash::sha256_bytes;
use zeroize::Zeroizing;

use crate::auth::commands_remote_auth_key::SignInOffer;
use crate::auth::commands_remote_auth_parse::AuthWorkflowSpec;
use crate::host_bridge::{EngineHostCallbacks, format_epoch_ms_iso};
use crate::remote::remote_tape::{
    RemoteTapeSpec, RemoteWorkflowOpState, RemoteWorkflowStart, TapeSlot,
};
use crate::session_state::InstalledBlobEncryption;
use crate::sync::sync_runtime::WasmSyncRuntime;

const SESSION_REFRESH_REQUIRED: &str = "session_refresh_required";
const BASE_BACKOFF_MS: u64 = 2_000;
const MAX_BACKOFF_MS: u64 = 60_000;
/// A refusal this soon after a renewal continues that renewal's backoff, so a
/// server that refuses every new session is not signed in to in a tight loop.
const REPEAT_WINDOW_MS: u64 = 60_000;
/// The attempt, counted with temporary failures, from which one that is neither
/// clearly temporary nor final goes to the host, such as a challenge that
/// expired between the two sign-in requests.
const MAX_UNCLEAR_ATTEMPTS: u32 = 3;

/// The engine's last completed renewal.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct CompletedRenewal {
    at_ms: u64,
    attempt: u32,
    workflow_id: u64,
}

impl CompletedRenewal {
    pub(crate) const fn new(at_ms: u64, attempt: u32, workflow_id: u64) -> Self {
        Self {
            at_ms,
            attempt,
            workflow_id,
        }
    }
}

/// Closed state of the installed session.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SessionStanding {
    /// Sync may use the session (or there is none yet).
    Usable {
        last_renewal: Option<CompletedRenewal>,
    },
    /// The server refused the session; sign in again at `at_ms`.
    Due { attempt: u32, at_ms: u64 },
    /// The replacement sign-in is in flight.
    Renewing { attempt: u32, workflow_id: u64 },
    /// The engine cannot sign in on its own; the host must.
    HostSignInRequired,
}

/// Why a renewal attempt ended without a session.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RenewalFailure {
    Temporary,
    Unclear,
    Final,
}

/// Typed events transitioning [`SessionStanding`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SessionEvent {
    /// The server refused a request sent under the installed session.
    Refused {
        now_ms: u64,
    },
    Started {
        workflow_id: u64,
    },
    Failed {
        failure: RenewalFailure,
        now_ms: u64,
    },
    /// The renewal's request was dropped before an answer (offline).
    Interrupted,
    /// The user requested an immediate retry (`syncNow`), dropping any wait.
    RetryNow,
    Renewed(CompletedRenewal),
    /// Another session was installed, or the runtime logged out.
    Replaced,
}

fn backoff_ms(attempt: u32) -> u64 {
    if attempt == 0 {
        return 0;
    }
    BASE_BACKOFF_MS
        .saturating_mul(1_u64 << attempt.saturating_sub(1).min(16))
        .min(MAX_BACKOFF_MS)
}

const fn due(attempt: u32, now_ms: u64, delay_ms: u64) -> SessionStanding {
    SessionStanding::Due {
        attempt,
        at_ms: now_ms.saturating_add(delay_ms),
    }
}

/// Pure transition; events that do not apply to `state` leave it unchanged.
pub(crate) fn transition_session_standing(
    state: SessionStanding,
    event: SessionEvent,
) -> SessionStanding {
    match (state, event) {
        (_, SessionEvent::Replaced) => SessionStanding::Usable { last_renewal: None },
        (_, SessionEvent::Renewed(renewal)) => SessionStanding::Usable {
            last_renewal: Some(renewal),
        },
        (SessionStanding::Usable { last_renewal }, SessionEvent::Refused { now_ms }) => {
            let attempt = last_renewal
                .filter(|last| now_ms.saturating_sub(last.at_ms) < REPEAT_WINDOW_MS)
                .map_or(0, |last| last.attempt.saturating_add(1));
            due(attempt, now_ms, backoff_ms(attempt))
        }
        (SessionStanding::Due { attempt, .. }, SessionEvent::Started { workflow_id }) => {
            SessionStanding::Renewing {
                attempt,
                workflow_id,
            }
        }
        (
            SessionStanding::Due { attempt, .. } | SessionStanding::Renewing { attempt, .. },
            SessionEvent::Failed { failure, now_ms },
        ) => {
            let next = attempt.saturating_add(1);
            match failure {
                RenewalFailure::Final => SessionStanding::HostSignInRequired,
                RenewalFailure::Unclear if next >= MAX_UNCLEAR_ATTEMPTS => {
                    SessionStanding::HostSignInRequired
                }
                RenewalFailure::Temporary | RenewalFailure::Unclear => {
                    due(next, now_ms, backoff_ms(next))
                }
            }
        }
        (SessionStanding::Renewing { attempt, .. }, SessionEvent::Interrupted) => {
            due(attempt, 0, 0)
        }
        (SessionStanding::Due { attempt, .. }, SessionEvent::RetryNow) => due(attempt, 0, 0),
        (unchanged, _) => unchanged,
    }
}

pub(crate) fn response_code(response: &HttpResponse) -> Option<String> {
    tearleads_engine::json_build::parse_json_slice(&response.body)
        .ok()?
        .get("code")?
        .as_str()
        .map(str::to_owned)
}

pub(crate) fn classify_renewal_failure(
    response: &Result<HttpResponse, PortError>,
) -> RenewalFailure {
    let response = match response {
        Ok(response) => response,
        Err(PortError::Network(_)) => return RenewalFailure::Temporary,
        // The host rejected the answer, as it would on every retry.
        Err(_) => return RenewalFailure::Unclear,
    };
    if tearleads_engine::sync::error::is_captive_portal_http_response(response) {
        return RenewalFailure::Temporary;
    }
    let second_factor =
        || response_code(response).is_some_and(|code| code.starts_with("two_factor_"));
    match response.status {
        403 | 404 => RenewalFailure::Final,
        401 | 429 if second_factor() => RenewalFailure::Final,
        408 | 429 | 500..=599 => RenewalFailure::Temporary,
        _ => RenewalFailure::Unclear,
    }
}

/// The ID of the workflow that began with `effects`, if it sent a request.
pub(crate) fn started_workflow_id(effects: &[HostEffect]) -> Option<u64> {
    effects.iter().find_map(|effect| match effect {
        HostEffect::SendHttp { request_id, .. } => Some(*request_id),
        _ => None,
    })
}

/// Session standing plus what a renewal needs beyond the enrolled device key.
pub(crate) struct SessionRenewal {
    standing: SessionStanding,
    /// Requests below this ID were sent under an earlier session.
    first_request_id: u64,
    /// User and trusted-device token of the last sign-in this engine ran. Without
    /// one, a two-factor account falls back to
    /// [`SessionStanding::HostSignInRequired`].
    trusted_device: Option<(String, Zeroizing<String>)>,
}

impl fmt::Debug for SessionRenewal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SessionRenewal")
            .field("standing", &self.standing)
            .field("first_request_id", &self.first_request_id)
            .finish_non_exhaustive()
    }
}

impl Default for SessionRenewal {
    fn default() -> Self {
        Self {
            standing: SessionStanding::Usable { last_renewal: None },
            first_request_id: 0,
            trusted_device: None,
        }
    }
}

impl SessionRenewal {
    pub(crate) fn apply(&mut self, event: SessionEvent) {
        self.standing = transition_session_standing(self.standing, event);
    }

    pub(crate) const fn allows_sync(&self) -> bool {
        matches!(self.standing, SessionStanding::Usable { .. })
    }

    /// Whether a renewal is due or in flight, so callers should wait for it.
    pub(crate) const fn is_pending(&self) -> bool {
        matches!(
            self.standing,
            SessionStanding::Due { .. } | SessionStanding::Renewing { .. }
        )
    }

    pub(crate) const fn standing(&self) -> SessionStanding {
        self.standing
    }

    /// When a due renewal should start.
    pub(crate) const fn due_at_ms(&self) -> Option<u64> {
        match self.standing {
            SessionStanding::Due { at_ms, .. } => Some(at_ms),
            _ => None,
        }
    }

    /// Workflow whose claimable result carries the engine's own new session.
    pub(crate) fn renewed_workflow_id(&self) -> Option<u64> {
        match self.standing {
            SessionStanding::Usable { last_renewal } => last_renewal.map(|r| r.workflow_id),
            _ => None,
        }
    }

    pub(crate) const fn in_flight_workflow_id(&self) -> Option<u64> {
        match self.standing {
            SessionStanding::Renewing { workflow_id, .. } => Some(workflow_id),
            _ => None,
        }
    }

    pub(crate) fn trust_device(&mut self, user_id: &str, token: Option<Zeroizing<String>>) {
        self.trusted_device = token.map(|token| (user_id.to_owned(), token));
    }

    pub(crate) fn trusted_device_for(&self, user_id: &str) -> Option<Zeroizing<String>> {
        let (trusted_user, token) = self.trusted_device.as_ref()?;
        (trusted_user == user_id).then(|| token.clone())
    }

    pub(crate) fn on_session_replaced(&mut self, first_request_id: u64) {
        self.first_request_id = first_request_id;
        self.apply(SessionEvent::Replaced);
    }
}

impl WasmSyncRuntime {
    /// Retires an in-flight renewal, the previous handover, and lane backoff
    /// earned under the replaced token.
    pub(crate) fn on_session_token_replaced(&mut self) {
        if let Some(workflow_id) = self.session_renewal.in_flight_workflow_id() {
            self.driver.drop_remote_workflow(workflow_id);
        }
        self.sensitive_workflow_results.clear_handover();
        self.session_renewal
            .on_session_replaced(self.driver.next_request_id());
        self.engine.scheduler_mut().clear_all_backoff();
        self.engine.realtime_mut().clear_reconnect_backoff();
    }

    /// Returns whether `response` is `401 session_refresh_required`, recording it
    /// unless the request was sent under a session that has since been replaced
    /// or signed out.
    pub(crate) fn note_session_refusal(
        &mut self,
        request_id: u64,
        response: &Result<HttpResponse, PortError>,
        now_ms: u64,
    ) -> bool {
        let refused = response.as_ref().is_ok_and(|response| {
            response.status == 401
                && response_code(response).as_deref() == Some(SESSION_REFRESH_REQUIRED)
        });
        if refused
            && self.engine.session().is_some()
            && request_id >= self.session_renewal.first_request_id
        {
            self.session_renewal.apply(SessionEvent::Refused { now_ms });
        }
        refused
    }

    pub(crate) fn try_start_session_renewal<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) {
        if self
            .session_renewal
            .due_at_ms()
            .is_none_or(|at_ms| at_ms > now_ms)
        {
            return;
        }
        let slot = HttpSlotUse {
            class: HttpSlotClass::SessionRenewal,
            read_model_organization: None,
        };
        if !self.admits(slot, now_ms) {
            return;
        }
        let Some(session) = self.engine.session() else {
            return;
        };
        // The replaced token proves that a host held this session.
        let claim_token_digest = sha256_bytes(session.token.as_bytes());
        let spec = RemoteTapeSpec::AuthWorkflow(Box::new(AuthWorkflowSpec::Login(Box::new(
            crate::auth::commands_remote_auth_parse::LoginSpec {
                offer: SignInOffer {
                    user_id: Some(session.user_id.clone()),
                    root_keys: None,
                    root_fingerprint: None,
                    add_device: false,
                    sign_in_only: false,
                    descriptor: None,
                },
                challenge_hex: None,
                two_factor: None,
                two_factor_device_token: self.session_renewal.trusted_device_for(&session.user_id),
                install_session: Some(true),
            },
        ))));
        let started = self.start_remote_tape(
            host,
            RemoteWorkflowStart {
                spec,
                now_ms,
                now_iso: format_epoch_ms_iso(now_ms),
                claim_token_digest: Some(claim_token_digest),
            },
            TapeSlot::SessionRenewal,
        );
        let event = match started {
            (start_effects, None) => {
                let workflow_id = started_workflow_id(&start_effects);
                effects.extend(start_effects);
                workflow_id.map_or(
                    SessionEvent::Failed {
                        failure: RenewalFailure::Unclear,
                        now_ms,
                    },
                    |workflow_id| SessionEvent::Started { workflow_id },
                )
            }
            // Refused before any request: no usable device enrollment here.
            (_, Some(_)) => SessionEvent::Failed {
                failure: RenewalFailure::Final,
                now_ms,
            },
        };
        self.session_renewal.apply(event);
    }

    /// Advances the in-flight renewal by one response.
    pub(crate) fn deliver_session_renewal<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        blob_encryption: Option<&InstalledBlobEncryption>,
        op: RemoteWorkflowOpState,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) {
        let SessionStanding::Renewing {
            attempt,
            workflow_id,
        } = self.session_renewal.standing
        else {
            return;
        };
        let failure = classify_renewal_failure(&response);
        let Some(result) =
            self.deliver_remote_workflow(host, blob_encryption, op, response, effects)
        else {
            return;
        };
        let now_ms = host.now_ms();
        if result.get("ok").and_then(Value::as_bool) != Some(true) {
            self.session_renewal
                .apply(SessionEvent::Failed { failure, now_ms });
            return;
        }
        self.sensitive_workflow_results
            .retain_for_handover(workflow_id);
        self.session_renewal
            .apply(SessionEvent::Renewed(CompletedRenewal::new(
                now_ms,
                attempt,
                workflow_id,
            )));
    }
}
