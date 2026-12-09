//! Target-neutral HTTP transport over [`HttpPort`] + [`ClockPort`] handling
//! canonical API origin binding, Bearer session tokens, actor-bound session
//! renewal (`SessionRetryIdentity.tla`), `X-Tearleads-Api-Version` tracking,
//! `202 principal_history_preparation_pending` retry loops, and structured
//! error decoding.

use serde_json::Value;
use tearleads_client::ports::{
    ClockPort, HttpHeader, HttpMethod, HttpPort, HttpRequest, HttpResponse,
};

use super::SyncError;
pub use super::origin::canonical_auth_origin;

/// Response header naming the live server API protocol version.
pub const API_VERSION_HEADER: &str = "x-tearleads-api-version";

/// Default maximum attempts when the server returns `202 principal_history_preparation_pending`.
pub const DEFAULT_MAX_PREPARATION_ATTEMPTS: u32 = 8;

/// Actor-bound authenticated session state (`SessionRetryIdentity.tla`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionContext {
    /// Authenticated user ID bound to this session.
    pub user_id: String,
    /// Bearer session token.
    pub token: String,
    /// Epoch milliseconds when this session token was issued.
    pub issued_at_ms: u64,
    /// Optional single-use WebSocket ticket returned by `POST /auth/verify`.
    pub login_ws_ticket: Option<String>,
    /// Epoch milliseconds when `login_ws_ticket` was issued.
    pub login_ws_ticket_issued_at_ms: Option<u64>,
}

impl SessionContext {
    /// Replaces this session's token after a renewal, refusing any actor change
    /// per `SessionRetryIdentity.tla`.
    ///
    /// # Errors
    /// Returns [`SyncError::SessionActorChanged`] if `renewed.user_id != self.user_id`.
    pub fn apply_renewal(&mut self, renewed: Self) -> Result<(), SyncError> {
        if renewed.user_id != self.user_id {
            return Err(SyncError::SessionActorChanged {
                expected_user_id: self.user_id.clone(),
                actual_user_id: renewed.user_id,
            });
        }
        *self = renewed;
        Ok(())
    }
}

/// Target-neutral HTTP transport client over [`HttpPort`] and [`ClockPort`].
pub struct SyncHttpClient<'a, H: HttpPort + ?Sized, K: ClockPort + ?Sized> {
    api_origin: String,
    http: &'a mut H,
    clock: &'a K,
    session: Option<SessionContext>,
    last_api_version: Option<u64>,
    max_preparation_attempts: u32,
}

impl<H: HttpPort + ?Sized, K: ClockPort + ?Sized> std::fmt::Debug for SyncHttpClient<'_, H, K> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SyncHttpClient")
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
            max_preparation_attempts: DEFAULT_MAX_PREPARATION_ATTEMPTS,
        })
    }

    /// Canonical `scheme://host[:port]` origin this client is bound to.
    #[must_use]
    pub fn api_origin(&self) -> &str {
        &self.api_origin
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

    /// Highest/latest positive integer observed in `X-Tearleads-Api-Version`.
    #[must_use]
    pub const fn last_api_version(&self) -> Option<u64> {
        self.last_api_version
    }

    /// Overrides the maximum `202 principal_history_preparation_pending` attempts.
    pub fn set_max_preparation_attempts(&mut self, max_attempts: u32) {
        self.max_preparation_attempts = max_attempts.max(1);
    }

    /// Current epoch timestamp in milliseconds from [`ClockPort`].
    #[must_use]
    pub fn now_ms(&self) -> u64 {
        self.clock.now_ms()
    }

    /// Sends a JSON `GET` request to `path_and_query` (e.g. `"/auth/device-states/..."`).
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

    /// Sends raw bytes via `PUT` to an absolute URL (such as a signed R2 part
    /// upload URL) without attaching the Tearleads Bearer session token.
    ///
    /// # Errors
    /// Returns [`SyncError`] on transport or non-2xx status.
    pub fn put_raw_absolute(
        &mut self,
        absolute_url: &str,
        extra_headers: &[HttpHeader],
        body: Vec<u8>,
    ) -> Result<HttpResponse, SyncError> {
        let mut headers = Vec::with_capacity(extra_headers.len() + 1);
        headers.push(HttpHeader {
            name: "Content-Type".to_owned(),
            value: "application/octet-stream".to_owned(),
        });
        headers.extend_from_slice(extra_headers);
        let resp = self.http.send(&HttpRequest {
            method: HttpMethod::Put,
            url: absolute_url.to_owned(),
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
    /// # Errors
    /// Returns [`SyncError`] on transport or non-2xx status.
    pub fn get_raw_bytes(
        &mut self,
        url_or_path: &str,
        authenticated: bool,
    ) -> Result<HttpResponse, SyncError> {
        let url = if url_or_path.starts_with("http://") || url_or_path.starts_with("https://") {
            url_or_path.to_owned()
        } else {
            self.build_url(url_or_path)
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
        let mut saw_preparation = false;
        let mut last_progress_token: Option<String> = None;

        for attempt in 1..=self.max_preparation_attempts {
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
                    saw_preparation = true;
                    last_progress_token = parsed
                        .get("progressToken")
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                    if attempt == self.max_preparation_attempts {
                        return Err(SyncError::PreparationExhausted {
                            attempts: attempt,
                            progress_token: last_progress_token,
                        });
                    }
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
            if saw_preparation && resp.status == 503 && !err.proves_preparation_rollback() {
                return Err(SyncError::AmbiguousPreparationOutcome(err.to_string()));
            }
            return Err(err);
        }

        Err(SyncError::PreparationExhausted {
            attempts: self.max_preparation_attempts,
            progress_token: last_progress_token,
        })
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

/// Case-insensitive HTTP header lookup.
#[must_use]
pub fn find_header<'a>(headers: &'a [HttpHeader], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|h| h.name.eq_ignore_ascii_case(name))
        .map(|h| h.value.as_str())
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
    let retry_after_ms = find_header(&resp.headers, "retry-after")
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .map(|secs| secs.saturating_mul(1_000));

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
