//! Target-neutral HTTP transport and strict wire-JSON decoding helpers for
//! organization and root administration workflows.

use serde_json::Value;
use tearleads_client::ports::{
    ClockPort, HttpHeader, HttpMethod, HttpPort, HttpRequest, HttpResponse,
};

use crate::sync::SyncError;
use crate::sync::http::{
    API_VERSION_HEADER, DEFAULT_MAX_PREPARATION_ATTEMPTS, SessionContext, canonical_auth_origin,
    find_header,
};

const MAX_RETRY_AFTER_MS: u64 = 60_000;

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

    const fn next_after_preparation(self) -> Self {
        Self::AfterPreparation {
            attempt: self.attempt().saturating_add(1),
        }
    }
}

/// Target-neutral HTTP transport client for admin workflows over [`HttpPort`]
/// and [`ClockPort`]. Supports `GET`, `POST`, `PUT`, and `DELETE` (both with
/// and without JSON bodies, including `DELETE /organizations/{id}/groups/{gid}`
/// and `PUT /root/identities/{id}/suspension`), Bearer auth, `X-Tearleads-Api-Version`
/// tracking, and `202 principal_history_preparation_pending` retries.
pub struct AdminHttpClient<'a, H: HttpPort + ?Sized, K: ClockPort + ?Sized> {
    api_origin: String,
    http: &'a mut H,
    clock: &'a K,
    session: Option<SessionContext>,
    last_api_version: Option<u64>,
    max_preparation_attempts: u32,
    preparation_wait: Option<Box<dyn FnMut(u64)>>,
}

impl<H: HttpPort + ?Sized, K: ClockPort + ?Sized> std::fmt::Debug for AdminHttpClient<'_, H, K> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AdminHttpClient")
            .field("api_origin", &self.api_origin)
            .field(
                "authenticated_user_id",
                &self.session.as_ref().map(|s| s.user_id.as_str()),
            )
            .field("last_api_version", &self.last_api_version)
            .field("max_preparation_attempts", &self.max_preparation_attempts)
            .finish()
    }
}

impl<'a, H: HttpPort + ?Sized, K: ClockPort + ?Sized> AdminHttpClient<'a, H, K> {
    /// Constructs a client bound to canonical `api_origin`.
    ///
    /// Automatic retries for `202 principal_history_preparation_pending`
    /// responses require registering a delay callback via
    /// [`Self::set_preparation_wait_hook`]; without one, the first `202`
    /// returns [`SyncError::PreparationExhausted`] with the server-hinted
    /// `retry_after_ms` so callers (including WASM hosts) control yielding.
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
            max_preparation_attempts: DEFAULT_MAX_PREPARATION_ATTEMPTS,
            preparation_wait: None,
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

    /// Active session context, if authenticated.
    #[must_use]
    pub fn session(&self) -> Option<&SessionContext> {
        self.session.as_ref()
    }

    /// Mutable access to active session context.
    pub fn session_mut(&mut self) -> Option<&mut SessionContext> {
        self.session.as_mut()
    }

    /// Installs or renews the active session, refusing any actor switch unless
    /// [`Self::clear_session`] was called first (`SessionRetryIdentity.tla`).
    ///
    /// # Errors
    /// Returns [`SyncError::SessionActorChanged`] on actor mismatch.
    pub fn set_session(&mut self, next: SessionContext) -> Result<(), SyncError> {
        if let Some(current) = self.session.as_mut() {
            current.apply_renewal(next)
        } else {
            self.session = Some(next);
            Ok(())
        }
    }

    /// Clears the active session.
    pub fn clear_session(&mut self) {
        self.session = None;
    }

    /// Latest positive integer observed in `X-Tearleads-Api-Version`.
    #[must_use]
    pub const fn last_api_version(&self) -> Option<u64> {
        self.last_api_version
    }

    /// Overrides the maximum `202 principal_history_preparation_pending` attempts.
    pub fn set_max_preparation_attempts(&mut self, max_attempts: u32) {
        self.max_preparation_attempts = max_attempts.max(1);
    }

    /// Registers a delay callback invoked before each `202` preparation retry.
    ///
    /// Without a wait hook registered, `202 principal_history_preparation_pending`
    /// responses are not retried automatically and instead return
    /// [`SyncError::PreparationExhausted`] on the first attempt.
    pub fn set_preparation_wait_hook(&mut self, hook: impl FnMut(u64) + 'static) {
        self.preparation_wait = Some(Box::new(hook));
    }

    /// Current epoch timestamp in milliseconds from [`ClockPort`].
    #[must_use]
    pub fn now_ms(&self) -> u64 {
        self.clock.now_ms()
    }

    /// Sends a JSON `GET` request.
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

    /// Sends a JSON `POST` request with an optional JSON body.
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

    /// Sends a JSON `PUT` request with an optional JSON body.
    ///
    /// # Errors
    /// Returns [`SyncError`] on transport, HTTP error status, or invalid JSON.
    pub fn put_json(
        &mut self,
        path_and_query: &str,
        body: Option<&Value>,
        authenticated: bool,
    ) -> Result<Value, SyncError> {
        self.send_json_with_prep_retry(HttpMethod::Put, path_and_query, body, authenticated)
    }

