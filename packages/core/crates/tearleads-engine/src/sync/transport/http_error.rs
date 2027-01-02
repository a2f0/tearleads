//! HTTP response inspection and error classification helpers for [`SyncError`].

use serde_json::Value;
use tearleads_client::ports::{HttpHeader, HttpResponse, PortError};

use super::SyncError;
use crate::sync::http::json_body::parse_json_body;

/// Case-insensitive HTTP header lookup.
#[must_use]
pub fn find_header<'a>(headers: &'a [HttpHeader], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|h| h.name.eq_ignore_ascii_case(name))
        .map(|h| h.value.as_str())
}

pub(crate) fn parse_retry_after_ms(headers: &[HttpHeader]) -> Option<u64> {
    find_header(headers, "retry-after")
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .map(|secs| secs.saturating_mul(1_000))
}

fn non_json_content_type(headers: &[HttpHeader]) -> Option<&str> {
    let raw = find_header(headers, "content-type")?;
    let media_type = raw.split(';').next().unwrap_or("").trim();
    if media_type.is_empty()
        || media_type.eq_ignore_ascii_case("application/json")
        || media_type
            .len()
            .checked_sub(5)
            .and_then(|idx| media_type.get(idx..))
            .is_some_and(|suffix| suffix.eq_ignore_ascii_case("+json"))
    {
        return None;
    }
    Some(media_type)
}

/// Returns `true` when an HTTP response looks like a captive portal (`3xx`
/// redirect, or a `2xx` response with a non-JSON `Content-Type` and non-JSON
/// body). Non-JSON `4xx`/`5xx` answers stay status-classified.
#[must_use]
pub fn is_captive_portal_http_response(resp: &HttpResponse) -> bool {
    (300..400).contains(&resp.status)
        || ((200..300).contains(&resp.status)
            && non_json_content_type(&resp.headers).is_some()
            && parse_json_body(&resp.body).is_err())
}

/// Parses a JSON HTTP response body. When parsing fails on a response carrying
/// a non-JSON `Content-Type` (such as a captive portal or proxy HTML page),
/// classifies it as a transient [`PortError::Network`] failure rather than a
/// server protocol refusal.
pub(crate) fn parse_json_response_body(resp: &HttpResponse) -> Result<Value, SyncError> {
    match parse_json_body(&resp.body) {
        Ok(value) => Ok(value),
        Err(err) => {
            if let Some(media_type) = non_json_content_type(&resp.headers) {
                Err(SyncError::Port(PortError::Network(format!(
                    "unexpected non-JSON response ({media_type})"
                ))))
            } else {
                Err(err)
            }
        }
    }
}

/// What the body and the headers of an error response say.
pub(crate) struct HttpErrorParts {
    pub(crate) code: Option<String>,
    pub(crate) message: String,
    pub(crate) retry_after_ms: Option<u64>,
    pub(crate) body: Option<Value>,
}

impl HttpErrorParts {
    pub(crate) fn read(resp: &HttpResponse) -> Self {
        let body = crate::json_build::parse_json_slice(&resp.body).ok();
        let text = |field: &str| body.as_ref().and_then(|v| v.get(field));
        Self {
            code: text("code").and_then(Value::as_str).map(str::to_owned),
            message: text("error")
                .or_else(|| text("message"))
                .and_then(Value::as_str)
                .map_or_else(|| format!("HTTP {}", resp.status), str::to_owned),
            retry_after_ms: parse_retry_after_ms(&resp.headers),
            body,
        }
    }
}

pub(crate) fn classify_http_error(resp: &HttpResponse) -> SyncError {
    if (300..400).contains(&resp.status) {
        return SyncError::Port(PortError::Network(format!(
            "unexpected HTTP {} redirect",
            resp.status
        )));
    }
    let HttpErrorParts {
        code,
        message,
        retry_after_ms,
        body,
    } = HttpErrorParts::read(resp);

    #[cfg(feature = "billing")]
    if resp.status == 402 {
        let organization_id = body
            .as_ref()
            .and_then(|v| v.get("organizationId"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        return SyncError::payment_required(organization_id, message);
    }
    if resp.status == 403 && code.as_deref() == Some("account_deleted") {
        return SyncError::AccountDeleted(message);
    }
    if resp.status == 403 && code.as_deref() == Some("account_suspended") {
        return SyncError::AccountSuspended(message);
    }
    if matches!(
        (resp.status, code.as_deref()),
        (401, Some("two_factor_required" | "two_factor_invalid"))
            | (429, Some("two_factor_locked"))
    ) {
        return SyncError::two_factor_required(code.unwrap_or_default(), message, retry_after_ms);
    }

    SyncError::http_status(resp.status, code, message, retry_after_ms, body)
}
