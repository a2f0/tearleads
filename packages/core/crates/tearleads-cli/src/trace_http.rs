//! [`HttpPort`] tracing decorator and safe API endpoint template redaction
//! for [`crate::trace::Tracer`].

use std::fmt;

use tearleads_client::ports::{
    HttpHeader, HttpMethod, HttpPort, HttpRequest, HttpResponse, PortError,
};

use crate::trace::{Tracer, format_duration_ms};

/// [`HttpPort`] wrapper that emits per-request trace events and aggregates
/// per-endpoint timings on [`Tracer`] when enabled (zero overhead when disabled).
pub(crate) struct TracingHttpPort<P: HttpPort> {
    inner: P,
    api_origin: String,
    tracer: Tracer,
}

impl<P: HttpPort> fmt::Debug for TracingHttpPort<P> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TracingHttpPort")
            .field("api_origin", &self.api_origin)
            .field("tracing_enabled", &self.tracer.is_enabled())
            .finish_non_exhaustive()
    }
}

impl<P: HttpPort> TracingHttpPort<P> {
    /// Wraps `inner` with request tracing bound to `api_origin` and `tracer`.
    #[must_use]
    pub(crate) fn new(inner: P, api_origin: impl Into<String>, tracer: Tracer) -> Self {
        Self {
            inner,
            api_origin: api_origin.into(),
            tracer,
        }
    }
}

impl<P: HttpPort> HttpPort for TracingHttpPort<P> {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        if !self.tracer.is_enabled() {
            return self.inner.send(request);
        }
        let id = self.tracer.next_request_id();
        let endpoint = format_endpoint_label(request.method, &request.url, &self.api_origin);
        let started_ms = self.tracer.elapsed_now_ms();
        self.tracer.event(&format!("api #{id} -> {endpoint}"));
        let result = self.inner.send(request);
        let ms = self.tracer.elapsed_now_ms().saturating_sub(started_ms);
        self.tracer.record_request(&endpoint, ms);
        match &result {
            Ok(resp) => {
                let outcome = if (200..300).contains(&resp.status) {
                    "succeeded".to_owned()
                } else {
                    format!("http {}", resp.status)
                };
                let timing_detail = format_server_timing(&resp.headers);
                self.tracer.event(&format!(
                    "api #{id} <- {endpoint} {outcome} in {}{timing_detail}",
                    format_duration_ms(ms)
                ));
            }
            Err(_) => {
                self.tracer.event(&format!(
                    "api #{id} <- {endpoint} error in {}",
                    format_duration_ms(ms)
                ));
            }
        }
        result
    }
}

fn method_str(method: HttpMethod) -> &'static str {
    match method {
        HttpMethod::Get => "GET",
        HttpMethod::Post => "POST",
        HttpMethod::Put => "PUT",
        HttpMethod::Patch => "PATCH",
        HttpMethod::Delete => "DELETE",
    }
}

/// Converts a raw HTTP request URL into a safe, query-free endpoint template
/// (`METHOD /path/template`) so dynamic IDs and signed-URL secrets never leak
/// into stderr traces and requests aggregate cleanly in the summary.
#[must_use]
pub(crate) fn format_endpoint_label(method: HttpMethod, url: &str, api_origin: &str) -> String {
    let verb = method_str(method);
    let trimmed_origin = api_origin.trim_end_matches('/');
    let same_origin_rest = url
        .strip_prefix(trimmed_origin)
        .filter(|rest| rest.is_empty() || rest.starts_with(['/', '?', '#']));
    let raw_path = if let Some(rest) = same_origin_rest {
        rest
    } else if url.starts_with('/') {
        url
    } else {
        // Cross-origin URL (e.g. signed R2/S3 blob download): never log path/query tokens.
        return format!("{verb} /blobs/signed-url");
    };
    let path_only = raw_path.split(['?', '#']).next().unwrap_or("/");
    let normalized = normalize_api_path_template(path_only);
    format!("{verb} {normalized}")
}