    /// Sends a JSON `DELETE` request with an optional JSON body.
    ///
    /// # Errors
    /// Returns [`SyncError`] on transport, HTTP error status, or invalid JSON.
    pub fn delete_json(
        &mut self,
        path_and_query: &str,
        body: Option<&Value>,
        authenticated: bool,
    ) -> Result<Value, SyncError> {
        self.send_json_with_prep_retry(HttpMethod::Delete, path_and_query, body, authenticated)
    }

    fn send_json_with_prep_retry(
        &mut self,
        method: HttpMethod,
        path_and_query: &str,
        body: Option<&Value>,
        authenticated: bool,
    ) -> Result<Value, SyncError> {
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
            headers.push(HttpHeader {
                name: "Accept".to_owned(),
                value: "application/json".to_owned(),
            });
            if body.is_some() {
                headers.push(HttpHeader {
                    name: "Content-Type".to_owned(),
                    value: "application/json".to_owned(),
                });
            }
            if authenticated {
                headers.push(self.bearer_header()?);
            }
            let resp = self.http.send(&HttpRequest {
                method,
                url: url.clone(),
                headers,
                body: encoded_body.clone(),
            })?;
            self.record_api_version(&resp);

            if resp.status == 202 {
                let parsed = parse_json_body(&resp.body)?;
                let code = parsed.get("code").and_then(Value::as_str);
                let committed = parsed.get("committed").and_then(Value::as_bool);
                if code == Some("principal_history_preparation_pending") && committed == Some(false)
                {
                    let attempt = prep_state.attempt();
                    let progress_token = parsed
                        .get("progressToken")
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                    let delay_ms = parse_retry_after_ms(&resp.headers).unwrap_or_else(|| {
                        let shift = (attempt - 1).min(5);
                        250_u64.saturating_mul(1_u64 << shift).min(5_000)
                    });
                    let Some(wait_hook) = self
                        .preparation_wait
                        .as_mut()
                        .filter(|_| attempt < self.max_preparation_attempts)
                    else {
                        return Err(SyncError::PreparationExhausted {
                            attempts: attempt,
                            progress_token,
                            retry_after_ms: Some(delay_ms),
                        });
                    };
                    wait_hook(delay_ms);
                    prep_state = prep_state.next_after_preparation();
                    continue;
                }
                return Err(SyncError::Protocol(
                    "unexpected 202 response without principal_history_preparation_pending"
                        .to_owned(),
                ));
            }

            if (200..300).contains(&resp.status) {
                if resp.body.is_empty() {
                    return Ok(Value::Null);
                }
                return parse_json_body(&resp.body);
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

    fn build_url(&self, path_and_query: &str) -> String {
        if path_and_query.starts_with('/') {
            format!("{}{path_and_query}", self.api_origin)
        } else {
            format!("{}/{path_and_query}", self.api_origin)
        }
    }

    fn bearer_header(&self) -> Result<HttpHeader, SyncError> {
        let session = self.session.as_ref().ok_or_else(|| {
            SyncError::Protocol("authenticated request attempted without active session".to_owned())
        })?;
        Ok(HttpHeader {
            name: "Authorization".to_owned(),
            value: format!("Bearer {}", session.token),
        })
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

fn parse_retry_after_ms(headers: &[HttpHeader]) -> Option<u64> {
    find_header(headers, "retry-after")
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .map(|secs| secs.saturating_mul(1_000).min(MAX_RETRY_AFTER_MS))
}

fn parse_json_body(body: &[u8]) -> Result<Value, SyncError> {
    serde_json::from_slice(body)
        .map_err(|err| SyncError::Protocol(format!("invalid JSON response body: {err}")))
}

fn classify_http_error(resp: &HttpResponse) -> SyncError {
    let parsed_body = serde_json::from_slice::<Value>(&resp.body).ok();
    let code = parsed_body
        .as_ref()
        .and_then(|v| v.get("code"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let message = parsed_body
        .as_ref()
        .and_then(|v| v.get("error").or_else(|| v.get("message")))
        .and_then(Value::as_str)
        .map_or_else(|| format!("HTTP {}", resp.status), str::to_owned);
    let retry_after_ms = parse_retry_after_ms(&resp.headers);

    if resp.status == 402 {
        let organization_id = parsed_body
            .as_ref()
            .and_then(|v| v.get("organizationId"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        return SyncError::PaymentRequired {
            organization_id,
            message,
        };
    }
    if resp.status == 403 && code.as_deref() == Some("account_suspended") {
        return SyncError::AccountSuspended(message);
    }
    if matches!(
        (resp.status, code.as_deref()),
        (401, Some("two_factor_required" | "two_factor_invalid"))
            | (429, Some("two_factor_locked"))
    ) {
        return SyncError::TwoFactorRequired {
            code: code.unwrap_or_default(),
            message,
            retry_after_ms,
        };
    }

    SyncError::HttpStatus {
        status: resp.status,
        code,
        message,
        retry_after_ms,
        body: parsed_body,
    }
}
