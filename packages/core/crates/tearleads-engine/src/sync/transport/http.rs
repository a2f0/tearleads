//! Target-neutral HTTP transport over [`HttpPort`] + [`ClockPort`] handling
//! canonical API origin binding, Bearer session tokens, actor-bound session
//! renewal (`SessionRetryIdentity.tla`), `X-Tearleads-Api-Version` tracking,
//! `202 principal_history_preparation_pending` retry loops, and structured
//! error decoding.

use std::sync::Arc;

use serde_json::Value;
use tearleads_client::ports::{
    ClockPort, HttpHeader, HttpMethod, HttpPort, HttpRequest, HttpResponse,
};
use tearleads_core::transparency::TransparencyTrustManifest;

use crate::transparency::VerifiedTransparencyCoordsCache;

use crate::sync::SyncError;
pub use crate::sync::transport::error::find_header;
use crate::sync::transport::error::{classify_http_error, parse_json_response_body};
use crate::sync::transport::http_preparation::{is_prep_pending, prep_retry_delay_ms};
pub use crate::sync::transport::http_session::{LoginWsTicket, SessionContext};
pub use crate::sync::transport::origin::canonical_auth_origin;
use crate::sync::trust::people_with_newer_keys::SpentOnKeys;
use json_body::parse_json_body;

#[path = "http_transparency.rs"]
mod http_transparency;
// sync/mod.rs has no line left.
#[path = "json_body.rs"]
pub(in crate::sync) mod json_body;

/// Response header naming the live server API protocol version.
pub const API_VERSION_HEADER: &str = "x-tearleads-api-version";

/// Default maximum attempts when the server returns `202 principal_history_preparation_pending`.
pub const DEFAULT_MAX_PREPARATION_ATTEMPTS: u32 = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PrepAttemptState {
    Initial,
    AfterPreparation { attempt: u32 },
}

impl PrepAttemptState {
    const fn attempt(self) -> u32 {
        match self {
            Self::Initial => 1,
            Self::AfterPreparation { attempt } => attempt,
        }
    }

    const fn saw_preparation(self) -> bool {
        matches!(self, Self::AfterPreparation { .. })
    }
}

/// Target-neutral HTTP transport client over [`HttpPort`] and [`ClockPort`].
pub struct SyncHttpClient<'a, H: HttpPort + ?Sized, K: ClockPort + ?Sized> {
    pub(super) api_origin: String,
    http: &'a mut H,
    clock: &'a K,
    session: Option<SessionContext>,
    pub(super) last_api_version: Option<u64>,
    requests_sent: usize,
    /// What the write that this client was made for has sent for the keys of its folders.
    pub(in crate::sync) spent_on_keys: SpentOnKeys,
    pub(super) max_preparation_attempts: u32,
    preparation_wait: Option<Box<dyn FnMut(u64)>>,
    pub(super) transparency_manifest: Option<Arc<TransparencyTrustManifest>>,
    pub(super) transparency_coords: VerifiedTransparencyCoordsCache,
}

impl<'a, H: HttpPort + ?Sized, K: ClockPort + ?Sized> SyncHttpClient<'a, H, K> {
    /// Constructs a client bound to canonical `api_origin`.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] when `api_origin` is not a valid HTTP(S) URL.
    pub fn new(api_origin: &str, http: &'a mut H, clock: &'a K) -> Result<Self, SyncError> {
        Ok(Self {
            api_origin: canonical_auth_origin(api_origin)?,
            http,
            clock,
            session: None,
            last_api_version: None,
            requests_sent: 0,
            spent_on_keys: SpentOnKeys::default(),
            max_preparation_attempts: DEFAULT_MAX_PREPARATION_ATTEMPTS,
            preparation_wait: None,
            transparency_manifest: None,
            transparency_coords: VerifiedTransparencyCoordsCache::default(),
        })
    }

    /// Canonical `scheme://host[:port]` origin this client is bound to.
    #[must_use]
    pub fn api_origin(&self) -> &str {
        &self.api_origin
    }

    /// Read-only access to the underlying [`HttpPort`].
    #[must_use]
    pub fn http(&self) -> &H {
        self.http
    }

    /// Mutable access to the underlying [`HttpPort`] for unauthenticated
    /// endpoints that share the same transport (such as device pairing).
    pub fn http_mut(&mut self) -> &mut H {
        self.http
    }

