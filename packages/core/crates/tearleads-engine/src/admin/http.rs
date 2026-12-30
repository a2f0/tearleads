//! Target-neutral HTTP transport adapter for organization and root
//! administration workflows, delegating all session, Bearer auth, API-version,
//! `202` preparation retry, and error-classification logic to
//! [`crate::sync::http::SyncHttpClient`].

use std::sync::Arc;

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpMethod, HttpPort, StoragePort};
use tearleads_core::transparency::TransparencyTrustManifest;

use crate::sync::SyncError;
use crate::sync::http::{SessionContext, SyncHttpClient};

/// Admin HTTP transport client over [`HttpPort`] and [`ClockPort`].
///
/// Wraps [`SyncHttpClient`] so sync and admin workflows share a single
/// implementation of canonical origin binding, `SessionRetryIdentity.tla`
/// actor checks, `X-Tearleads-Api-Version` tracking, `202` preparation retries,
/// and structured error classification, while exposing optional-body `PUT` and
/// `DELETE` helpers required by admin endpoints (such as
/// `DELETE /organizations/{id}/groups/{gid}` and
/// `PUT /root/identities/{id}/suspension`).
#[derive(Debug)]
pub struct AdminHttpClient<'a, H: HttpPort + ?Sized, K: ClockPort + ?Sized> {
    inner: SyncHttpClient<'a, H, K>,
}

impl<'a, H: HttpPort + ?Sized, K: ClockPort + ?Sized> AdminHttpClient<'a, H, K> {
    /// Constructs a client bound to canonical `api_origin`.
    ///
    /// Automatic retries for `202 principal_history_preparation_pending`
    /// responses require registering a delay callback via
    /// [`Self::set_preparation_wait_hook`]; without one, the first `202`
    /// returns [`SyncError::PreparationExhausted`] with the server-hinted
    /// `retry_after_ms` (capped at 60 seconds) so callers control yielding.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] when `api_origin` is not a valid HTTP(S) URL.
    pub fn new(api_origin: &str, http: &'a mut H, clock: &'a K) -> Result<Self, SyncError> {
        Ok(Self {
            inner: SyncHttpClient::new(api_origin, http, clock)?,
        })
    }

    /// Wraps an existing [`SyncHttpClient`] to execute admin workflows over the
    /// same authenticated session and transport state.
    #[must_use]
    pub fn from_sync_client(inner: SyncHttpClient<'a, H, K>) -> Self {
        Self { inner }
    }

