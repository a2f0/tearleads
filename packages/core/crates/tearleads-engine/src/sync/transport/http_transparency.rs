//! Gate 3 transparency-enforcing HTTP helpers for [`SyncHttpClient`].

use std::sync::Arc;

use serde_json::Value;
use tearleads_client::ports::{
    ClockPort, HttpHeader, HttpMethod, HttpPort, HttpRequest, HttpResponse, PortError, StoragePort,
};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
use tearleads_core::transparency::TransparencyTrustManifest;

use super::SyncHttpClient;
use crate::sync::SyncError;
use crate::sync::error::{classify_http_error, parse_json_response_body};
use crate::transparency::{
    VerifiedTransparencyCoordsCache, WireVerifyMeta, WireVerifyStep, extract_pathname,
    prepare_transparency_request_dyn, start_transparency_response_verify_dyn, with_storage_dyn,
};

fn format_epoch_ms_iso_utc(now_ms: u64) -> String {
    let total_secs = now_ms / 1_000;
    let millis = now_ms % 1_000;
    let days = i64::try_from(total_secs / 86_400).unwrap_or(0);
    let secs_of_day = total_secs % 86_400;
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;
    // Howard Hinnant civil-from-days algorithm (UTC proleptic Gregorian).
    let z = days.saturating_add(719_468);
    let era = z.div_euclid(146_097);
    let doe = u64::try_from(z - era * 146_097).unwrap_or(0);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = i64::try_from(yoe).unwrap_or(0) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

fn path_and_query_from_url(url: &str) -> &str {
    if let Some((_, rest)) = url.split_once("://") {
        rest.find('/').map_or("/", |idx| &rest[idx..])
    } else {
        url
    }
}

impl<H: HttpPort + ?Sized, K: ClockPort + ?Sized> std::fmt::Debug for SyncHttpClient<'_, H, K> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SyncHttpClient")
            .field("api_origin", &self.api_origin)
            .field(
                "authenticated_user_id",
                &self.session().map(|s| s.user_id.as_str()),
            )
            .field("last_api_version", &self.last_api_version)
            .field("max_preparation_attempts", &self.max_preparation_attempts)
            .finish()
    }
}

