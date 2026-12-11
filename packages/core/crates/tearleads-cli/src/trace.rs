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

use tearleads_client::ports::ClockPort;
use tearleads_host::clock_rng::{NativeClock, format_utc_iso_ms};

use crate::io_ctx::{CliIo, printable};
pub(crate) use crate::trace_http::TracingHttpPort;
#[cfg(test)]
pub(crate) use crate::trace_http::format_endpoint_label;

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

    pub(crate) fn next_request_id(&self) -> u64 {
        let Some(ref cell) = self.inner else {
            return 0;
        };
        let mut inner = cell.borrow_mut();
        inner.next_request_id = inner.next_request_id.saturating_add(1);
        inner.next_request_id
    }

    pub(crate) fn elapsed_now_ms(&self) -> u64 {
        self.inner
            .as_ref()
            .map_or(0, |cell| cell.borrow().elapsed_now_ms())
    }
}
