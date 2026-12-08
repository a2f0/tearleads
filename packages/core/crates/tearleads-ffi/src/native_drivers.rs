//! Pure-Rust native port drivers for deterministic testing, headless CLI
//! harnesses, and `NativeHostRuntime` reference wiring.

use std::collections::VecDeque;
use std::time::{SystemTime, UNIX_EPOCH};

use tearleads_client::capabilities::HostCapabilities;
use tearleads_client::ports::{
    ClockPort, HostCapabilityPort, HttpPort, HttpRequest, HttpResponse, PortError, RngPort,
    SaveFileRequest, SqlQuery, SqlQueryResult, StoragePort, SubscriptionManagementOutcome,
    WebSocketFrame, WebSocketPort, WebSocketState,
};
use tearleads_core::hash::sha256_bytes;

use crate::native_host::native_host_capabilities;

/// Wall-clock [`ClockPort`] backed by [`SystemTime::now`].
#[derive(Debug, Clone, Copy, Default)]
pub struct SystemClock;

impl ClockPort for SystemClock {
    fn now_ms(&self) -> u64 {
        let millis = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_millis());
        u64::try_from(millis).unwrap_or(u64::MAX)
    }
}

/// Deterministic [`ClockPort`] for reproducible native tests and simulations.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ManualClock {
    now_ms: u64,
}

impl ManualClock {
    /// Creates a manual clock initialized to `now_ms`.
    #[must_use]
    pub const fn new(now_ms: u64) -> Self {
        Self { now_ms }
    }

    /// Advances the clock by `delta_ms` using saturating arithmetic.
    pub const fn advance_ms(&mut self, delta_ms: u64) {
        self.now_ms = self.now_ms.saturating_add(delta_ms);
    }
}

impl ClockPort for ManualClock {
    fn now_ms(&self) -> u64 {
        self.now_ms
    }
}

/// Deterministic SHA-256 counter-mode byte stream implementing [`RngPort`] for
/// reproducible native tests and simulations.
///
/// Not a cryptographic OS entropy source: production native hosts should supply
/// their platform `CSPRNG` (`SecRandomCopyBytes`, `getrandom`, `BCryptGenRandom`).
#[derive(Debug, Clone)]
pub struct DeterministicRng {
    seed: [u8; 32],
    counter: u64,
}

impl DeterministicRng {
    /// Creates a deterministic test RNG seeded from `seed`.
    #[must_use]
    pub fn from_seed(seed: &[u8]) -> Self {
        Self {
            seed: sha256_bytes(seed),
            counter: 0,
        }
    }
}

impl RngPort for DeterministicRng {
    fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), PortError> {
        let mut offset = 0;
        while offset < dest.len() {
            let mut input = [0_u8; 40];
            if let Some(slot) = input.get_mut(..32) {
                slot.copy_from_slice(&self.seed);
            }
            if let Some(slot) = input.get_mut(32..40) {
                slot.copy_from_slice(&self.counter.to_be_bytes());
            }
            self.counter = self.counter.saturating_add(1);
            let block = sha256_bytes(&input);
            let remaining = dest.len().saturating_sub(offset);
            let take = remaining.min(block.len());
            if let (Some(out_slot), Some(src_slot)) =
                (dest.get_mut(offset..offset + take), block.get(..take))
            {
                out_slot.copy_from_slice(src_slot);
            }
            offset = offset.saturating_add(take);
        }
        Ok(())
    }
}

/// In-memory recording [`StoragePort`] tracking executed statements and
/// queued mock responses/errors.
#[derive(Debug, Default)]
pub struct RecordingStoragePort {
    executed: Vec<SqlQuery>,
    queued_results: VecDeque<Result<SqlQueryResult, PortError>>,
}

impl RecordingStoragePort {
    /// Creates an empty recording storage port.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Enqueues the next result to return from [`StoragePort::exec`].
    pub fn push_result(&mut self, result: Result<SqlQueryResult, PortError>) {
        self.queued_results.push_back(result);
    }

    /// Returns all SQL queries executed in order.
    #[must_use]
    pub fn executed_queries(&self) -> &[SqlQuery] {
        &self.executed
    }
}

impl StoragePort for RecordingStoragePort {
    fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        self.executed.push(query.clone());
        match self.queued_results.pop_front() {
            Some(result) => result,
            None => Ok(SqlQueryResult::default()),
        }
    }
}

/// In-memory recording [`HttpPort`] tracking outgoing requests and queued
/// responses.
#[derive(Debug, Default)]
pub struct RecordingHttpPort {
    requests: Vec<HttpRequest>,
    queued_responses: VecDeque<Result<HttpResponse, PortError>>,
}

impl RecordingHttpPort {
    /// Creates an empty recording HTTP port.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Enqueues the next response to return from [`HttpPort::send`].
    pub fn push_response(&mut self, response: Result<HttpResponse, PortError>) {
        self.queued_responses.push_back(response);
    }

    /// Returns all outgoing HTTP requests recorded in order.
    #[must_use]
    pub fn recorded_requests(&self) -> &[HttpRequest] {
        &self.requests
    }
}