impl<H: HttpPort + ?Sized, K: ClockPort + ?Sized> SyncHttpClient<'_, H, K> {
    /// Configures the transparency trust manifest enforced on online sync/auth reads.
    pub fn set_transparency_manifest(&mut self, manifest: Option<TransparencyTrustManifest>) {
        self.transparency_manifest = manifest.map(Arc::new);
    }

    /// Installs or clears the shared `Arc` Gate 3 [`TransparencyTrustManifest`].
    pub(crate) fn set_transparency_manifest_arc(
        &mut self,
        manifest: Option<Arc<TransparencyTrustManifest>>,
    ) {
        self.transparency_manifest = manifest;
    }

    /// Returns the configured transparency trust manifest, if online enforcement is enabled.
    #[must_use]
    pub fn transparency_manifest(&self) -> Option<&TransparencyTrustManifest> {
        self.transparency_manifest.as_deref()
    }

    /// Verified DEK inclusion coordinate cache populated from enforced responses.
    #[must_use]
    pub const fn transparency_coords(&self) -> &VerifiedTransparencyCoordsCache {
        &self.transparency_coords
    }

    /// Merges pre-verified DEK coordinates (e.g. from `WasmSyncRuntime`) into this client's cache.
    pub fn merge_transparency_coords(&mut self, other: &VerifiedTransparencyCoordsCache) {
        self.transparency_coords.merge_from(other);
    }

    /// Sends one step-machine [`HttpRequest`], attaching
    /// `X-Tearleads-Known-Checkpoints` and enforcing inbound `transparencyProof`
    /// (including overflow `/proofs/inclusion` and concurrent-pin
    /// `/proofs/consistency`) whenever a trust manifest is installed.
    ///
    /// # Errors
    /// Returns [`SyncError`] on transport, preparation, or transparency refusal.
    pub(crate) fn send_step_http_with_transparency(
        &mut self,
        storage: &mut dyn StoragePort,
        mut request: HttpRequest,
        now_iso: &str,
    ) -> Result<Result<HttpResponse, PortError>, SyncError> {
        let Some(manifest) = self.transparency_manifest.clone() else {
            return self.send_step_http_request(&request);
        };
        if request.headers.iter().any(|h| {
            h.name
                .eq_ignore_ascii_case(crate::transparency::KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER)
        }) {
            return self.send_step_http_request(&request);
        }
        // Tape/answered replays run inside `WasmSyncRuntime`, whose HTTP
        // boundary (`emit_send_http` / `enforce_inbound_transparency`) attaches
        // `X-Tearleads-Known-Checkpoints` after tape digesting and enforces
        // proofs outside the tape savepoint so replay digests never diverge.
        if let Some(tape) = self.http_mut().take_transparency_tape() {
            self.http_mut().restore_transparency_tape(tape);
            return self.send_step_http_request(&request);
        }
        let path_and_query = path_and_query_from_url(&request.url).to_owned();
        let in_flight = prepare_transparency_request_dyn(
            storage,
            &manifest,
            &mut request,
            &path_and_query,
            None,
        )?;
        let raw_outcome = self.send_step_http_request(&request)?;
        let Ok(resp) = raw_outcome else {
            return Ok(raw_outcome);
        };
        if let Some(flight) = in_flight
            && (200..300).contains(&resp.status)
        {
            if resp.body.is_empty() {
                return Err(SyncError::TransparencyProofRefused(Box::new(
                    KeyingRefusal::verification(
                        KeyingVerificationCode::MissingDependency,
                        "empty 2xx response on transparency-enforced route omitted transparencyProof",
                    ),
                )));
            }
            let parsed = parse_json_response_body(&resp)?;
            let now_ms = self.answered_at_ms();
            let iso = if now_iso.is_empty() {
                format_epoch_ms_iso_utc(now_ms)
            } else {
                now_iso.to_owned()
            };
            self.drive_transparency_verify_blocking(
                storage,
                manifest,
                flight,
                &parsed,
                now_ms / 1_000,
                iso,
            )?;
        }
        Ok(Ok(resp))
    }

    /// Sends a JSON request with Gate 3 transparency enforcement when a
    /// [`TransparencyTrustManifest`] is installed on this client.
    ///
    /// # Errors
    /// Returns [`SyncError`] on transport, HTTP error, or transparency failure.
    pub fn send_json_verified<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        method: HttpMethod,
        path_and_query: &str,
        body: Option<&Value>,
        authenticated: bool,
    ) -> Result<Value, SyncError> {
        with_storage_dyn(storage, |s| {
            self.send_json_verified_dyn(s, method, path_and_query, body, authenticated)
        })
    }

    /// Convenience verified JSON `GET`.
    ///
    /// # Errors
    /// Returns [`SyncError`] on transport, HTTP error, or transparency failure.
    pub fn get_json_verified<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        path_and_query: &str,
        authenticated: bool,
    ) -> Result<Value, SyncError> {
        self.send_json_verified(
            storage,
            HttpMethod::Get,
            path_and_query,
            None,
            authenticated,
        )
    }

    /// Convenience verified JSON `POST`.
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
        self.send_json_verified(
            storage,
            HttpMethod::Post,
            path_and_query,
            body,
            authenticated,
        )
    }

    /// Convenience verified JSON `PUT`.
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
        self.send_json_verified(
            storage,
            HttpMethod::Put,
            path_and_query,
            body,
            authenticated,
        )
    }

    /// Convenience verified JSON `DELETE`.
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
        self.send_json_verified(
            storage,
            HttpMethod::Delete,
            path_and_query,
            body,
            authenticated,
        )
    }

    #[inline(never)]
    fn send_json_verified_dyn(
        &mut self,
        storage: &mut dyn StoragePort,
        method: HttpMethod,
        path_and_query: &str,
        body: Option<&Value>,
        authenticated: bool,
    ) -> Result<Value, SyncError> {
        let Some(manifest) = self.transparency_manifest.clone() else {
            return self.send_json_with_prep_retry(method, path_and_query, body, authenticated);
        };
        // Tape/answered replays run inside `WasmSyncRuntime`, whose HTTP
        // boundary (`emit_send_http` / `enforce_inbound_transparency`) attaches
        // `X-Tearleads-Known-Checkpoints` after tape digesting and enforces
        // proofs outside the tape savepoint so replay digests never diverge.
        if let Some(tape) = self.http_mut().take_transparency_tape() {
            self.http_mut().restore_transparency_tape(tape);
            return self.send_json_with_headers_raw(
                method,
                path_and_query,
                body,
                authenticated,
                &[],
            );
        }
        let encoded_body = match body {
            Some(val) => serde_json::to_vec(val).map_err(|err| {
                SyncError::Protocol(format!("failed to encode request JSON: {err}"))
            })?,
            None => Vec::new(),
        };
        let mut headers = Vec::with_capacity(4);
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
        let mut request = HttpRequest {
            method,
            url: self.build_url(path_and_query),
            headers,
            body: encoded_body,
        };
        let in_flight = prepare_transparency_request_dyn(
            storage,
            &manifest,
            &mut request,
            extract_pathname(path_and_query),
            body,
        )?;
        let resp = self.send_step_http_request(&request)??;
        if resp.status == 202 {
            return Err(SyncError::Protocol(
                "unexpected 202 response without principal_history_preparation_pending".to_owned(),
            ));
        }
        if !(200..300).contains(&resp.status) {
            return Err(classify_http_error(&resp));
        }
        if resp.body.is_empty() {
            if in_flight.is_some() {
                return Err(SyncError::TransparencyProofRefused(Box::new(
                    KeyingRefusal::verification(
                        KeyingVerificationCode::MissingDependency,
                        "empty 2xx response on transparency-enforced route omitted transparencyProof",
                    ),
                )));
            }
            return Ok(Value::Null);
        }
        let parsed = parse_json_response_body(&resp)?;
        if let Some(flight) = in_flight {
            let now_ms = self.answered_at_ms();
            let now_iso = format_epoch_ms_iso_utc(now_ms);
            self.drive_transparency_verify_blocking(
                storage,
                manifest,
                flight,
                &parsed,
                now_ms / 1_000,
                now_iso,
            )?;
        }
        Ok(parsed)
    }

    #[inline(never)]
    fn drive_transparency_verify_blocking(
        &mut self,
        storage: &mut dyn StoragePort,
        manifest: Arc<TransparencyTrustManifest>,
        flight: crate::transparency::TransparencyInFlight,
        resp_body: &Value,
        now_unix_seconds: u64,
        now_iso: String,
    ) -> Result<(), SyncError> {
        let meta = WireVerifyMeta {
            api_origin: self.api_origin().to_owned(),
            bearer_token: self.session().map(|s| s.token.clone()),
            now_unix_seconds,
            now_iso,
        };
        let mut step =
            start_transparency_response_verify_dyn(storage, manifest, flight, resp_body, meta)?;
        loop {
            match step {
                WireVerifyStep::NotRequired => return Ok(()),
                WireVerifyStep::Complete {
                    verified,
                    obligation,
                    overflow_coords,
                } => {
                    self.transparency_coords.record_from_verified(
                        &obligation,
                        &verified,
                        &overflow_coords,
                    );
                    return Ok(());
                }
                WireVerifyStep::NeedFollowup { request, machine } => {
                    let sub_resp = match self.send_step_http_request(&request) {
                        Ok(Ok(resp)) => resp,
                        Ok(Err(port_err)) => {
                            let err = SyncError::Port(port_err);
                            return Err(if err.is_step_http_yield() {
                                err
                            } else {
                                SyncError::TransparencyFollowupFailed(Box::new(err))
                            });
                        }
                        Err(sync_err) => {
                            return Err(if sync_err.is_step_http_yield() {
                                sync_err
                            } else {
                                SyncError::TransparencyFollowupFailed(Box::new(sync_err))
                            });
                        }
                    };
                    step = machine.advance(storage, &sub_resp)?;
                }
            }
        }
    }
}