fn normalize_api_path_template(path: &str) -> String {
    let segments: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    match segments.as_slice() {
        ["auth", "device-states", _] => "/auth/device-states/:userId".to_owned(),
        ["auth", "user-identity", _] => "/auth/user-identity/:userId".to_owned(),
        ["principals", _, _, "policy"] => "/principals/:type/:id/policy".to_owned(),
        ["principals", _, _, "policy", "member-envelopes"] => {
            "/principals/:type/:id/policy/member-envelopes".to_owned()
        }
        ["organizations", _, rest @ ..] => {
            let mut parts = vec!["organizations", ":id"];
            parts.extend(
                rest.iter()
                    .map(|s| if is_opaque_id_segment(s) { ":id" } else { *s }),
            );
            format!("/{}", parts.join("/"))
        }
        ["containers", _, "kek-log"] => "/containers/:id/kek-log".to_owned(),
        ["documents", _, "sync"] => "/documents/:id/sync".to_owned(),
        ["documents", _, "dek-log"] => "/documents/:id/dek-log".to_owned(),
        ["documents", _, "attachments"] => "/documents/:id/attachments".to_owned(),
        ["documents", _, "purge"] => "/documents/:id/purge".to_owned(),
        ["blobs", _, "download"] => "/blobs/:id/download".to_owned(),
        ["blobs", _, "bytes"] => "/blobs/:id/bytes".to_owned(),
        ["blobs", _, "content"] => "/blobs/:id/content".to_owned(),
        [] => "/".to_owned(),
        other => {
            let parts: Vec<&str> = other
                .iter()
                .map(|s| if is_opaque_id_segment(s) { ":id" } else { *s })
                .collect();
            format!("/{}", parts.join("/"))
        }
    }
}

fn is_opaque_id_segment(seg: &str) -> bool {
    let b = seg.as_bytes();
    let is_uuid = b.len() == 36
        && b.iter().enumerate().all(|(i, &c)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                c == b'-'
            } else {
                c.is_ascii_hexdigit()
            }
        });
    let is_hex = b.len() >= 16 && b.iter().all(u8::is_ascii_hexdigit);
    let has_digit_id = !matches!(seg, "v1" | "v2")
        && b.iter().any(u8::is_ascii_digit)
        && b.iter()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'));
    is_uuid || is_hex || has_digit_id
}

fn format_server_timing(headers: &[HttpHeader]) -> String {
    let mut total_ms: Option<u64> = None;
    let mut db_ms: Option<u64> = None;
    for header in headers {
        if !header.name.eq_ignore_ascii_case("server-timing") {
            continue;
        }
        for metric in header.value.split(',') {
            let mut parts = metric.split(';').map(str::trim);
            let Some(name) = parts.next() else { continue };
            let Some(ms) =
                parts.find_map(|p| parse_rounded_ms(p.strip_prefix("dur=")?.trim_matches('"')))
            else {
                continue;
            };
            if name.eq_ignore_ascii_case("total") {
                total_ms = Some(ms);
            } else if name.eq_ignore_ascii_case("db") {
                db_ms = Some(ms);
            }
        }
    }
    let mut parts = Vec::new();
    if let Some(ms) = total_ms {
        parts.push(format!("server {}", format_duration_ms(ms)));
    }
    if let Some(ms) = db_ms {
        parts.push(format!("db {}", format_duration_ms(ms)));
    }
    if parts.is_empty() {
        String::new()
    } else {
        format!(" ({})", parts.join(", "))
    }
}

fn parse_rounded_ms(raw: &str) -> Option<u64> {
    let (whole_s, frac_s) = raw.trim().split_once('.').unwrap_or((raw.trim(), ""));
    if whole_s.is_empty()
        || !whole_s.bytes().all(|b| b.is_ascii_digit())
        || !frac_s.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let whole: u64 = whole_s.parse().ok()?;
    let round_up = frac_s.bytes().next().is_some_and(|b| b >= b'5');
    Some(whole.saturating_add(u64::from(round_up)))
}