    /// Consumes this wrapper and returns the underlying [`SyncHttpClient`].
    #[must_use]
    pub fn into_sync_client(self) -> SyncHttpClient<'a, H, K> {
        self.inner
    }

    /// Read-only access to the wrapped [`SyncHttpClient`].
    #[must_use]
    pub const fn as_sync_client(&self) -> &SyncHttpClient<'a, H, K> {
        &self.inner
    }

    /// Mutable access to the wrapped [`SyncHttpClient`].
    pub const fn as_sync_client_mut(&mut self) -> &mut SyncHttpClient<'a, H, K> {
        &mut self.inner
    }

    /// Canonical `scheme://host[:port]` origin this client is bound to.
    #[must_use]
    pub fn api_origin(&self) -> &str {
        self.inner.api_origin()
    }

    /// Read-only access to the underlying [`HttpPort`].
    #[must_use]
    pub fn http(&self) -> &H {
        self.inner.http()
    }

    /// Active session context, if authenticated.
    #[must_use]
    pub fn session(&self) -> Option<&SessionContext> {
        self.inner.session()
    }

    /// Mutable access to active session context.
    pub fn session_mut(&mut self) -> Option<&mut SessionContext> {
        self.inner.session_mut()
    }

    /// Installs or renews the active session, refusing any actor switch unless
    /// [`Self::clear_session`] was called first (`SessionRetryIdentity.tla`).
    ///
    /// # Errors
    /// Returns [`SyncError::SessionActorChanged`] on actor mismatch.
    pub fn set_session(&mut self, next: SessionContext) -> Result<(), SyncError> {
        self.inner.set_session(next)
    }

    /// Clears the active session.
    pub fn clear_session(&mut self) {
        self.inner.clear_session();
    }

    /// Latest positive integer observed in `X-Tearleads-Api-Version`.
    #[must_use]
    pub const fn last_api_version(&self) -> Option<u64> {
        self.inner.last_api_version()
    }

    /// Overrides the maximum `202 principal_history_preparation_pending` attempts.
    pub fn set_max_preparation_attempts(&mut self, max_attempts: u32) {
        self.inner.set_max_preparation_attempts(max_attempts);
    }

    /// Registers a delay callback invoked before each `202` preparation retry.
    ///
    /// Without a wait hook registered, `202 principal_history_preparation_pending`
    /// responses are not retried automatically and instead return
    /// [`SyncError::PreparationExhausted`] on the first attempt.
    pub fn set_preparation_wait_hook(&mut self, hook: impl FnMut(u64) + 'static) {
        self.inner.set_preparation_wait_hook(hook);
    }

    /// Current epoch timestamp in milliseconds from [`ClockPort`].
    #[must_use]
    pub fn now_ms(&self) -> u64 {
        self.inner.now_ms()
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
        self.inner.get_json(path_and_query, authenticated)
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
        self.inner.post_json(path_and_query, body, authenticated)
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
        self.inner
            .send_json_with_prep_retry(HttpMethod::Put, path_and_query, body, authenticated)
    }

    /// Installs or clears the optional Gate 3 [`TransparencyTrustManifest`].
    pub fn set_transparency_manifest(&mut self, manifest: Option<Arc<TransparencyTrustManifest>>) {
        self.inner.set_transparency_manifest(manifest);
    }

    /// Configured Gate 3 [`TransparencyTrustManifest`], if enabled.
    #[must_use]
    pub fn transparency_manifest(&self) -> Option<&Arc<TransparencyTrustManifest>> {
        self.inner.transparency_manifest()
    }

    /// Sends a JSON `GET` request with Gate 3 transparency enforcement.
    ///
    /// # Errors
    /// Returns [`SyncError`] on transport, HTTP error, or transparency failure.
    pub fn get_json_verified<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        path_and_query: &str,
        authenticated: bool,
    ) -> Result<Value, SyncError> {
        self.inner
            .get_json_verified(storage, path_and_query, authenticated)
    }

    /// Sends a JSON `POST` request with Gate 3 transparency enforcement.
    ///
    /// # Errors
    /// Returns [`SyncError`] on transport, HTTP error, or transparency failure.
    pub fn post_json_verified<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        path_and_query: &str,
        body: Option<&Value>,
        authenticated: bool,
    ) -> Result<Value, SyncError> {
        self.inner
            .post_json_verified(storage, path_and_query, body, authenticated)
    }

    /// Sends a JSON `PUT` request with Gate 3 transparency enforcement.
    ///
    /// # Errors
    /// Returns [`SyncError`] on transport, HTTP error, or transparency failure.
    pub fn put_json_verified<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        path_and_query: &str,
        body: Option<&Value>,
        authenticated: bool,
    ) -> Result<Value, SyncError> {
        self.inner
            .put_json_verified(storage, path_and_query, body, authenticated)
    }

    /// Sends a JSON `DELETE` request with Gate 3 transparency enforcement.
    ///
    /// # Errors
    /// Returns [`SyncError`] on transport, HTTP error, or transparency failure.
    pub fn delete_json_verified<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        path_and_query: &str,
        body: Option<&Value>,
        authenticated: bool,
    ) -> Result<Value, SyncError> {
        self.inner
            .delete_json_verified(storage, path_and_query, body, authenticated)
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
        self.inner.send_json_with_prep_retry(
            HttpMethod::Delete,
            path_and_query,
            body,
            authenticated,
        )
    }
}
