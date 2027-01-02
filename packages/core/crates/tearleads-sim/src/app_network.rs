//! Executes the engine's host effects over the simulated network, in the order
//! and with the rules of the app's effect runner
//! (`packages/client-sdk/src/sqlite/engine-worker/coLocatedRustSyncRunner.ts`).

use std::collections::{BTreeMap, VecDeque};
use std::sync::{Arc, Mutex};

use tearleads_client::ports::{
    HttpHeader, HttpMethod, HttpPort, HttpRequest, HttpResponse, WebSocketFrame, WebSocketPort,
    WebSocketState,
};
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::engine::v1::host_effect::Effect;
use tearleads_proto::engine::v1::send_web_socket_effect::Frame;

use crate::app_device::AppDevice;
use crate::app_rpc::rpc;
use crate::error::SimError;
use crate::rng::{SimClock, SimRng};
use crate::server_http::SimHttpPort;
use crate::server_types::SimServer;
use crate::server_ws::SimWebSocketPort;

/// Close code a browser reports for a socket that never opened or just died.
const ABNORMAL_CLOSE: u32 = 1006;

/// Order in which buffered HTTP arrivals are delivered to an [`AppDevice`].
#[derive(Debug, Default)]
pub enum HttpDeliveryMode {
    /// Deliver responses in the order requests were sent (default).
    #[default]
    Fifo,
    /// When multiple HTTP responses are buffered, deliver the newest first.
    ReverseResponses,
    /// When multiple HTTP responses are buffered, pick one deterministically
    /// using the provided seeded PRNG.
    SeededShuffle(SimRng),
}

/// Something the network has for the engine.
pub(crate) enum Arrival {
    HttpResponse(u64, HttpResponse),
    HttpFailure(u64, String),
    SocketOpened,
    SocketFrame(String),
    SocketClosed(u32),
    Timer(u64),
}

/// The network side of one running app device.
pub(crate) struct AppNetwork {
    http: Box<dyn HttpPort>,
    socket: SimWebSocketPort,
    /// Whether a socket can open. One that cannot closes at once.
    has_socket: bool,
    clock: SimClock,
    arrivals: VecDeque<Arrival>,
    /// Requests intercepted before hitting `SimServer`, for concurrent-race simulation.
    held_requests: VecDeque<(u64, HttpRequest)>,
    /// URL substrings whose matching outgoing HTTP requests are held before server execution.
    hold_route_substrings: Vec<String>,
    /// Ordering policy applied when multiple HTTP arrivals are buffered.
    delivery_mode: HttpDeliveryMode,
    /// Due time by timer ID.
    timers: BTreeMap<u64, u64>,
}

fn http_method(method: i32) -> Result<HttpMethod, SimError> {
    match pb::SyncHttpMethod::try_from(method) {
        Ok(pb::SyncHttpMethod::Get) => Ok(HttpMethod::Get),
        Ok(pb::SyncHttpMethod::Post) => Ok(HttpMethod::Post),
        Ok(pb::SyncHttpMethod::Put) => Ok(HttpMethod::Put),
        Ok(pb::SyncHttpMethod::Patch) => Ok(HttpMethod::Patch),
        Ok(pb::SyncHttpMethod::Delete) => Ok(HttpMethod::Delete),
        _ => Err(SimError::Internal(format!("unknown HTTP method {method}"))),
    }
}

impl AppNetwork {
    pub(crate) fn new(name: &str, server: &Arc<Mutex<SimServer>>, clock: &SimClock) -> Self {
        Self {
            http: Box::new(SimHttpPort::new(
                name.to_owned(),
                Arc::clone(server),
                clock.clone(),
            )),
            socket: SimWebSocketPort::new(name.to_owned(), Arc::clone(server)),
            has_socket: true,
            clock: clock.clone(),
            arrivals: VecDeque::new(),
            held_requests: VecDeque::new(),
            hold_route_substrings: Vec::new(),
            delivery_mode: HttpDeliveryMode::Fifo,
            timers: BTreeMap::new(),
        }
    }

    pub(crate) fn set_delivery_mode(&mut self, mode: HttpDeliveryMode) {
        self.delivery_mode = mode;
    }

    pub(crate) fn hold_requests_matching(&mut self, substring: &str) {
        self.hold_route_substrings.push(substring.to_owned());
    }

    pub(crate) fn clear_request_holds(&mut self) {
        self.hold_route_substrings.clear();
    }

