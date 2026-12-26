//! Bounded `Condvar`-notified push-event queue bridging asynchronous native
//! Rust sync driver callbacks to host pollers (`tearleads_native_engine_poll_events`).

use std::collections::{BTreeSet, VecDeque};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_proto::Message as _;
use tearleads_proto::engine::v1 as pb;

/// Upper bound on buffered push events so a suspended `WebView` cannot cause
/// unbounded native memory growth.
pub(crate) const MAX_QUEUED_EVENTS: usize = 1024;
/// Upper bound on a single `poll_events` wait duration (`30s`).
pub(crate) const MAX_POLL_TIMEOUT_MS: u32 = 30_000;

/// Outcome tag for `httpMetric` `finish` push events.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum HttpMetricOutcome {
    Succeeded,
    Failed,
    Cancelled,
}

impl HttpMetricOutcome {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }
}

/// Structured push event drained by `tearleads_native_engine_poll_events`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum NativePushEvent {
    /// One or more `ViewModel` slices changed and should be re-read.
    InvalidateSlices { slice_keys: Vec<String> },
    /// Updated Protobuf `tearleads.engine.v1.SyncStatus` (effects stripped).
    SyncStatus {
        status_proto_base64: String,
        /// Must never be evicted during backpressure coalescing because a
        /// caller may be awaiting its workflow result.
        preserve_on_coalesce: bool,
    },
    /// Server returned HTTP 402 naming an organization whose sync is paused.
    PaymentRequired { organization_id: String },
    /// Sync HTTP request started.
    HttpMetricStart {
        request_id: u64,
        method: String,
        url: String,
    },
    /// Sync HTTP request finished.
    HttpMetricFinish {
        request_id: u64,
        method: String,
        url: String,
        outcome: HttpMetricOutcome,
        status: Option<u16>,
        server_timing: Option<String>,
    },
    /// Non-fatal sync driver error message.
    SyncError { message: String },
    /// Diagnostic sync transport trace message.
    SyncTrace { message: String },
}

impl NativePushEvent {
    /// Encodes a [`pb::SyncStatus`] (with `effects` cleared) into a
    /// [`NativePushEvent::SyncStatus`].
    #[must_use]
    pub(crate) fn from_sync_status(status: &pb::SyncStatus) -> Self {
        let mut stripped = status.clone();
        stripped.effects.clear();
        let preserve_on_coalesce = stripped.last_workflow_result.is_some()
            || !stripped.cancelled_workflow_results.is_empty();
        Self::SyncStatus {
            status_proto_base64: encode_canonical_base64(&stripped.encode_to_vec()),
            preserve_on_coalesce,
        }
    }

    fn to_json_value(&self) -> Value {
        match self {
            Self::InvalidateSlices { slice_keys } => json!({
                "type": "invalidateSlices",
                "sliceKeys": slice_keys,
            }),
            Self::SyncStatus {
                status_proto_base64,
                ..
            } => json!({
                "type": "syncStatus",
                "statusProtoBase64": status_proto_base64,
            }),
            Self::PaymentRequired { organization_id } => json!({
                "type": "paymentRequired",
                "organizationId": organization_id,
            }),
            Self::HttpMetricStart {
                request_id,
                method,
                url,
            } => json!({
                "type": "httpMetric",
                "event": {
                    "phase": "start",
                    "requestId": request_id,
                    "method": method,
                    "url": url,
                },
            }),
            Self::HttpMetricFinish {
                request_id,
                method,
                url,
                outcome,
                status,
                server_timing,
            } => {
                let mut ev = serde_json::Map::new();
                ev.insert("phase".to_owned(), Value::String("finish".to_owned()));
                ev.insert("requestId".to_owned(), json!(request_id));
                ev.insert("method".to_owned(), Value::String(method.clone()));
                ev.insert("url".to_owned(), Value::String(url.clone()));
                ev.insert(
                    "outcome".to_owned(),
                    Value::String(outcome.as_str().to_owned()),
                );
                if let Some(code) = status {
                    ev.insert("status".to_owned(), json!(code));
                }
                if let Some(timing) = server_timing {
                    ev.insert("serverTiming".to_owned(), Value::String(timing.clone()));
                }
                json!({
                    "type": "httpMetric",
                    "event": Value::Object(ev),
                })
            }
            Self::SyncError { message } => json!({
                "type": "syncError",
                "message": message,
            }),
            Self::SyncTrace { message } => json!({
                "type": "syncTrace",
                "message": message,
            }),
        }
    }
}

