//! Timestamped `--trace` / `TEARLEADS_TRACE=1` progress reporter and tracing
//! [`HttpPort`] decorator matching `packages/cli/src/trace.ts` and
//! `packages/cli/src/sdkTracing.ts`.
//!
//! When tracing is disabled, [`Tracer`] holds `None` and incurs zero heap
//! allocation, zero clock reads, and zero stderr output.

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::fmt;
use std::rc::Rc;
use std::time::Instant;

use tearleads_client::ports::{
    ClockPort, HttpHeader, HttpMethod, HttpPort, HttpRequest, HttpResponse, PortError,
};
use tearleads_host::clock_rng::{NativeClock, format_utc_iso_ms};

use crate::io_ctx::{CliIo, printable};

const SUMMARY_ENDPOINTS: usize = 10;

/// Formats a millisecond duration matching `packages/cli/src/trace.ts`:
/// `< 1000ms` as integer `Nms`, `>= 1000ms` as `S.SSs`.
#[must_use]
pub(crate) fn format_duration_ms(ms: u64) -> String {
    if ms < 1_000 {
        return format!("{ms}ms");
    }
    let hundredths = ms.saturating_add(5) / 10;
    format!("{}.{:02}s", hundredths / 100, hundredths % 100)
}

#[derive(Debug, Clone)]
struct PhaseTiming {
    name: String,
    duration_ms: u64,
}

#[derive(Debug, Default, Clone, Copy)]
struct EndpointTotals {
    count: u64,
    total_ms: u64,
}

enum ElapsedClock {
    Monotonic(Instant),
    #[cfg(test)]
    Synthetic(u64),
}

/// Live stderr sink used by [`Tracer`] in interactive CLI runs.
pub(crate) type TraceLineWriter = Box<dyn FnMut(&str)>;

struct TracerInner {
    wall_ms: Box<dyn Fn() -> u64>,
    elapsed: ElapsedClock,
    live_writer: Option<TraceLineWriter>,
    buffered_lines: Vec<String>,
    phases: Vec<PhaseTiming>,
    endpoints: BTreeMap<String, EndpointTotals>,
    next_request_id: u64,
}

impl TracerInner {
    fn wall_now_ms(&self) -> u64 {
        (self.wall_ms)()
    }

    fn elapsed_now_ms(&self) -> u64 {
        match &self.elapsed {
            ElapsedClock::Monotonic(started) => {
                u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX)
            }
            #[cfg(test)]
            ElapsedClock::Synthetic(started_ms) => self.wall_now_ms().saturating_sub(*started_ms),
        }
    }

    fn emit_line(&mut self, message: &str) {
        let wall_iso = format_utc_iso_ms(self.wall_now_ms());
        let elapsed_ms = self.elapsed_now_ms();
        let secs = elapsed_ms / 1_000;
        let millis = elapsed_ms % 1_000;
        let elapsed_str = format!("{secs}.{millis:03}");
        let prefix = format!("{wall_iso} +{elapsed_str:>8}s  ");
        for raw_line in message.split('\n') {
            let trimmed = raw_line.strip_suffix('\r').unwrap_or(raw_line);
            let full = format!("{prefix}{}", printable(trimmed));
            if let Some(writer) = self.live_writer.as_mut() {
                writer(&full);
            } else {
                self.buffered_lines.push(full);
            }
        }
    }
}

/// Shareable handle for `--trace` / `TEARLEADS_TRACE=1` progress and timing output.
#[derive(Clone, Default)]
pub(crate) struct Tracer {
    inner: Option<Rc<RefCell<TracerInner>>>,
}

impl fmt::Debug for Tracer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Tracer")
            .field("enabled", &self.is_enabled())
            .finish()
    }
}

impl Tracer {
    /// Creates a zero-overhead disabled tracer.
    #[must_use]
    pub(crate) const fn disabled() -> Self {
        Self { inner: None }
    }

    /// Creates a production tracer using [`NativeClock`] for UTC timestamps and
    /// [`Instant`] for monotonic elapsed durations.
    #[must_use]
    pub(crate) fn for_io(enabled: bool, live_writer: Option<TraceLineWriter>) -> Self {
        if !enabled {
            return Self::disabled();
        }
        Self {
            inner: Some(Rc::new(RefCell::new(TracerInner {
                wall_ms: Box::new(|| NativeClock.now_ms()),
                elapsed: ElapsedClock::Monotonic(Instant::now()),
                live_writer,
                buffered_lines: Vec::new(),
                phases: Vec::new(),
                endpoints: BTreeMap::new(),
                next_request_id: 0,
            }))),
        }
    }

    /// Creates a deterministic tracer driven by `now_ms` for unit tests.
    #[cfg(test)]
    #[must_use]
    pub(crate) fn with_synthetic_clock(
        enabled: bool,
        now_ms: impl Fn() -> u64 + 'static,
        live_writer: Option<TraceLineWriter>,
    ) -> Self {
        if !enabled {
            return Self::disabled();
        }
        let started = now_ms();
        Self {
            inner: Some(Rc::new(RefCell::new(TracerInner {
                wall_ms: Box::new(now_ms),
                elapsed: ElapsedClock::Synthetic(started),
                live_writer,
                buffered_lines: Vec::new(),
                phases: Vec::new(),
                endpoints: BTreeMap::new(),
                next_request_id: 0,
            }))),
        }
    }