impl HttpPort for RecordingHttpPort {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        self.requests.push(request.clone());
        match self.queued_responses.pop_front() {
            Some(response) => response,
            None => Ok(HttpResponse {
                status: 200,
                headers: Vec::new(),
                body: Vec::new(),
            }),
        }
    }
}

/// In-memory recording [`WebSocketPort`] enforcing open-socket send invariants.
#[derive(Debug)]
pub struct RecordingWebSocketPort {
    state: WebSocketState,
    connected_urls: Vec<String>,
    sent_frames: Vec<WebSocketFrame>,
    close_events: Vec<(Option<u16>, Option<String>)>,
}

impl Default for RecordingWebSocketPort {
    fn default() -> Self {
        Self::new()
    }
}

impl RecordingWebSocketPort {
    /// Creates a closed recording WebSocket port.
    #[must_use]
    pub const fn new() -> Self {
        Self {
            state: WebSocketState::Closed,
            connected_urls: Vec::new(),
            sent_frames: Vec::new(),
            close_events: Vec::new(),
        }
    }

    /// Returns URLs passed to [`WebSocketPort::connect`].
    #[must_use]
    pub fn connected_urls(&self) -> &[String] {
        &self.connected_urls
    }

    /// Returns frames sent while the socket was open.
    #[must_use]
    pub fn sent_frames(&self) -> &[WebSocketFrame] {
        &self.sent_frames
    }

    /// Returns close `(code, reason)` tuples recorded in order.
    #[must_use]
    pub fn close_events(&self) -> &[(Option<u16>, Option<String>)] {
        &self.close_events
    }
}

impl WebSocketPort for RecordingWebSocketPort {
    fn state(&self) -> WebSocketState {
        self.state
    }

    fn connect(&mut self, url: &str) -> Result<(), PortError> {
        if url.trim().is_empty() {
            return Err(PortError::InvalidInput("WebSocket URL is empty".to_owned()));
        }
        self.connected_urls.push(url.to_owned());
        self.state = WebSocketState::Open;
        Ok(())
    }

    fn send(&mut self, frame: WebSocketFrame) -> Result<(), PortError> {
        if self.state != WebSocketState::Open {
            return Err(PortError::Unavailable("WebSocket is not open".to_owned()));
        }
        self.sent_frames.push(frame);
        Ok(())
    }

    fn close(&mut self, code: Option<u16>, reason: Option<&str>) {
        self.state = WebSocketState::Closed;
        self.close_events.push((code, reason.map(str::to_owned)));
    }
}

/// In-memory recording [`HostCapabilityPort`] enforcing declared capability flags.
#[derive(Debug)]
pub struct RecordingHostCapabilityPort {
    capabilities: HostCapabilities,
    saved_files: Vec<SaveFileRequest>,
    opened_management_urls: Vec<String>,
    cache_clears: usize,
}

impl Default for RecordingHostCapabilityPort {
    fn default() -> Self {
        Self::new(native_host_capabilities())
    }
}

impl RecordingHostCapabilityPort {
    /// Creates a recording host capability port with explicit `capabilities`.
    #[must_use]
    pub const fn new(capabilities: HostCapabilities) -> Self {
        Self {
            capabilities,
            saved_files: Vec::new(),
            opened_management_urls: Vec::new(),
            cache_clears: 0,
        }
    }

    /// Returns saved file requests recorded in order.
    #[must_use]
    pub fn saved_files(&self) -> &[SaveFileRequest] {
        &self.saved_files
    }

    /// Returns subscription management URLs opened in order.
    #[must_use]
    pub fn opened_management_urls(&self) -> &[String] {
        &self.opened_management_urls
    }

    /// Returns the number of native cache clears executed.
    #[must_use]
    pub const fn cache_clears(&self) -> usize {
        self.cache_clears
    }
}

impl HostCapabilityPort for RecordingHostCapabilityPort {
    fn capabilities(&self) -> HostCapabilities {
        self.capabilities
    }

    fn save_file(&mut self, request: &SaveFileRequest) -> Result<(), PortError> {
        if !self.capabilities.file_saver {
            return Err(PortError::Unavailable(
                "host does not declare file_saver capability".to_owned(),
            ));
        }
        self.saved_files.push(request.clone());
        Ok(())
    }

    fn open_subscription_management(
        &mut self,
        management_url: &str,
    ) -> Result<SubscriptionManagementOutcome, PortError> {
        if !self.capabilities.purchases && !self.capabilities.direct_checkout {
            return Err(PortError::Unavailable(
                "host does not declare billing management capability".to_owned(),
            ));
        }
        self.opened_management_urls.push(management_url.to_owned());
        Ok(if self.capabilities.purchases {
            SubscriptionManagementOutcome::NativeClosed
        } else {
            SubscriptionManagementOutcome::ExternalOpened
        })
    }

    fn clear_native_cache(&mut self) -> Result<(), PortError> {
        if !self.capabilities.native_cache_clear {
            return Err(PortError::Unavailable(
                "host does not declare native_cache_clear capability".to_owned(),
            ));
        }
        self.cache_clears = self.cache_clears.saturating_add(1);
        Ok(())
    }
}