#[derive(Debug, Default)]
struct QueueInner {
    events: VecDeque<NativePushEvent>,
    /// Dirty slice keys kept outside the capped `events` ring so slice
    /// invalidations are never lost under backpressure.
    dirty_slices: BTreeSet<String>,
    closed: bool,
    epoch: u64,
}

impl QueueInner {
    fn is_empty(&self) -> bool {
        self.events.is_empty() && self.dirty_slices.is_empty()
    }

    fn drain_events(&mut self) -> Vec<NativePushEvent> {
        let mut drained: Vec<NativePushEvent> = self.events.drain(..).collect();
        if !self.dirty_slices.is_empty() {
            drained.push(NativePushEvent::InvalidateSlices {
                slice_keys: std::mem::take(&mut self.dirty_slices).into_iter().collect(),
            });
        }
        drained
    }

    fn push_bounded(&mut self, event: NativePushEvent) {
        if self.closed {
            return;
        }
        if let NativePushEvent::InvalidateSlices { slice_keys } = event {
            self.dirty_slices.extend(slice_keys);
            return;
        }
        if let NativePushEvent::PaymentRequired { organization_id } = &event
            && self.events.iter().any(|existing| {
                matches!(
                    existing,
                    NativePushEvent::PaymentRequired { organization_id: id }
                        if id == organization_id
                )
            })
        {
            return;
        }
        if self.events.len() >= MAX_QUEUED_EVENTS {
            self.evict_one_for_backpressure();
        }
        if self.events.len() < MAX_QUEUED_EVENTS {
            self.events.push_back(event);
        }
    }

    fn evict_one_for_backpressure(&mut self) {
        // 1. Drop oldest telemetry/trace event first.
        if let Some(pos) = self.events.iter().position(|e| {
            matches!(
                e,
                NativePushEvent::HttpMetricStart { .. }
                    | NativePushEvent::HttpMetricFinish { .. }
                    | NativePushEvent::SyncTrace { .. }
            )
        }) {
            let _ = self.events.remove(pos);
            return;
        }
        // 2. Drop oldest non-workflow SyncStatus snapshot (newer status supersedes it).
        if let Some(pos) = self.events.iter().position(|e| {
            matches!(
                e,
                NativePushEvent::SyncStatus {
                    preserve_on_coalesce: false,
                    ..
                }
            )
        }) {
            let _ = self.events.remove(pos);
            return;
        }
        // 3. Last resort: drop oldest non-protected event (InvalidateSlices entries
        // are already merged eagerly by `push_bounded`).
        if let Some(pos) = self.events.iter().position(|e| {
            !matches!(
                e,
                NativePushEvent::SyncStatus {
                    preserve_on_coalesce: true,
                    ..
                } | NativePushEvent::PaymentRequired { .. }
            )
        }) {
            let _ = self.events.remove(pos);
        }
    }
}

/// Thread-safe, `Condvar`-notified queue of [`NativePushEvent`]s.
#[derive(Debug, Default)]
pub(crate) struct PushEventQueue {
    inner: Mutex<QueueInner>,
    ready: Condvar,
}

impl PushEventQueue {
    #[cfg(test)]
    pub(crate) fn new() -> Self {
        Self {
            inner: Mutex::new(QueueInner {
                events: VecDeque::new(),
                dirty_slices: BTreeSet::new(),
                closed: false,
                epoch: 1,
            }),
            ready: Condvar::new(),
        }
    }

    pub(crate) fn new_closed() -> Self {
        Self {
            inner: Mutex::new(QueueInner {
                events: VecDeque::new(),
                dirty_slices: BTreeSet::new(),
                closed: true,
                epoch: 0,
            }),
            ready: Condvar::new(),
        }
    }

