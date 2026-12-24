//! Target-neutral HTTP request/response builders and blocking runner shared by
//! all resumable sync step machines (`DocumentSyncStepMachine`,
//! `AttachmentSyncStepMachine`, `FetchVerifiedProjectionStep`,
//! `PeerChainWarmupStep`, `RepairDocumentAncestorsStep`).

use std::fmt;
use std::marker::PhantomData;

use serde_json::Value;
use tearleads_client::ports::{
    BulkCryptoPort, ClockPort, HttpHeader, HttpMethod, HttpPort, HttpRequest, HttpResponse,
    PortError, RngPort, StoragePort,
};

use crate::blobs::{BlobByteSource, BlobError, BlobStorePort};
use crate::editing::DocumentSessionManager;

use super::SyncError;
use super::error::{classify_http_error, parse_json_response_body, parse_retry_after_ms};
use super::executor::DefaultSyncLaneExecutor;
use super::http::SyncHttpClient;
use super::origin::canonical_auth_origin;
use super::projections_citations::HeldProjectionCitations;

const MAX_PREPARATION_RETRY_AFTER_MS: u64 = 60_000;

/// Output of advancing a resumable sync step machine by one step.
#[derive(Debug)]
pub enum SyncStepProgress<T = ()> {
    /// Machine paused at an HTTP boundary; caller must dispatch this request
    /// and feed its outcome into the next `step()` call.
    NeedHttp(HttpRequest),
    /// Machine completed cleanly with its output value.
    Done(T),
}

/// Borrowed HTTP origin, Bearer token, and wall-clock context for one step call.
#[derive(Clone, Copy)]
pub struct StepHttpEnv<'a> {
    /// Canonical `scheme://host[:port]` API origin.
    pub api_origin: &'a str,
    /// Optional Bearer session token (required for authenticated endpoints).
    pub bearer_token: Option<&'a str>,
    /// Current wall-clock epoch milliseconds.
    pub now_ms: u64,
    /// Current ISO-8601 UTC timestamp.
    pub now_iso: &'a str,
}

impl fmt::Debug for StepHttpEnv<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StepHttpEnv")
            .field("api_origin", &self.api_origin)
            .field("authenticated", &self.bearer_token.is_some())
            .field("now_ms", &self.now_ms)
            .field("now_iso", &self.now_iso)
            .finish()
    }
}

