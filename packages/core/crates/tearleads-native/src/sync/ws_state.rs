//! Explicit closed WebSocket transport state machine and foreground dial
//! helper shared by [`super::worker`] and [`super::cold_start`].

use std::collections::BTreeMap;
use std::sync::atomic::AtomicUsize;
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use tearleads_client::ports::{PortError, WebSocketPort as _, WebSocketState};
use tearleads_host::ws_port::NativeWebSocketPort;
use tearleads_proto::engine::v1 as pb;

use super::events::{EpochEventSink, NativePushEvent};
use super::proto::validate_ws_url_for_origin;
use super::runtime::{CompletedWsDial, DriverShared};
use super::worker::{CallbackDispatch, disconnect_ws_and_bump, dispatch_engine_callback};
use crate::engine_entry::NativeEngineEntry;

pub(crate) const MAX_WS_FRAMES_PER_POLL: usize = 64;
const WS_POLL_INTERVAL_MS: u64 = 15;
const MAX_IDLE_TIMER_WAIT_MS: u64 = 500;

pub(crate) fn compute_loop_wait(has_ws: bool, next_timer: Option<Instant>) -> Option<Duration> {
    let now = Instant::now();
    let timer_wait = next_timer.map(|at| {
        at.checked_duration_since(now)
            .unwrap_or(Duration::ZERO)
            .min(Duration::from_millis(MAX_IDLE_TIMER_WAIT_MS))
    });
    match (has_ws, timer_wait) {
        (true, Some(t)) => Some(t.min(Duration::from_millis(WS_POLL_INTERVAL_MS))),
        (true, None) => Some(Duration::from_millis(WS_POLL_INTERVAL_MS)),
        (false, Some(t)) => Some(t),
        (false, None) => None,
    }
}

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
            Self::Open(port) if port.state() == WebSocketState::Open => Some(port.as_mut()),
            Self::Open(_) | Self::Disconnected | Self::Dialing { .. } => None,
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

/// Invokes `on_panic` if a worker thread unwinds before calling [`Self::disarm`].
pub(crate) struct PanicFallback<F: FnOnce()>(Option<F>);

impl<F: FnOnce()> PanicFallback<F> {
    pub(crate) const fn new(on_panic: F) -> Self {
        Self(Some(on_panic))
    }

    pub(crate) fn disarm(mut self) {
        self.0 = None;
    }
}

impl<F: FnOnce()> Drop for PanicFallback<F> {
    fn drop(&mut self) {
        if let Some(f) = self.0.take() {
            f();
        }
    }
}

fn finish_ws_dial(
    shared: &Arc<Mutex<DriverShared>>,
    wake: &Arc<Condvar>,
    generation: u64,
    ws_gen: u64,
    result: Result<NativeWebSocketPort, PortError>,
) {
    if let Ok(mut guard) = shared.lock() {
        if guard.shutdown || guard.generation != generation || guard.ws_generation != ws_gen {
            drop(guard);
            if let Ok(mut open_port) = result {
                open_port.close(Some(1000), Some("stale_dial"));
            }
            return;
        }
        guard.completed_ws_dial.push_back(CompletedWsDial {
            generation,
            ws_generation: ws_gen,
            result,
        });
        wake.notify_all();
    } else if let Ok(mut open_port) = result {
        open_port.close(Some(1000), Some("driver_gone"));
    }
}