    /// Active session context, if authenticated.
    #[must_use]
    pub fn session(&self) -> Option<&SessionContext> {
        self.session.as_ref()
    }

    /// Mutable access to active session context (e.g. consuming `login_ws_ticket`).
    pub fn session_mut(&mut self) -> Option<&mut SessionContext> {
        self.session.as_mut()
    }

    /// Installs or replaces the active session. When a session is already
    /// active, enforces `SessionRetryIdentity.tla` actor consistency unless
    /// [`Self::clear_session`] was called explicitly first.
    ///
    /// # Errors
    /// Returns [`SyncError::SessionActorChanged`] if replacing an active
    /// session with a different `user_id`.
    pub fn set_session(&mut self, next: SessionContext) -> Result<(), SyncError> {
        if let Some(current) = self.session.as_mut() {
            current.apply_renewal(next)
        } else {
            self.session = Some(next);
            Ok(())
        }
    }

    /// Clears the active session (logout / explicit account switch).
    pub fn clear_session(&mut self) {
        self.session = None;
    }

    /// How many JSON requests this client has sent.
    #[must_use]
    pub const fn requests_sent(&self) -> usize {
        self.requests_sent
    }

    /// Highest/latest positive integer observed in `X-Tearleads-Api-Version`.
    #[must_use]
    pub const fn last_api_version(&self) -> Option<u64> {
        self.last_api_version
    }

    /// Overrides max `202` preparation attempts (`1` returns immediately so callers reschedule).
    pub fn set_max_preparation_attempts(&mut self, max_attempts: u32) {
        self.max_preparation_attempts = max_attempts.max(1);
    }

    /// Registers a delay callback invoked before each `202` preparation retry.
    pub fn set_preparation_wait_hook(&mut self, hook: impl FnMut(u64) + 'static) {
        self.preparation_wait = Some(Box::new(hook));
    }

    /// Current epoch timestamp in milliseconds from [`ClockPort`].
    #[must_use]
    pub fn now_ms(&self) -> u64 {
        self.clock.now_ms()
    }

    /// [`Self::now_ms`], or when the last answer arrived if answers are repeated.
    pub(in crate::sync) fn answered_at_ms(&self) -> u64 {
        self.http.answered_at_ms().unwrap_or_else(|| self.now_ms())
    }

    /// Remaining HTTP step budget reported by a tape-driven [`HttpPort`].
    pub(in crate::sync) fn remaining_step_budget(&self) -> Option<usize> {
        self.http.remaining_step_budget()
    }

    /// Sends a JSON `GET` request to `path_and_query`.
    ///
    /// # Errors
    /// Returns [`SyncError`] on transport, HTTP error status, or invalid JSON.
    pub fn get_json(
        &mut self,
        path_and_query: &str,
        authenticated: bool,
    ) -> Result<Value, SyncError> {
        self.send_json_with_prep_retry(HttpMethod::Get, path_and_query, None, authenticated)
    }

    /// Sends a JSON `POST` request to `path_and_query`.
    ///
    /// # Errors
    /// Returns [`SyncError`] on transport, HTTP error status, or invalid JSON.
    pub fn post_json(
        &mut self,
        path_and_query: &str,
        body: Option<&Value>,
        authenticated: bool,
    ) -> Result<Value, SyncError> {
        self.send_json_with_prep_retry(HttpMethod::Post, path_and_query, body, authenticated)
    }

    /// Sends a JSON `PUT` request to `path_and_query`.
    ///
    /// # Errors
    /// Returns [`SyncError`] on transport, HTTP error status, or invalid JSON.
    pub fn put_json(
        &mut self,
        path_and_query: &str,
        body: &Value,
        authenticated: bool,
    ) -> Result<Value, SyncError> {
        self.send_json_with_prep_retry(HttpMethod::Put, path_and_query, Some(body), authenticated)
    }

    /// Sends a JSON `DELETE` request to `path_and_query`.
    ///
    /// # Errors
    /// Returns [`SyncError`] on transport, HTTP error status, or invalid JSON.
    pub fn delete_json(
        &mut self,
        path_and_query: &str,
        authenticated: bool,
    ) -> Result<Value, SyncError> {
        self.send_json_with_prep_retry(HttpMethod::Delete, path_and_query, None, authenticated)
    }