impl StepHttpEnv<'_> {
    /// Builds a JSON HTTP request (`GET`, `POST`, `PUT`, `DELETE`) against `api_origin`.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if serialization fails or an authenticated
    /// request is attempted without an active Bearer token.
    #[inline(never)]
    pub fn build_json_request(
        &self,
        method: HttpMethod,
        path_and_query: &str,
        body: Option<&Value>,
        authenticated: bool,
    ) -> Result<HttpRequest, SyncError> {
        let encoded_body = match body {
            Some(val) => serde_json::to_vec(val).map_err(|err| {
                SyncError::Protocol(format!("failed to encode request JSON: {err}"))
            })?,
            None => Vec::new(),
        };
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
        Ok(HttpRequest {
            method,
            url: self.build_url(path_and_query),
            headers,
            body: encoded_body,
        })
    }

    /// Builds an unauthenticated raw binary `PUT` request to an absolute URL
    /// (such as a signed R2 multipart part upload URL).
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if `absolute_url` is not a valid HTTP(S) URL.
    pub fn build_put_raw_absolute(
        &self,
        absolute_url: &str,
        extra_headers: &[HttpHeader],
        body: Vec<u8>,
    ) -> Result<HttpRequest, SyncError> {
        let trimmed_url = absolute_url.trim();
        let _ = canonical_auth_origin(trimmed_url)?;
        let mut headers = Vec::with_capacity(extra_headers.len() + 1);
        headers.push(HttpHeader {
            name: "Content-Type".to_owned(),
            value: "application/octet-stream".to_owned(),
        });
        headers.extend_from_slice(extra_headers);
        Ok(HttpRequest {
            method: HttpMethod::Put,
            url: trimmed_url.to_owned(),
            headers,
            body,
        })
    }

    /// Builds a raw binary `GET` request to an API path or absolute signed URL,
    /// refusing cross-origin Bearer token attachment.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] on cross-origin credential refusal or invalid URL.
    pub fn build_get_raw_bytes(
        &self,
        url_or_path: &str,
        authenticated: bool,
    ) -> Result<HttpRequest, SyncError> {
        self.build_get_raw_bytes_range(url_or_path, authenticated, None)
    }

    /// Builds a raw binary `GET` request with an optional HTTP `Range` header
    /// (for chunked `206 Partial Content` downloads from signed object-storage URLs),
    /// refusing cross-origin Bearer token attachment.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] on cross-origin credential refusal or invalid URL.
    pub fn build_get_raw_bytes_range(
        &self,
        url_or_path: &str,
        authenticated: bool,
        range_header: Option<&str>,
    ) -> Result<HttpRequest, SyncError> {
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
        if let Some(range) = range_header {
            headers.push(HttpHeader {
                name: "Range".to_owned(),
                value: range.to_owned(),
            });
        }
        Ok(HttpRequest {
            method: HttpMethod::Get,
            url,
            headers,
            body: Vec::new(),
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
        let token = self.bearer_token.ok_or_else(|| {
            SyncError::protocol("authenticated request attempted without active session")
        })?;
        Ok(HttpHeader {
            name: "Authorization".to_owned(),
            value: format!("Bearer {token}"),
        })
    }
}

/// Decodes a JSON HTTP response from a step-machine resumption, matching
/// [`SyncHttpClient`] error classification and `202` preparation semantics.
///
/// # Errors
/// Returns [`SyncError`] on transport error, `202` preparation pending, non-2xx
/// HTTP error status, or invalid JSON body.
#[inline(never)]
pub fn decode_step_json_response(
    incoming: Result<HttpResponse, PortError>,
) -> Result<Value, SyncError> {
    let resp = incoming?;
    if resp.status == 202 {
        let parsed = parse_json_response_body(&resp)?;
        let code = parsed.get("code").and_then(Value::as_str);
        let committed = parsed.get("committed").and_then(Value::as_bool);
        if code == Some("principal_history_preparation_pending") && committed == Some(false) {
            let progress_token = parsed
                .get("progressToken")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let delay_ms = parse_retry_after_ms(&resp.headers)
                .map_or(250, |ms| ms.min(MAX_PREPARATION_RETRY_AFTER_MS));
            return Err(SyncError::PreparationExhausted {
                attempts: 1,
                progress_token,
                retry_after_ms: Some(delay_ms),
            });
        }
        return Err(SyncError::protocol(
            "unexpected 202 response without principal_history_preparation_pending",
        ));
    }
    if (200..300).contains(&resp.status) {
        if resp.body.is_empty() {
            return Ok(Value::Null);
        }
        return parse_json_response_body(&resp);
    }
    Err(classify_http_error(&resp))
}

/// Decodes a raw binary HTTP response (`PUT` part or `GET` blob bytes).
///
/// # Errors
/// Returns [`SyncError`] on transport error or non-2xx HTTP status.
#[inline(never)]
pub fn decode_step_raw_response(
    incoming: Result<HttpResponse, PortError>,
) -> Result<HttpResponse, SyncError> {
    let resp = incoming?;
    if (200..300).contains(&resp.status) {
        Ok(resp)
    } else {
        Err(classify_http_error(&resp))
    }
}

/// Marker trait bundling the concrete storage, crypto, and RNG ports passed
/// into [`StepRuntimeDeps`] so `tearleads-engine-wasm` shares a single
/// monomorphization with its command handlers (no duplicate `dyn` port copies).
pub trait StepPorts {
    /// SQLite storage port type.
    type Storage: StoragePort + ?Sized;
    /// Bulk AEAD / SHA-256 crypto port type.
    type Crypto: BulkCryptoPort + ?Sized;
    /// CSPRNG port type.
    type Rng: RngPort + ?Sized;
}

type StepPortsMarker<S, C, R> = PhantomData<fn() -> (*const S, *const C, *const R)>;

/// Concrete [`StepPorts`] adapter binding `(S, C, R)` without `dyn` erasure.
pub struct ConcreteStepPorts<S: ?Sized, C: ?Sized, R: ?Sized>(StepPortsMarker<S, C, R>);

impl<S: ?Sized, C: ?Sized, R: ?Sized> fmt::Debug for ConcreteStepPorts<S, C, R> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("ConcreteStepPorts")
    }
}

impl<S: StoragePort + ?Sized, C: BulkCryptoPort + ?Sized, R: RngPort + ?Sized> StepPorts
    for ConcreteStepPorts<S, C, R>
{
    type Storage = S;
    type Crypto = C;
    type Rng = R;
}

/// Type-erased [`StepPorts`] adapter for callers holding `dyn` trait objects.
pub type DynStepPorts = ConcreteStepPorts<dyn StoragePort, dyn BulkCryptoPort, dyn RngPort>;

/// Dependency bundle passed into resumable sync step machines at each step.
pub struct StepRuntimeDeps<'a, P: StepPorts = DynStepPorts> {
    /// Stateful sync executor holding author credentials, trusted signers, and caches.
    pub exec: &'a mut DefaultSyncLaneExecutor,
    /// SQLite persistence port.
    pub storage: &'a mut P::Storage,
    /// Optional local blob store (`Some` for attachment sync, `None` for document sync).
    pub blob_store: Option<&'a mut dyn BlobStorePort>,
    /// Bulk AEAD / SHA-256 crypto port.
    pub crypto: &'a P::Crypto,
    /// CSPRNG port.
    pub rng: &'a mut P::Rng,
    /// Held projection citation cache (`knownCitations`).
    pub held_citations: &'a mut HeldProjectionCitations,
    /// Optional live editing session manager for preserving unsaved open edits.
    pub editing_sessions: Option<&'a mut DocumentSessionManager>,
    /// HTTP origin, Bearer token, and wall-clock timestamps.
    pub env: StepHttpEnv<'a>,
}

