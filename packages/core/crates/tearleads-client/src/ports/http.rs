//! HTTP requests and responses that cross [`super::HttpPort`], with `Debug` output that is safe to log.

/// HTTP methods used by Tearleads API requests.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HttpMethod {
    /// HTTP `GET`.
    Get,
    /// HTTP `POST`.
    Post,
    /// HTTP `PUT`.
    Put,
    /// HTTP `PATCH`.
    Patch,
    /// HTTP `DELETE`.
    Delete,
}

/// One HTTP header key-value pair.
#[derive(Clone, PartialEq, Eq)]
pub struct HttpHeader {
    /// Header field name.
    pub name: String,
    /// Header field value.
    pub value: String,
}

tearleads_core::debug_fields! { |it| HttpHeader { name, value = it.shown_value() } }

/// Headers whose values are not credentials. `Debug` hides the value of any other.
const SHOWN_HEADERS: &[&str] = &[
    "accept",
    "content-length",
    "content-range",
    "content-type",
    "etag",
    "range",
    "retry-after",
    "server-timing",
    "x-tearleads-api-version",
];

impl HttpHeader {
    fn shown_value(&self) -> &str {
        let shown = SHOWN_HEADERS
            .iter()
            .any(|name| self.name.eq_ignore_ascii_case(name));
        if shown { &self.value } else { "[REDACTED]" }
    }
}

/// Outgoing HTTP request.
#[derive(Clone, PartialEq, Eq)]
pub struct HttpRequest {
    /// Request method.
    pub method: HttpMethod,
    /// Request path or absolute URL.
    pub url: String,
    /// Request headers.
    pub headers: Vec<HttpHeader>,
    /// Optional request body bytes.
    pub body: Vec<u8>,
}

// The query of a signed URL is a credential, and a body can hold one.
tearleads_core::debug_fields! { |it| HttpRequest {
    method, url = it.url.split('?').next().unwrap_or_default(), headers,
    body_length = it.body.len(), ..
} }

/// Incoming HTTP response.
#[derive(Clone, PartialEq, Eq)]
pub struct HttpResponse {
    /// HTTP status code (e.g. 200, 402, 409).
    pub status: u16,
    /// Response headers.
    pub headers: Vec<HttpHeader>,
    /// Response body bytes.
    pub body: Vec<u8>,
}

// A body can hold a credential.
tearleads_core::debug_fields! { |it| HttpResponse {
    status, headers, body_length = it.body.len(), ..
} }