    #[cfg(test)]
    pub(crate) fn push(&self, event: NativePushEvent) {
        let Ok(mut guard) = self.inner.lock() else {
            return;
        };
        guard.push_bounded(event);
        self.ready.notify_all();
    }

    pub(crate) fn push_for_epoch(&self, expected_epoch: u64, event: NativePushEvent) {
        let Ok(mut guard) = self.inner.lock() else {
            return;
        };
        if guard.closed || guard.epoch != expected_epoch {
            return;
        }
        guard.push_bounded(event);
        self.ready.notify_all();
    }

    pub(crate) fn reopen(&self) -> u64 {
        if let Ok(mut guard) = self.inner.lock() {
            guard.closed = false;
            guard.epoch = guard.epoch.saturating_add(1);
            guard.events.clear();
            guard.dirty_slices.clear();
            self.ready.notify_all();
            guard.epoch
        } else {
            0
        }
    }

    pub(crate) fn close_for_epoch(&self, expected_epoch: u64) {
        if let Ok(mut guard) = self.inner.lock()
            && guard.epoch == expected_epoch
            && !guard.closed
        {
            guard.closed = true;
            self.ready.notify_all();
        }
    }

    pub(crate) fn close(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.closed = true;
            self.ready.notify_all();
        }
    }

    /// Blocks up to `timeout` waiting for events on `expected_epoch`, returning
    /// `(drained_events, closed)`. Immediately returns `([], true)` without
    /// draining when `expected_epoch == 0` or the queue has already advanced to
    /// a different epoch (preventing stale pollers between polls from stealing
    /// events belonging to a reconfigured driver).
    pub(crate) fn poll(
        &self,
        expected_epoch: u64,
        timeout: Duration,
    ) -> (Vec<NativePushEvent>, bool) {
        if expected_epoch == 0 {
            return (Vec::new(), true);
        }
        let Ok(mut guard) = self.inner.lock() else {
            return (Vec::new(), true);
        };
        if guard.epoch != expected_epoch {
            return (Vec::new(), true);
        }
        if guard.is_empty() && !guard.closed && !timeout.is_zero() {
            let deadline = Instant::now() + timeout;
            while guard.is_empty() && !guard.closed && guard.epoch == expected_epoch {
                let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                    break;
                };
                if remaining.is_zero() {
                    break;
                }
                match self.ready.wait_timeout(guard, remaining) {
                    Ok((next, _)) => guard = next,
                    Err(_) => return (Vec::new(), true),
                }
            }
        }
        if guard.epoch != expected_epoch {
            return (Vec::new(), true);
        }
        let drained = guard.drain_events();
        let closed = guard.closed;
        (drained, closed)
    }
}

/// Epoch-scoped handle to a [`PushEventQueue`] owned by one [`super::runtime::NativeSyncDriver`]
/// instance. Pushes and closes are ignored once the queue advances past `epoch`,
/// preventing detached worker threads from leaking stale events into a newer driver.
#[derive(Debug, Clone)]
pub(crate) struct EpochEventSink {
    queue: Arc<PushEventQueue>,
    epoch: u64,
}

impl EpochEventSink {
    pub(crate) const fn new(queue: Arc<PushEventQueue>, epoch: u64) -> Self {
        Self { queue, epoch }
    }

    pub(crate) const fn epoch(&self) -> u64 {
        self.epoch
    }

    pub(crate) fn push(&self, event: NativePushEvent) {
        self.queue.push_for_epoch(self.epoch, event);
    }

    pub(crate) fn close(&self) {
        self.queue.close_for_epoch(self.epoch);
    }
}

/// Serializes a drained batch of push events for `tearleads_native_engine_poll_events`.
#[must_use]
pub(crate) fn encode_poll_response_json(
    events: &[NativePushEvent],
    epoch: u64,
    closed: bool,
) -> Vec<u8> {
    let encoded: Vec<Value> = events.iter().map(NativePushEvent::to_json_value).collect();
    serde_json::to_vec(&json!({
        "closed": closed,
        "epoch": epoch,
        "events": encoded,
    }))
    .unwrap_or_else(|_| b"{\"closed\":true,\"epoch\":0,\"events\":[]}".to_vec())
}