impl<P: StepPorts> fmt::Debug for StepRuntimeDeps<'_, P> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StepRuntimeDeps")
            .field("exec", &self.exec)
            .field("has_blob_store", &self.blob_store.is_some())
            .field("env", &self.env)
            .finish_non_exhaustive()
    }
}

struct BlobStoreRef<'a, B: BlobStorePort + ?Sized>(&'a mut B);
impl<B: BlobStorePort + ?Sized> BlobStorePort for BlobStoreRef<'_, B> {
    fn read_blob(&mut self, key: &str) -> Result<Option<Vec<u8>>, BlobError> {
        self.0.read_blob(key)
    }
    fn write_blob(&mut self, key: &str, bytes: &[u8]) -> Result<(), BlobError> {
        self.0.write_blob(key, bytes)
    }
    fn delete_blob(&mut self, key: &str) -> Result<(), BlobError> {
        self.0.delete_blob(key)
    }
    fn open_byte_source(
        &mut self,
        key: &str,
    ) -> Result<Option<Box<dyn BlobByteSource>>, BlobError> {
        self.0.open_byte_source(key)
    }
    fn write_byte_source(&mut self, key: &str, src: &dyn BlobByteSource) -> Result<(), BlobError> {
        self.0.write_byte_source(key, src)
    }
}

/// Drives any resumable sync step machine synchronously over a blocking
/// [`SyncHttpClient`] without a local blob store.
#[allow(clippy::too_many_arguments)]
pub(super) fn run_step_machine_blocking<T, S, H, C, K, R, F>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    now_iso: &str,
    advance: F,
) -> Result<T, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
    F: FnMut(
        &mut StepRuntimeDeps<'_, ConcreteStepPorts<S, C, R>>,
        Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<T>, SyncError>,
{
    run_step_machine_blocking_inner::<T, S, H, crate::blobs::MemoryBlobStore, C, K, R, F>(
        exec,
        storage,
        None,
        client,
        crypto,
        rng,
        held_citations,
        now_iso,
        advance,
    )
}

/// Drives any resumable sync step machine synchronously over a blocking
/// [`SyncHttpClient`] with an attached [`BlobStorePort`].
#[allow(clippy::too_many_arguments)]
pub(super) fn run_step_machine_blocking_with_blobs<T, S, H, B, C, K, R, F>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    blob_store: &mut B,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    now_iso: &str,
    advance: F,
) -> Result<T, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    B: BlobStorePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
    F: FnMut(
        &mut StepRuntimeDeps<'_, ConcreteStepPorts<S, C, R>>,
        Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<T>, SyncError>,
{
    run_step_machine_blocking_inner(
        exec,
        storage,
        Some(blob_store),
        client,
        crypto,
        rng,
        held_citations,
        now_iso,
        advance,
    )
}

#[allow(clippy::too_many_arguments)]
fn run_step_machine_blocking_inner<T, S, H, B, C, K, R, F>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    mut blob_store: Option<&mut B>,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    now_iso: &str,
    mut advance: F,
) -> Result<T, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    B: BlobStorePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
    F: FnMut(
        &mut StepRuntimeDeps<'_, ConcreteStepPorts<S, C, R>>,
        Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<T>, SyncError>,
{
    let api_origin = client.api_origin().to_owned();
    let bearer_token = client.session().map(|s| s.token.clone());
    let mut incoming: Option<Result<HttpResponse, PortError>> = None;
    loop {
        let env = StepHttpEnv {
            api_origin: &api_origin,
            bearer_token: bearer_token.as_deref(),
            now_ms: client.answered_at_ms(),
            now_iso,
        };
        let progress = {
            let mut blob_ref = blob_store.as_deref_mut().map(BlobStoreRef);
            let mut deps = StepRuntimeDeps::<ConcreteStepPorts<S, C, R>> {
                exec,
                storage,
                blob_store: blob_ref.as_mut().map(|b| b as &mut dyn BlobStorePort),
                crypto,
                rng,
                held_citations,
                editing_sessions: None,
                env,
            };
            advance(&mut deps, incoming.take())?
        };
        match progress {
            SyncStepProgress::NeedHttp(request) => {
                incoming = Some(client.send_step_http_request(&request)?);
            }
            SyncStepProgress::Done(val) => return Ok(val),
        }
    }
}

pub(super) fn require_incoming_response(
    incoming: Option<Result<HttpResponse, PortError>>,
    phase: &str,
) -> Result<Result<HttpResponse, PortError>, SyncError> {
    incoming.ok_or_else(|| {
        SyncError::Protocol(format!(
            "step machine resumed in phase '{phase}' without an HTTP response"
        ))
    })
}

fn is_absolute_url(raw: &str) -> bool {
    raw.split_once("://").is_some_and(|(scheme, _)| {
        !scheme.is_empty()
            && scheme
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
    })
}