    /// Returns `true` when tracing is active.
    #[must_use]
    pub(crate) const fn is_enabled(&self) -> bool {
        self.inner.is_some()
    }

    /// Writes one timestamped trace message (splitting multi-line text into one
    /// timestamped line per line).
    pub(crate) fn event(&self, message: &str) {
        if let Some(ref cell) = self.inner {
            cell.borrow_mut().emit_line(message);
        }
    }

    /// Measures and logs start/completion (or failure) around `work`.
    ///
    /// # Errors
    /// Propagates any error returned by `work`.
    pub(crate) fn span<T, E>(
        &self,
        name: &str,
        work: impl FnOnce() -> Result<T, E>,
    ) -> Result<T, E> {
        let Some(ref cell) = self.inner else {
            return work();
        };
        let span_start = {
            let mut inner = cell.borrow_mut();
            let now = inner.elapsed_now_ms();
            inner.emit_line(&format!("{name} ..."));
            now
        };
        match work() {
            Ok(val) => {
                let mut inner = cell.borrow_mut();
                let ms = inner.elapsed_now_ms().saturating_sub(span_start);
                inner.phases.push(PhaseTiming {
                    name: name.to_owned(),
                    duration_ms: ms,
                });
                inner.emit_line(&format!("{name} done in {}", format_duration_ms(ms)));
                Ok(val)
            }
            Err(err) => {
                let mut inner = cell.borrow_mut();
                let ms = inner.elapsed_now_ms().saturating_sub(span_start);
                inner.phases.push(PhaseTiming {
                    name: format!("{name} (failed)"),
                    duration_ms: ms,
                });
                inner.emit_line(&format!("{name} failed after {}", format_duration_ms(ms)));
                Err(err)
            }
        }
    }

    /// Records one API request's duration under `endpoint` for the final summary.
    pub(crate) fn record_request(&self, endpoint: &str, duration_ms: u64) {
        if let Some(ref cell) = self.inner {
            let mut inner = cell.borrow_mut();
            let entry = inner.endpoints.entry(endpoint.to_owned()).or_default();
            entry.count = entry.count.saturating_add(1);
            entry.total_ms = entry.total_ms.saturating_add(duration_ms);
        }
    }

    /// Emits total duration, per-phase timings, and the top slowest API endpoints.
    pub(crate) fn summary(&self) {
        let Some(ref cell) = self.inner else {
            return;
        };
        let mut inner = cell.borrow_mut();
        let total_ms = inner.elapsed_now_ms();
        inner.emit_line(&format!("summary: total {}", format_duration_ms(total_ms)));
        let phases = inner.phases.clone();
        for phase in &phases {
            inner.emit_line(&format!(
                "  phase {}: {}",
                phase.name,
                format_duration_ms(phase.duration_ms)
            ));
        }
        let mut rows: Vec<(String, EndpointTotals)> = inner
            .endpoints
            .iter()
            .map(|(k, v)| (k.clone(), *v))
            .collect();
        rows.sort_by(|a, b| b.1.total_ms.cmp(&a.1.total_ms).then_with(|| a.0.cmp(&b.0)));
        let total_requests: u64 = rows.iter().map(|(_, r)| r.count).sum();
        inner.emit_line(&format!(
            "  {total_requests} API request(s) across {} endpoint(s)",
            rows.len()
        ));
        for (endpoint, row) in rows.into_iter().take(SUMMARY_ENDPOINTS) {
            let avg_ms = row
                .total_ms
                .saturating_add(row.count / 2)
                .checked_div(row.count)
                .unwrap_or(0);
            inner.emit_line(&format!(
                "  {endpoint}: {}x, {} total, {} avg",
                row.count,
                format_duration_ms(row.total_ms),
                format_duration_ms(avg_ms)
            ));
        }
    }

    /// Flushes any buffered trace lines (when no live stderr writer is active)
    /// into `io.write_stderr_line`.
    pub(crate) fn flush<I: CliIo>(&self, io: &mut I) {
        let Some(ref cell) = self.inner else {
            return;
        };
        let lines: Vec<String> = {
            let mut inner = cell.borrow_mut();
            std::mem::take(&mut inner.buffered_lines)
        };
        for line in lines {
            let _ = io.write_stderr_line(&line);
        }
    }

    fn next_request_id(&self) -> u64 {
        let Some(ref cell) = self.inner else {
            return 0;
        };
        let mut inner = cell.borrow_mut();
        inner.next_request_id = inner.next_request_id.saturating_add(1);
        inner.next_request_id
    }

    fn elapsed_now_ms(&self) -> u64 {
        self.inner
            .as_ref()
            .map_or(0, |cell| cell.borrow().elapsed_now_ms())
    }
}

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
    let raw_path = if let Some(rest) = url.strip_prefix(api_origin) {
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
