//! Explicit closed WebSocket transport state machine shared by the foreground
//! [`super::worker`] loop and headless [`super::cold_start`] runner.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::AtomicUsize;
use std::time::Instant;

use tearleads_client::ports::{WebSocketPort as _, WebSocketState};
use tearleads_host::ws_port::NativeWebSocketPort;

/// Closed transport state for a native sync WebSocket connection.
pub(crate) enum WsTransportState {
    Disconnected,
    Dialing { ws_gen: u64 },
    Open(Box<NativeWebSocketPort>),
}

impl WsTransportState {
    pub(crate) fn is_open(&self) -> bool {
        matches!(self, Self::Open(port) if port.state() == WebSocketState::Open)
    }

    pub(crate) fn open_port_mut(&mut self) -> Option<&mut NativeWebSocketPort> {
        match self {
            Self::Open(port) => Some(port.as_mut()),
            Self::Disconnected | Self::Dialing { .. } => None,
        }
    }

    pub(crate) fn close_and_disconnect(&mut self, code: Option<u16>, reason: Option<&str>) {
        if let Self::Open(mut port) = std::mem::replace(self, Self::Disconnected) {
            port.close(code, reason);
        }
    }
}

pub(crate) struct DriverLoopState {
    pub(crate) ws: WsTransportState,
    pub(crate) timers: BTreeMap<u64, Instant>,
    pub(crate) http_workers_active: Arc<AtomicUsize>,
}

impl DriverLoopState {
    pub(crate) fn new() -> Self {
        Self {
            ws: WsTransportState::Disconnected,
            timers: BTreeMap::new(),
            http_workers_active: Arc::new(AtomicUsize::new(0)),
        }
    }

    pub(crate) fn close_socket_local(&mut self, code: Option<u16>, reason: Option<&str>) {
        self.ws.close_and_disconnect(code, reason);
    }

    pub(crate) fn reset_transport(&mut self) {
        self.timers.clear();
        self.close_socket_local(Some(1000), Some("driver_reset"));
    }
}