    pub(crate) fn held_request_count(&self) -> usize {
        self.held_requests.len()
    }

    #[cfg(test)]
    pub(crate) fn held_request_bodies(&self) -> Vec<Vec<u8>> {
        self.held_requests
            .iter()
            .map(|(_, req)| req.body.clone())
            .collect()
    }

    /// Executes every held request against `SimServer` in FIFO (`reversed = false`)
    /// or LIFO (`reversed = true`) order and queues the resulting arrivals.
    pub(crate) fn release_held_requests(&mut self, reversed: bool) -> usize {
        let mut count = 0_usize;
        while let Some((request_id, request)) = if reversed {
            self.held_requests.pop_back()
        } else {
            self.held_requests.pop_front()
        } {
            self.dispatch_to_server(request_id, &request);
            count += 1;
        }
        count
    }

    fn dispatch_to_server(&mut self, request_id: u64, request: &HttpRequest) {
        self.arrivals.push_back(match self.http.send(request) {
            Ok(response) => Arrival::HttpResponse(request_id, response),
            Err(err) => Arrival::HttpFailure(request_id, err.to_string()),
        });
    }

    pub(crate) fn http(&mut self) -> &mut dyn HttpPort {
        &mut *self.http
    }

    /// Sends every later request through `http` instead.
    pub(crate) fn set_http(&mut self, http: Box<dyn HttpPort>) {
        self.http = http;
    }

    pub(crate) fn disable_socket(&mut self) {
        self.has_socket = false;
    }

    pub(crate) fn execute(&mut self, effect: Effect) -> Result<(), SimError> {
        match effect {
            Effect::SendHttp(send) => self.send_http(send)?,
            Effect::ConnectWebSocket(connect) => {
                self.socket.close(Some(1000), Some("reconnect"));
                // A close of the socket it replaces is no news of this one.
                self.arrivals
                    .retain(|arrival| !matches!(arrival, Arrival::SocketClosed(_)));
                if !self.has_socket || self.socket.connect(&connect.url).is_err() {
                    self.arrivals
                        .push_back(Arrival::SocketClosed(ABNORMAL_CLOSE));
                }
            }
            Effect::SendWebSocket(send) => {
                // The app drops a frame for a socket that is not open.
                if let Some(Frame::Text(text)) = &send.frame
                    && self.socket.state() == WebSocketState::Open
                    && self
                        .socket
                        .send(WebSocketFrame::Text(text.clone()))
                        .is_err()
                {
                    // Nor does it report a failed send: the close follows.
                    self.lose_socket();
                }
            }
            Effect::CloseWebSocket(_) => self.socket.close(None, None),
            Effect::ScheduleTimer(timer) => {
                let due = self.clock.cluster_ms().saturating_add(timer.delay_ms);
                self.timers.insert(timer.timer_id, due);
            }
            Effect::CancelTimer(timer) => {
                self.timers.remove(&timer.timer_id);
            }
            Effect::InvalidateSlices(_) => {}
        }
        Ok(())
    }

    /// The server handles a request when it is sent (unless a hold rule
    /// intercepts it for concurrent-race testing). Its answer waits for the
    /// device's turn, so requests of one device can overlap and arrive out of order.
    fn send_http(&mut self, mut send: pb::SendHttpEffect) -> Result<(), SimError> {
        let request = HttpRequest {
            method: http_method(send.method)?,
            url: std::mem::take(&mut send.url),
            headers: std::mem::take(&mut send.headers)
                .into_iter()
                .map(|mut header| HttpHeader {
                    name: std::mem::take(&mut header.name),
                    value: std::mem::take(&mut header.value),
                })
                .collect(),
            body: send.body.take().unwrap_or_default(),
        };
        if self
            .hold_route_substrings
            .iter()
            .any(|needle| request.url.contains(needle.as_str()))
        {
            self.held_requests.push_back((send.request_id, request));
            return Ok(());
        }
        self.dispatch_to_server(send.request_id, &request);
        Ok(())
    }

