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

use crate::error::SimError;
use crate::rng::SimClock;
use crate::server_http::SimHttpPort;
use crate::server_types::SimServer;
use crate::server_ws::SimWebSocketPort;

/// Close code a browser reports for a socket that never opened or just died.
const ABNORMAL_CLOSE: u32 = 1006;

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
    http: SimHttpPort,
    socket: SimWebSocketPort,
    clock: SimClock,
    arrivals: VecDeque<Arrival>,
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
            http: SimHttpPort::new(name.to_owned(), Arc::clone(server), clock.clone()),
            socket: SimWebSocketPort::new(name.to_owned(), Arc::clone(server)),
            clock: clock.clone(),
            arrivals: VecDeque::new(),
            timers: BTreeMap::new(),
        }
    }

    pub(crate) fn http(&mut self) -> &mut SimHttpPort {
        &mut self.http
    }

    pub(crate) fn execute(&mut self, effect: Effect) -> Result<(), SimError> {
        match effect {
            Effect::SendHttp(send) => self.send_http(send)?,
            Effect::ConnectWebSocket(connect) => {
                self.socket.close(Some(1000), Some("reconnect"));
                // A close of the socket it replaces is no news of this one.
                self.arrivals
                    .retain(|arrival| !matches!(arrival, Arrival::SocketClosed(_)));
                if self.socket.connect(&connect.url).is_err() {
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

    /// The server handles a request when it is sent. Its answer waits for the
    /// device's turn, so requests of one device can overlap.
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
        self.arrivals.push_back(match self.http.send(&request) {
            Ok(response) => Arrival::HttpResponse(send.request_id, response),
            Err(err) => Arrival::HttpFailure(send.request_id, err.to_string()),
        });
        Ok(())
    }

    /// Takes the next thing that has arrived, without advancing time.
    pub(crate) fn next_arrival(&mut self) -> Option<Arrival> {
        if let Some(arrival) = self.arrivals.pop_front() {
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
    }

    /// Ends every connection and timer of a closed app.
    pub(crate) fn stop(&mut self) {
        self.cut();
        self.timers.clear();
    }
}
