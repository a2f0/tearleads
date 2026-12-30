//! Preparation-retry HTTP send loops for [`super::SyncHttpClient`].

use serde_json::Value;
use tearleads_client::ports::{
    ClockPort, HttpHeader, HttpMethod, HttpPort, HttpRequest, HttpResponse,
};

use super::json_body::parse_json_body;
use super::{SyncHttpClient, build_json_headers, encode_optional_json_body};
use crate::sync::SyncError;
use crate::sync::transport::error::{classify_http_error, parse_json_response_body};
use crate::sync::transport::http_preparation::{is_prep_pending, prep_retry_delay_ms};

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

impl<H: HttpPort + ?Sized, K: ClockPort + ?Sized> SyncHttpClient<'_, H, K> {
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
        self.send_json_with_headers(method, path_and_query, body, authenticated, &[])
    }

    pub(crate) fn send_json_with_headers(
        &mut self,
        method: HttpMethod,
        path_and_query: &str,
        body: Option<&Value>,
        authenticated: bool,
        extra_headers: &[HttpHeader],
    ) -> Result<Value, SyncError> {
        let has_known_checkpoints = extra_headers.iter().any(|h| {
            h.name
                .eq_ignore_ascii_case(crate::transparency::KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER)
        });
        if self.transparency_manifest.is_some()
            && !has_known_checkpoints
            && crate::transparency::classify_transparency_route(method, path_and_query).is_some()
        {
            return Err(SyncError::Protocol(format!(
                "unverified HTTP helper called for transparency-enforced route ({method:?} {})",
                crate::transparency::extract_pathname(path_and_query),
            )));
        }
        self.send_json_with_headers_raw(method, path_and_query, body, authenticated, extra_headers)
    }

    pub(super) fn send_json_with_headers_raw(
        &mut self,
        method: HttpMethod,
        path_and_query: &str,
        body: Option<&Value>,
        authenticated: bool,
        extra_headers: &[HttpHeader],
    ) -> Result<Value, SyncError> {
        let encoded_body = encode_optional_json_body(body)?;
        let url = self.build_url(path_and_query);
        let mut prep_state = PrepAttemptState::Initial;

        loop {
            let bearer = authenticated.then(|| self.bearer_header()).transpose()?;
            let headers = build_json_headers(body.is_some(), bearer, extra_headers);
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
}