    fn pop_next_buffered_arrival(&mut self) -> Option<Arrival> {
        if self.arrivals.is_empty()
            || matches!(self.delivery_mode, HttpDeliveryMode::Fifo)
            || !matches!(
                self.arrivals.front(),
                Some(Arrival::HttpResponse(..) | Arrival::HttpFailure(..))
            )
        {
            return self.arrivals.pop_front();
        }
        let http_indices: Vec<usize> = self
            .arrivals
            .iter()
            .enumerate()
            .filter_map(|(idx, arrival)| {
                matches!(
                    arrival,
                    Arrival::HttpResponse(..) | Arrival::HttpFailure(..)
                )
                .then_some(idx)
            })
            .collect();
        if http_indices.len() <= 1 {
            return self.arrivals.pop_front();
        }
        let chosen_idx = match &mut self.delivery_mode {
            HttpDeliveryMode::Fifo => 0,
            HttpDeliveryMode::ReverseResponses => http_indices.last().copied().unwrap_or(0),
            HttpDeliveryMode::SeededShuffle(rng) => {
                let pick = usize::try_from(rng.next_u64()).unwrap_or(0) % http_indices.len();
                http_indices.get(pick).copied().unwrap_or(0)
            }
        };
        self.arrivals.remove(chosen_idx)
    }

    /// Takes the next thing that has arrived, without advancing time.
    pub(crate) fn next_arrival(&mut self) -> Option<Arrival> {
        if let Some(arrival) = self.pop_next_buffered_arrival() {
            return Some(arrival);
        }
        if self.socket.complete_handshake() {
            return Some(Arrival::SocketOpened);
        }
        if let Some(WebSocketFrame::Text(text)) = self.socket.pop_next_server_frame() {
            return Some(Arrival::SocketFrame(text));
        }
        let now = self.clock.cluster_ms();
        let next = self.timers.iter().min_by_key(|(id, due)| (**due, **id));
        let timer = next.filter(|(_, due)| **due <= now).map(|(id, _)| *id)?;
        self.timers.remove(&timer);
        Some(Arrival::Timer(timer))
    }

    pub(crate) fn next_timer_due(&self) -> Option<u64> {
        self.timers.values().min().copied()
    }

    /// Pops only the next buffered HTTP response or failure, leaving socket
    /// frames and timers undisturbed.
    pub(crate) fn pop_next_http_arrival(&mut self) -> Option<Arrival> {
        let idx = self.arrivals.iter().position(|arrival| {
            matches!(
                arrival,
                Arrival::HttpResponse(..) | Arrival::HttpFailure(..)
            )
        })?;
        self.arrivals.remove(idx)
    }

    /// Discards queued server WebSocket frames so a benchmark or harness can
    /// trigger an explicit document sync step directly.
    pub(crate) fn discard_pending_ws_frames(&mut self) {
        self.arrivals
            .retain(|arrival| !matches!(arrival, Arrival::SocketFrame(_)));
        while self.socket.pop_next_server_frame().is_some() {}
    }

    /// Closes the socket from the network side, and tells the engine.
    pub(crate) fn lose_socket(&mut self) {
        if self.socket.state() != WebSocketState::Closed {
            self.socket.force_drop();
            self.arrivals
                .push_back(Arrival::SocketClosed(ABNORMAL_CLOSE));
        }
    }

    /// Drops the socket and every answer still on its way. The engine hears
    /// nothing of them: the app tells it that it is offline instead.
    pub(crate) fn cut(&mut self) {
        self.socket.force_drop();
        self.arrivals.clear();
        self.held_requests.clear();
    }

    /// Ends every connection and timer of a closed app.
    pub(crate) fn stop(&mut self) {
        self.cut();
        self.timers.clear();
    }
}

impl AppDevice {
    /// Configures how buffered HTTP responses are ordered when delivered to this device.
    pub fn set_http_delivery_mode(&mut self, mode: HttpDeliveryMode) {
        self.network.set_delivery_mode(mode);
    }

    /// Holds outgoing HTTP requests whose URL contains `route_substring` before
    /// executing them on `SimServer`, enabling deterministic concurrent request races.
    pub fn hold_http_matching(&mut self, route_substring: &str) {
        self.network.hold_requests_matching(route_substring);
    }

    /// Stops holding future outgoing HTTP requests.
    pub fn clear_http_holds(&mut self) {
        self.network.clear_request_holds();
    }

    /// Number of outgoing HTTP requests currently held before server execution.
    #[must_use]
    pub fn held_http_count(&self) -> usize {
        self.network.held_request_count()
    }

    /// Releases all held HTTP requests to `SimServer` in FIFO order, returning how many ran.
    pub fn release_held_http(&mut self) -> usize {
        self.network.release_held_requests(false)
    }