pub(crate) fn spawn_ws_dial(
    state: &mut DriverLoopState,
    shared: &Arc<Mutex<DriverShared>>,
    wake: &Arc<Condvar>,
    generation: u64,
    url: String,
) {
    state.close_socket_local(Some(1000), Some("reconnect"));
    let (ws_gen, timeout, pinned_origin) = {
        let Ok(mut guard) = shared.lock() else {
            return;
        };
        if guard.shutdown || guard.generation != generation {
            return;
        }
        let next_ws_gen = guard.bump_ws_generation();
        (
            next_ws_gen,
            guard.ws_connect_timeout,
            guard.http_port.as_ref().map(|p| p.api_origin().to_owned()),
        )
    };
    state.ws = WsTransportState::Dialing { ws_gen };
    let origin_check = match pinned_origin.as_deref() {
        Some(origin) => validate_ws_url_for_origin(&url, origin),
        None => Err(
            "Native sync WebSocket origin is not configured; call SyncInit or pass apiOrigin."
                .to_owned(),
        ),
    };
    if let Err(msg) = origin_check {
        enqueue_ws_dial_error(
            shared,
            wake,
            generation,
            ws_gen,
            PortError::InvalidInput(msg),
        );
        return;
    }
    let worker_shared = Arc::clone(shared);
    let worker_wake = Arc::clone(wake);
    let spawn_res = thread::Builder::new()
        .name("tearleads-ws-dial".to_owned())
        .spawn(move || {
            let panic_shared = Arc::clone(&worker_shared);
            let panic_wake = Arc::clone(&worker_wake);
            let fallback = PanicFallback::new(move || {
                finish_ws_dial(
                    &panic_shared,
                    &panic_wake,
                    generation,
                    ws_gen,
                    Err(PortError::Network(
                        "Native sync WebSocket dial thread panicked.".to_owned(),
                    )),
                );
            });
            let mut port = NativeWebSocketPort::with_timeout(timeout);
            let result = port.connect(&url).map(|()| port);
            fallback.disarm();
            finish_ws_dial(&worker_shared, &worker_wake, generation, ws_gen, result);
        });
    if let Err(err) = spawn_res {
        enqueue_ws_dial_error(
            shared,
            wake,
            generation,
            ws_gen,
            PortError::Network(format!("Failed to spawn WebSocket dial thread: {err}")),
        );
    }
}

fn enqueue_ws_dial_error(
    shared: &Arc<Mutex<DriverShared>>,
    wake: &Arc<Condvar>,
    generation: u64,
    ws_gen: u64,
    err: PortError,
) {
    if let Ok(mut guard) = shared.lock()
        && !guard.shutdown
        && guard.generation == generation
        && guard.ws_generation == ws_gen
    {
        guard.completed_ws_dial.push_back(CompletedWsDial {
            generation,
            ws_generation: ws_gen,
            result: Err(err),
        });
        wake.notify_all();
    }
}

pub(crate) fn handle_ws_dial_result(
    entry: &Arc<NativeEngineEntry>,
    state: &mut DriverLoopState,
    shared: &Arc<Mutex<DriverShared>>,
    wake: &Arc<Condvar>,
    events: &EpochEventSink,
    dial: CompletedWsDial,
) {
    let is_live = shared.lock().is_ok_and(|g| {
        !g.shutdown && g.generation == dial.generation && g.ws_generation == dial.ws_generation
    });
    let expecting = matches!(
        state.ws,
        WsTransportState::Dialing { ws_gen } if ws_gen == dial.ws_generation
    );
    if !is_live || !expecting {
        if let Ok(mut ws) = dial.result {
            ws.close(Some(1000), Some("stale_dial"));
        }
        return;
    }
    match dial.result {
        Ok(port) => {
            state.ws = WsTransportState::Open(Box::new(port));
            if !matches!(
                dispatch_engine_callback(
                    entry,
                    shared,
                    wake,
                    events,
                    dial.generation,
                    "tearleads.engine.v1.EngineSyncService/SyncOnWsOpen",
                    &pb::SyncOnWsOpenRequest {},
                ),
                CallbackDispatch::Delivered(_)
            ) {
                let _ = disconnect_ws_and_bump(state, shared, Some(1000), Some("ws_open_rejected"));
            }
        }
        Err(err) => {
            state.ws = WsTransportState::Disconnected;
            events.push(NativePushEvent::SyncTrace {
                message: format!("WebSocket open failed: {err}"),
            });
            let _ = dispatch_engine_callback(
                entry,
                shared,
                wake,
                events,
                dial.generation,
                "tearleads.engine.v1.EngineSyncService/SyncOnWsClose",
                &pb::SyncOnWsCloseRequest { code: Some(1006) },
            );
        }
    }
}