    /// Sends raw bytes via `PUT` to an absolute `http(s)` URL (such as a signed
    /// R2 part upload URL) without attaching the Tearleads Bearer session token.
    ///
    /// # Errors
    /// Returns [`SyncError`] on invalid URL, transport failure, or non-2xx status.
    pub fn put_raw_absolute(
        &mut self,
        absolute_url: &str,
        extra_headers: &[HttpHeader],
        body: Vec<u8>,
    ) -> Result<HttpResponse, SyncError> {
        let trimmed_url = absolute_url.trim();
        let _ = canonical_auth_origin(trimmed_url)?;
        let mut headers = Vec::with_capacity(extra_headers.len() + 1);
        headers.push(header("Content-Type", "application/octet-stream"));
        headers.extend_from_slice(extra_headers);
        let resp = self.http.send(&HttpRequest {
            method: HttpMethod::Put,
            url: trimmed_url.to_owned(),
            headers,
            body,
        })?;
        if (200..300).contains(&resp.status) {
            Ok(resp)
        } else {
            Err(classify_http_error(&resp))
        }
    }

    /// Downloads raw binary bytes from an API path or absolute signed URL.
    ///
    /// When `url_or_path` is an absolute URL and `authenticated` is `true`,
    /// the target's canonical origin MUST equal `self.api_origin`; cross-origin
    /// authenticated requests are refused to prevent leaking Bearer session
    /// tokens to object-storage or server-supplied hosts.
    ///
    /// # Errors
    /// Returns [`SyncError`] on cross-origin credential refusal, transport error,
    /// or non-2xx status.
    pub fn get_raw_bytes(
        &mut self,
        url_or_path: &str,
        authenticated: bool,
    ) -> Result<HttpResponse, SyncError> {
        let trimmed = url_or_path.trim();
        let url = if is_absolute_url(trimmed) {
            let target_origin = canonical_auth_origin(trimmed)?;
            if authenticated && target_origin != self.api_origin {
                return Err(SyncError::Protocol(format!(
                    "refusing to send Bearer credentials to cross-origin URL ({target_origin})"
                )));
            }
            trimmed.to_owned()
        } else {
            self.build_url(trimmed)
        };
        let mut headers = Vec::new();
        if authenticated {
            headers.push(self.bearer_header()?);
        }
        let resp = self.http.send(&HttpRequest {
            method: HttpMethod::Get,
            url,
            headers,
            body: Vec::new(),
        })?;
        self.record_api_version(&resp);
        if (200..300).contains(&resp.status) {
            Ok(resp)
        } else {
            Err(classify_http_error(&resp))
        }
    }

    pub(crate) fn revoke_token_best_effort(&mut self, token: &str) {
        let _ = self.http.send(&HttpRequest {
            method: HttpMethod::Post,
            url: self.build_url("/auth/logout"),
            headers: vec![
                header("Accept", "application/json"),
                header("Authorization", format!("Bearer {token}")),
            ],
            body: Vec::new(),
        });
    }

    pub(in crate::sync) fn send_step_http_request(
        &mut self,
        request: &HttpRequest,
    ) -> Result<Result<HttpResponse, tearleads_client::ports::PortError>, SyncError> {
        let mut prep_state = PrepAttemptState::Initial;
        loop {
            self.requests_sent += 1;
            let resp = match self.http.send(request) {
                Ok(resp) => resp,
                Err(err) => return Ok(Err(err)),
            };
            self.record_api_version(&resp);
            if resp.status == 202
                && let Ok(parsed) = parse_json_body(&resp.body)
                && is_prep_pending(&parsed)
            {
                let attempt = prep_state.attempt();
                let delay_ms = prep_retry_delay_ms(&resp.headers, attempt);
                if let Some(wait_hook) = self
                    .preparation_wait
                    .as_mut()
                    .filter(|_| attempt < self.max_preparation_attempts)
                {
                    wait_hook(delay_ms);
                    prep_state = PrepAttemptState::AfterPreparation {
                        attempt: attempt.saturating_add(1),
                    };
                    continue;
                }
                let progress_token = parsed
                    .get("progressToken")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                return Err(SyncError::preparation_exhausted(
                    attempt,
                    progress_token,
                    Some(delay_ms),
                ));
            }
            if prep_state.saw_preparation() && resp.status == 503 {
                let err = classify_http_error(&resp);
                if !err.proves_preparation_rollback() {
                    return Err(SyncError::AmbiguousPreparationOutcome(Box::new(err)));
                }
            }
            return Ok(Ok(resp));
        }
    }