    /// Releases all held HTTP requests to `SimServer` in reverse (LIFO) order,
    /// returning how many ran.
    pub fn release_held_http_reversed(&mut self) -> usize {
        self.network.release_held_requests(true)
    }

    /// Initial bearer token installed on this device at startup.
    #[must_use]
    pub fn initial_session_token(&self) -> &str {
        &self.session.token
    }

    pub(crate) fn deliver_arrival(&mut self, arrival: Arrival) -> Result<pb::SyncStatus, SimError> {
        match arrival {
            Arrival::HttpResponse(request_id, response) => self.sync_call(
                rpc!(Sync, SyncDeliverHttpResponse),
                &pb::SyncDeliverHttpResponseRequest {
                    request_id,
                    status: u32::from(response.status),
                    headers: response
                        .headers
                        .into_iter()
                        .map(|header| pb::SyncHttpHeader {
                            name: header.name,
                            value: header.value,
                        })
                        .collect(),
                    body: response.body,
                },
            ),
            Arrival::HttpFailure(request_id, message) => self.sync_call(
                rpc!(Sync, SyncDeliverHttpError),
                &pb::SyncDeliverHttpErrorRequest {
                    request_id,
                    message,
                    response_rejected: false,
                },
            ),
            Arrival::SocketOpened => {
                self.sync_call(rpc!(Sync, SyncOnWsOpen), &pb::SyncOnWsOpenRequest {})
            }
            Arrival::SocketFrame(text) => self.sync_call(
                rpc!(Sync, SyncOnWsFrame),
                &pb::SyncOnWsFrameRequest { text },
            ),
            Arrival::SocketClosed(code) => self.sync_call(
                rpc!(Sync, SyncOnWsClose),
                &pb::SyncOnWsCloseRequest { code: Some(code) },
            ),
            Arrival::Timer(timer_id) => self.sync_call(
                rpc!(Sync, SyncOnTimer),
                &pb::SyncOnTimerRequest { timer_id },
            ),
        }
    }

    /// Runs one `EngineSyncService/SyncStep` RPC and executes its emitted host effects.
    ///
    /// # Errors
    /// Returns [`SimError`] if the app is closed or the engine refuses the step.
    pub fn sync_step(&mut self) -> Result<pb::SyncStatus, SimError> {
        self.sync_call(rpc!(Sync, SyncStep), &pb::SyncStepRequest {})
    }

    /// Queues a document sync lane via `EngineSyncService/SyncRequestDocumentSync`
    /// without executing a step yet.
    ///
    /// # Errors
    /// Returns [`SimError`] if the app is closed or sync is not initialized.
    pub fn request_document_sync(
        &mut self,
        local_id: &str,
        document_id: &str,
    ) -> Result<pb::SyncStatus, SimError> {
        self.sync_call(
            rpc!(Sync, SyncRequestDocumentSync),
            &pb::SyncRequestDocumentSyncRequest {
                local_id: local_id.to_owned(),
                document_id: document_id.to_owned(),
                if_needed: false,
            },
        )
    }

    /// Delivers all buffered HTTP responses in FIFO order (ignoring
    /// [`Self::set_http_delivery_mode`]) to `EngineSyncService/SyncDeliverHttpResponse`
    /// (executing any follow-up `SendHttp` effects emitted by step machines) until no
    /// HTTP arrivals remain, returning the count delivered and the last [`pb::SyncStatus`].
    ///
    /// # Errors
    /// Returns [`SimError`] if an engine RPC fails or HTTP exchanges exceed the bound.
    pub fn deliver_pending_http(&mut self) -> Result<(usize, Option<pb::SyncStatus>), SimError> {
        const MAX_HTTP_DELIVERIES: usize = 64;
        let mut last_status = None;
        for delivered in 0..MAX_HTTP_DELIVERIES {
            let Some(arrival) = self.network.pop_next_http_arrival() else {
                return Ok((delivered, last_status));
            };
            last_status = Some(self.deliver_arrival(arrival)?);
        }
        Err(SimError::Internal(format!(
            "{}: exceeded {MAX_HTTP_DELIVERIES} chained HTTP deliveries in one sync cycle",
            self.name()
        )))
    }

    /// Discards queued server WebSocket frames without delivering them to the engine.
    pub fn discard_pending_ws_frames(&mut self) {
        self.network.discard_pending_ws_frames();
    }
}
