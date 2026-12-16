//! Deterministic in-memory [`WebSocketPort`] backed by [`SimServer`]'s per-device
//! WebSocket mailbox, supporting controlled frame delivery, reordering,
//! duplication, drops, and abrupt disconnects.

use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tearleads_client::ports::{PortError, WebSocketFrame, WebSocketPort, WebSocketState};

use crate::server_types::SimServer;

/// Deterministic WebSocket port connecting one [`crate::device::SimDevice`] to [`SimServer`].
#[derive(Debug)]
pub struct SimWebSocketPort {
    device_id: String,
    server: Arc<Mutex<SimServer>>,
    state: WebSocketState,
    connected_urls: Vec<String>,
}

impl SimWebSocketPort {
    /// Creates a disconnected WebSocket port for `device_id`.
    #[must_use]
    pub fn new(device_id: String, server: Arc<Mutex<SimServer>>) -> Self {
        Self {
            device_id,
            server,
            state: WebSocketState::Closed,
            connected_urls: Vec::new(),
        }
    }

    /// Transitions a `Connecting` socket to `Open` (simulating TCP/WS handshake completion).
    pub fn complete_handshake(&mut self) -> bool {
        if self.state != WebSocketState::Connecting {
            return false;
        }
        self.state = WebSocketState::Open;
        if let Ok(mut srv) = self.server.lock() {
            srv.ws_sessions
                .entry(self.device_id.clone())
                .or_default()
                .connected = true;
        }
        true
    }

    /// Abruptly closes this socket from the network side.
    pub fn force_drop(&mut self) {
        self.state = WebSocketState::Closed;
        if let Ok(mut srv) = self.server.lock()
            && let Some(sess) = srv.ws_sessions.get_mut(&self.device_id)
        {
            sess.connected = false;
            sess.declared_containers.clear();
            sess.outbound_frames.clear();
            sess.observed_client_frames.clear();
        }
    }

    /// Pops the next queued server-to-client text frame, if open and non-empty.
    #[must_use]
    pub fn pop_next_server_frame(&self) -> Option<WebSocketFrame> {
        if self.state != WebSocketState::Open {
            return None;
        }
        let mut srv = self.server.lock().ok()?;
        let sess = srv.ws_sessions.get_mut(&self.device_id)?;
        sess.outbound_frames.pop_front().map(WebSocketFrame::Text)
    }

    /// All URLs connected by this port (for ticket/audit assertions).
    #[must_use]
    pub fn connected_urls(&self) -> &[String] {
        &self.connected_urls
    }
}

impl WebSocketPort for SimWebSocketPort {
    fn connect(&mut self, url: &str) -> Result<(), PortError> {
        let mut srv = self
            .server
            .lock()
            .map_err(|_| PortError::Io("sim server lock poisoned".to_owned()))?;
        if srv.faults.partitioned_devices.contains(&self.device_id) {
            return Err(PortError::Network(
                "simulated network partition on ws.connect".to_owned(),
            ));
        }
        let Some(ticket) = url.split("ticket=").nth(1) else {
            return Err(PortError::Io("missing ws ticket query".to_owned()));
        };
        if srv.ws_tickets.remove(ticket).is_none() {
            return Err(PortError::Io("invalid or reused ws ticket".to_owned()));
        }
        self.connected_urls.push(url.to_owned());
        self.state = WebSocketState::Connecting;
        Ok(())
    }

    fn send(&mut self, frame: WebSocketFrame) -> Result<(), PortError> {
        if self.state != WebSocketState::Open {
            return Err(PortError::Io("websocket not open".to_owned()));
        }
        let WebSocketFrame::Text(text) = frame else {
            return Err(PortError::Io("binary frame unsupported".to_owned()));
        };
        let mut srv = self
            .server
            .lock()
            .map_err(|_| PortError::Io("sim server lock poisoned".to_owned()))?;
        if srv.faults.partitioned_devices.contains(&self.device_id) {
            return Err(PortError::Io(
                "simulated network partition on ws.send".to_owned(),
            ));
        }
        let sess = srv.ws_sessions.entry(self.device_id.clone()).or_default();
        sess.observed_client_frames.push(text.clone());

        if let Ok(parsed) = serde_json::from_str::<Value>(&text)
            && let Some(msg_type) = parsed.get("type").and_then(Value::as_str)
        {
            let ids: Vec<String> = parsed
                .get("containerIds")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default();
            let decl_id = parsed
                .get("declarationId")
                .and_then(Value::as_str)
                .unwrap_or("decl-auto")
                .to_owned();
            match msg_type {
                "known_containers" => {
                    sess.declared_containers = ids.iter().cloned().collect();
                    let ack = json!({
                        "type": "known_containers_ack",
                        "declarationId": decl_id,
                        "containerIds": ids,
                    })
                    .to_string();
                    sess.outbound_frames.push_back(ack);
                }
                "known_containers.add" => {
                    sess.declared_containers.extend(ids.iter().cloned());
                    let ack = json!({
                        "type": "known_containers_ack",
                        "declarationId": decl_id,
                        "containerIds": ids,
                    })
                    .to_string();
                    sess.outbound_frames.push_back(ack);
                }
                "known_containers.remove" => {
                    for id in &ids {
                        sess.declared_containers.remove(id);
                    }
                    let ack = json!({
                        "type": "known_containers_ack",
                        "declarationId": decl_id,
                        "containerIds": ids,
                    })
                    .to_string();
                    sess.outbound_frames.push_back(ack);
                }
                _ => {}
            }
        }
        Ok(())
    }

    fn close(&mut self, _code: Option<u16>, _reason: Option<&str>) {
        self.force_drop();
    }

    fn state(&self) -> WebSocketState {
        self.state
    }
}
