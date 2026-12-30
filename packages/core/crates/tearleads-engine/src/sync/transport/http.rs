//! Target-neutral HTTP transport over [`HttpPort`] + [`ClockPort`] handling
//! canonical API origin binding, Bearer session tokens, actor-bound session
//! renewal (`SessionRetryIdentity.tla`), `X-Tearleads-Api-Version` tracking,
//! `202 principal_history_preparation_pending` retry loops, and structured
//! error decoding.

use serde_json::Value;
use tearleads_client::ports::{
    ClockPort, HttpHeader, HttpMethod, HttpPort, HttpRequest, HttpResponse,
};
use tearleads_core::transparency::TransparencyTrustManifest;

use crate::sync::SyncError;
use crate::sync::transport::error::classify_http_error;
pub use crate::sync::transport::error::find_header;
pub use crate::sync::transport::http_session::{LoginWsTicket, SessionContext};
pub use crate::sync::transport::origin::canonical_auth_origin;
use crate::sync::trust::people_with_newer_keys::SpentOnKeys;

// sync/mod.rs has no line left.
#[path = "http_send.rs"]
mod http_send;
#[path = "json_body.rs"]
pub(in crate::sync) mod json_body;

/// Response header naming the live server API protocol version.
pub const API_VERSION_HEADER: &str = "x-tearleads-api-version";

/// Default maximum attempts when the server returns `202 principal_history_preparation_pending`.
pub const DEFAULT_MAX_PREPARATION_ATTEMPTS: u32 = 8;

/// Target-neutral HTTP transport client over [`HttpPort`] and [`ClockPort`].
pub struct SyncHttpClient<'a, H: HttpPort + ?Sized, K: ClockPort + ?Sized> {
    api_origin: String,
    http: &'a mut H,
    clock: &'a K,
    session: Option<SessionContext>,
    last_api_version: Option<u64>,
    requests_sent: usize,
    /// What the write that this client was made for has sent for the keys of its folders.
    pub(in crate::sync) spent_on_keys: SpentOnKeys,
    transparency_manifest: Option<TransparencyTrustManifest>,
    max_preparation_attempts: u32,
    preparation_wait: Option<Box<dyn FnMut(u64)>>,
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
            requests_sent: 0,
            spent_on_keys: SpentOnKeys::default(),
            transparency_manifest: None,
            max_preparation_attempts: DEFAULT_MAX_PREPARATION_ATTEMPTS,
            preparation_wait: None,
        })
    }

    /// Configures the transparency trust manifest enforced on online sync/auth reads.
    pub fn set_transparency_manifest(&mut self, manifest: Option<TransparencyTrustManifest>) {
        self.transparency_manifest = manifest;
    }

    /// Returns the configured transparency trust manifest, if online enforcement is enabled.
    #[must_use]
    pub const fn transparency_manifest(&self) -> Option<&TransparencyTrustManifest> {
        self.transparency_manifest.as_ref()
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

    /// UTC ISO-8601 timestamp when the last replayed HTTP answer arrived
    /// (`HttpPort::answered_at_ms`), or `fallback_now_iso` when the transport
    /// does not replay recorded answer timestamps.
    pub(in crate::sync) fn answered_now_iso<'b>(
        &self,
        fallback_now_iso: &'b str,
    ) -> std::borrow::Cow<'b, str> {
        match self.http.answered_at_ms() {
            Some(ms) => std::borrow::Cow::Owned(crate::keyring::format_unix_ms_iso8601(ms)),
            None => std::borrow::Cow::Borrowed(fallback_now_iso),
        }
    }

    /// Remaining HTTP step budget reported by a tape-driven [`HttpPort`].
    pub(in crate::sync) fn remaining_step_budget(&self) -> Option<usize> {
        self.http.remaining_step_budget()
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
        self.send_json_with_headers(HttpMethod::Get, path_and_query, None, authenticated, &[])
    }

    /// Sends a JSON `GET` request with additional protocol headers (such as
    /// `X-Tearleads-Known-Checkpoints`).
    ///
    /// # Errors
    /// Returns [`SyncError`] on transport, HTTP error status, or invalid JSON.
    pub fn get_json_with_headers(
        &mut self,
        path_and_query: &str,
        authenticated: bool,
        extra_headers: &[HttpHeader],
    ) -> Result<Value, SyncError> {
        self.send_json_with_headers(
            HttpMethod::Get,
            path_and_query,
            None,
            authenticated,
            extra_headers,
        )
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
        self.send_json_with_headers(HttpMethod::Post, path_and_query, body, authenticated, &[])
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
        self.send_json_with_headers(
            HttpMethod::Put,
            path_and_query,
            Some(body),
            authenticated,
            &[],
        )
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
        self.send_json_with_headers(HttpMethod::Delete, path_and_query, None, authenticated, &[])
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
        let url = resolve_raw_get_url(&self.api_origin, url_or_path, authenticated)?;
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

    fn build_url(&self, path_and_query: &str) -> String {
        resolve_api_url(&self.api_origin, path_and_query)
    }

    fn bearer_header(&self) -> Result<HttpHeader, SyncError> {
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

pub(in crate::sync) fn encode_optional_json_body(
    body: Option<&Value>,
) -> Result<Vec<u8>, SyncError> {
    match body {
        Some(val) => serde_json::to_vec(val)
            .map_err(|err| SyncError::Protocol(format!("failed to encode request JSON: {err}"))),
        None => Ok(Vec::new()),
    }
}

pub(in crate::sync) fn build_json_headers(
    has_body: bool,
    bearer: Option<HttpHeader>,
    extra_headers: &[HttpHeader],
) -> Vec<HttpHeader> {
    let mut headers = Vec::with_capacity(3 + extra_headers.len());
    headers.push(header("Accept", "application/json"));
    if has_body {
        headers.push(header("Content-Type", "application/json"));
    }
    if let Some(auth) = bearer {
        headers.push(auth);
    }
    headers.extend_from_slice(extra_headers);
    headers
}

pub(in crate::sync) fn resolve_api_url(api_origin: &str, path_and_query: &str) -> String {
    if path_and_query.starts_with('/') {
        format!("{api_origin}{path_and_query}")
    } else {
        format!("{api_origin}/{path_and_query}")
    }
}

pub(in crate::sync) fn resolve_raw_get_url(
    api_origin: &str,
    url_or_path: &str,
    authenticated: bool,
) -> Result<String, SyncError> {
    let trimmed = url_or_path.trim();
    if is_absolute_url(trimmed) {
        let target_origin = canonical_auth_origin(trimmed)?;
        if authenticated && target_origin != api_origin {
            return Err(SyncError::Protocol(format!(
                "refusing to send Bearer credentials to cross-origin URL ({target_origin})"
            )));
        }
        Ok(trimmed.to_owned())
    } else {
        Ok(resolve_api_url(api_origin, trimmed))
    }
}

pub(super) fn is_absolute_url(raw: &str) -> bool {
    raw.split_once("://").is_some_and(|(scheme, _)| {
        !scheme.is_empty()
            && scheme
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
    })
}