    pub(crate) fn send_json_with_prep_retry(
        &mut self,
        method: HttpMethod,
        path_and_query: &str,
        body: Option<&Value>,
        authenticated: bool,
    ) -> Result<Value, SyncError> {
        if self.transparency_manifest.is_some()
            && crate::transparency::classify_transparency_route(method, path_and_query).is_some()
        {
            return Err(SyncError::Protocol(format!(
                "unverified HTTP helper called for transparency-enforced route ({method:?} {})",
                crate::transparency::extract_pathname(path_and_query),
            )));
        }
        let encoded_body = match body {
            Some(val) => serde_json::to_vec(val).map_err(|err| {
                SyncError::Protocol(format!("failed to encode request JSON: {err}"))
            })?,
            None => Vec::new(),
        };
        let url = self.build_url(path_and_query);
        let mut prep_state = PrepAttemptState::Initial;

        loop {
            let mut headers = Vec::with_capacity(3);
            headers.push(header("Accept", "application/json"));
            if body.is_some() {
                headers.push(header("Content-Type", "application/json"));
            }
            if authenticated {
                headers.push(self.bearer_header()?);
            }
            self.requests_sent += 1;
            let resp = self.http.send(&HttpRequest {
                method,
                url: url.clone(),
                headers,
                body: encoded_body.clone(),
            })?;
            self.record_api_version(&resp);

            if resp.status == 202 {
                let parsed = parse_json_response_body(&resp)?;
                if is_prep_pending(&parsed) {
                    let attempt = prep_state.attempt();
                    let progress_token = parsed
                        .get("progressToken")
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                    let delay_ms = prep_retry_delay_ms(&resp.headers, attempt);
                    let Some(wait_hook) = self
                        .preparation_wait
                        .as_mut()
                        .filter(|_| attempt < self.max_preparation_attempts)
                    else {
                        return Err(SyncError::preparation_exhausted(
                            attempt,
                            progress_token,
                            Some(delay_ms),
                        ));
                    };
                    wait_hook(delay_ms);
                    prep_state = PrepAttemptState::AfterPreparation {
                        attempt: attempt.saturating_add(1),
                    };
                    continue;
                }
                return Err(SyncError::Protocol(
                    "unexpected 202 response without principal_history_preparation_pending"
                        .to_owned(),
                ));
            }

            if (200..300).contains(&resp.status) {
                return if resp.body.is_empty() {
                    Ok(Value::Null)
                } else {
                    parse_json_response_body(&resp)
                };
            }

            let err = classify_http_error(&resp);
            if prep_state.saw_preparation()
                && resp.status == 503
                && !err.proves_preparation_rollback()
            {
                return Err(SyncError::AmbiguousPreparationOutcome(Box::new(err)));
            }
            return Err(err);
        }
    }

    pub(super) fn build_url(&self, path_and_query: &str) -> String {
        if path_and_query.starts_with('/') {
            format!("{}{path_and_query}", self.api_origin)
        } else {
            format!("{}/{path_and_query}", self.api_origin)
        }
    }

    pub(super) fn bearer_header(&self) -> Result<HttpHeader, SyncError> {
        let session = self.session.as_ref().ok_or_else(|| {
            SyncError::protocol("authenticated request attempted without active session")
        })?;
        Ok(header("Authorization", format!("Bearer {}", session.token)))
    }

    fn record_api_version(&mut self, resp: &HttpResponse) {
        if let Some(raw) = find_header(&resp.headers, API_VERSION_HEADER)
            && let Ok(ver) = raw.trim().parse::<u64>()
            && ver >= 1
        {
            self.last_api_version = Some(ver);
        }
    }
}

fn header(name: &str, value: impl Into<String>) -> HttpHeader {
    HttpHeader {
        name: name.to_owned(),
        value: value.into(),
    }
}

fn is_absolute_url(raw: &str) -> bool {
    raw.split_once("://").is_some_and(|(scheme, _)| {
        !scheme.is_empty()
            && scheme
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
    })
}
