//! Public handle API and shared coordination state for the in-process native
//! Rust sync effect driver (`NativeSyncDriver`).
//!
//! Lock hierarchy (strictly acyclic):
//! `NativeEngineEntry::instance` -> `DriverShared` -> (leaf, never calls back
//! into `instance` or joins threads). `PushEventQueue` is an independent leaf.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, Weak};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use tearleads_client::ports::{HttpMethod, HttpResponse, PortError};
use tearleads_host::http_port::{DEFAULT_HTTP_TIMEOUT_SECS, NativeHttpConfig, NativeHttpPort};
use tearleads_host::ws_port::{DEFAULT_WS_CONNECT_TIMEOUT_SECS, NativeWebSocketPort};
use tearleads_proto::engine::v1 as pb;

use super::events::{EpochEventSink, NativePushEvent, PushEventQueue};
use super::http::{emit_cancelled_metric, spawn_logout_http_detached};
use super::proto::{
    SyncStatusResponseShape, classify_method_sync_shape, decode_rpc_request,
    extract_and_strip_sync_status, is_rpc_response_ok, parse_sync_init_origin,
    parse_sync_set_online, peek_rpc_method,
};
use super::worker::run_driver_loop;
use super::ws_state::PanicFallback;
use crate::engine_entry::NativeEngineEntry;

const MIN_TIMEOUT_MS: u64 = 1_000;
const MAX_TIMEOUT_MS: u64 = 120_000;

/// Configuration parsed from `tearleads_native_engine_enable_native_sync`.
#[derive(Debug, Clone)]
pub(crate) struct NativeSyncDriverConfig {
    pub(crate) enabled: bool,
    pub(crate) api_origin: Option<String>,
    pub(crate) http_timeout: Duration,
    pub(crate) ws_connect_timeout: Duration,
}

impl NativeSyncDriverConfig {
    pub(crate) fn parse_json(raw: &[u8]) -> Result<Self, String> {
        let value: serde_json::Value = serde_json::from_slice(raw)
            .map_err(|err| format!("Invalid native sync config JSON: {err}"))?;
        let obj = value
            .as_object()
            .ok_or_else(|| "Native sync config must be a JSON object.".to_owned())?;
        let enabled = obj
            .get("enabled")
            .and_then(serde_json::Value::as_bool)
            .ok_or_else(|| "Native sync config requires boolean 'enabled'.".to_owned())?;
        let api_origin = obj
            .get("apiOrigin")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let http_timeout_ms = obj
            .get("httpTimeoutMs")
            .and_then(serde_json::Value::as_u64)
            .unwrap_or(DEFAULT_HTTP_TIMEOUT_SECS * 1_000)
            .clamp(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
        let ws_timeout_ms = obj
            .get("wsConnectTimeoutMs")
            .and_then(serde_json::Value::as_u64)
            .unwrap_or(DEFAULT_WS_CONNECT_TIMEOUT_SECS * 1_000)
            .clamp(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
        Ok(Self {
            enabled,
            api_origin,
            http_timeout: Duration::from_millis(http_timeout_ms),
            ws_connect_timeout: Duration::from_millis(ws_timeout_ms),
        })
    }
}

pub(crate) enum DriverCommand {
    ResetTransport,
    ApplyEffects {
        generation: u64,
        effects: Vec<pb::HostEffect>,
    },
}

pub(crate) struct CompletedHttp {
    pub(crate) generation: u64,
    pub(crate) request_id: u64,
    pub(crate) method: HttpMethod,
    pub(crate) method_label: &'static str,
    pub(crate) url: String,
    pub(crate) cancel: Arc<AtomicBool>,
    pub(crate) result: Result<HttpResponse, PortError>,
}

pub(crate) struct CompletedWsDial {
    pub(crate) generation: u64,
    pub(crate) ws_generation: u64,
    pub(crate) result: Result<NativeWebSocketPort, PortError>,
}

pub(crate) struct DriverShared {
    pub(crate) generation: u64,
    pub(crate) ws_generation: u64,
    pub(crate) shutdown: bool,
    pub(crate) engine_online: bool,
    pub(crate) http_timeout: Duration,
    pub(crate) ws_connect_timeout: Duration,
    pub(crate) http_port: Option<Arc<NativeHttpPort>>,
    pub(crate) in_flight_http: BTreeMap<u64, Arc<AtomicBool>>,
    pub(crate) commands: VecDeque<DriverCommand>,
    pub(crate) completed_http: VecDeque<CompletedHttp>,
    pub(crate) completed_ws_dial: VecDeque<CompletedWsDial>,
}

impl DriverShared {
    pub(crate) fn new(config: &NativeSyncDriverConfig) -> Result<Self, String> {
        let http_port = match config.api_origin.as_deref() {
            Some(origin) => Some(build_http_port(origin, config.http_timeout)?),
            None => None,
        };
        Ok(Self {
            generation: 1,
            ws_generation: 0,
            shutdown: false,
            engine_online: true,
            http_timeout: config.http_timeout,
            ws_connect_timeout: config.ws_connect_timeout,
            http_port,
            in_flight_http: BTreeMap::new(),
            commands: VecDeque::new(),
            completed_http: VecDeque::new(),
            completed_ws_dial: VecDeque::new(),
        })
    }

    pub(crate) fn cancel_in_flight_http(&mut self) {
        for flag in self.in_flight_http.values() {
            flag.store(true, Ordering::Release);
        }
        self.in_flight_http.clear();
    }

    pub(crate) fn bump_ws_generation(&mut self) -> u64 {
        self.ws_generation = self.ws_generation.saturating_add(1);
        self.completed_ws_dial.clear();
        self.ws_generation
    }

    pub(crate) fn bump_generation_and_reset(&mut self, events: &EpochEventSink) -> u64 {
        self.generation = self.generation.saturating_add(1);
        self.ws_generation = self.ws_generation.saturating_add(1);
        self.cancel_in_flight_http();
        self.commands.clear();
        for dropped in self.completed_http.drain(..) {
            emit_cancelled_metric(
                events,
                dropped.request_id,
                dropped.method_label,
                dropped.url,
            );
        }
        self.completed_ws_dial.clear();
        self.commands.push_back(DriverCommand::ResetTransport);
        self.generation
    }
}

pub(crate) fn build_http_port(
    api_origin: &str,
    timeout: Duration,
) -> Result<Arc<NativeHttpPort>, String> {
    let mut cfg = NativeHttpConfig::new(api_origin).map_err(|err| err.to_string())?;
    cfg.timeout = timeout;
    NativeHttpPort::new(cfg)
        .map(Arc::new)
        .map_err(|err| err.to_string())
}

fn split_status_effects(
    is_logout: bool,
    effects: Vec<pb::HostEffect>,
) -> (
    Vec<pb::HostEffect>,
    Vec<pb::SendHttpEffect>,
    BTreeSet<String>,
) {
    let mut transport_effects = Vec::with_capacity(effects.len());
    let mut logout_http_effects = Vec::new();
    let mut invalidated = BTreeSet::new();
    for effect in effects {
        match effect.effect {
            Some(pb::host_effect::Effect::InvalidateSlices(inv)) => {
                invalidated.extend(inv.slice_keys);
            }
            Some(pb::host_effect::Effect::SendHttp(http_eff)) if is_logout => {
                logout_http_effects.push(http_eff);
            }
            Some(_) => transport_effects.push(effect),
            None => {}
        }
    }
    (transport_effects, logout_http_effects, invalidated)
}

struct ProtoTransitionOutcome {
    should_wake: bool,
    logout_launch: Option<(Option<Arc<NativeHttpPort>>, u64)>,
    init_origin_error: Option<String>,
}

/// Active in-process native sync driver attached to a [`NativeEngineEntry`].
pub(crate) struct NativeSyncDriver {
    shared: Arc<Mutex<DriverShared>>,
    wake: Arc<Condvar>,
    events: EpochEventSink,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl NativeSyncDriver {
    pub(crate) fn start(
        entry: Weak<NativeEngineEntry>,
        queue: Arc<PushEventQueue>,
        initial_shared: DriverShared,
    ) -> Result<Self, String> {
        let shared = Arc::new(Mutex::new(initial_shared));
        let wake = Arc::new(Condvar::new());
        let epoch = queue.reopen();
        let sink = EpochEventSink::new(queue, epoch);
        let worker_shared = Arc::clone(&shared);
        let worker_wake = Arc::clone(&wake);
        let worker_events = sink.clone();
        let handle = match thread::Builder::new()
            .name("tearleads-native-sync".to_owned())
            .spawn(move || {
                let exit_shared = Arc::clone(&worker_shared);
                let exit_events = worker_events.clone();
                // Runs on both normal exit and panic so pollers always wake with
                // `closed: true` and `on_proto_call_completed` stops stripping effects.
                let _on_exit = PanicFallback::new(move || {
                    if let Ok(mut g) = exit_shared.lock() {
                        g.shutdown = true;
                    }
                    exit_events.close();
                });
                run_driver_loop(&entry, &worker_shared, &worker_wake, &worker_events);
            }) {
            Ok(h) => h,
            Err(err) => {
                sink.close();
                return Err(format!("Failed to spawn native sync driver thread: {err}"));
            }
        };
        Ok(Self {
            shared,
            wake,
            events: sink,
            worker: Mutex::new(Some(handle)),
        })
    }

    pub(crate) const fn epoch(&self) -> u64 {
        self.events.epoch()
    }

    /// Atomically processes a completed `proto_call` while the caller still
    /// holds `entry.instance.lock()`, ensuring lifecycle transitions (`SyncInit`,
    /// `SyncSetOnline(false)`, `SyncLogout`, `ClearSession`) and effect
    /// scheduling are strictly serialized with engine execution and skipped
    /// whenever the RPC returned an error.
    pub(crate) fn on_proto_call_completed(
        &self,
        request_bytes: &[u8],
        response_bytes: &[u8],
    ) -> Option<Vec<u8>> {
        let method = peek_rpc_method(request_bytes)?;
        if method == "tearleads.engine.v1.EngineSystemService/ClearSession" {
            if is_rpc_response_ok(response_bytes)
                && let Ok(mut guard) = self.shared.lock()
                && !guard.shutdown
            {
                guard.http_port = None;
                let _ = guard.bump_generation_and_reset(&self.events);
                self.wake.notify_all();
            }
            return None;
        }
        if classify_method_sync_shape(method) == SyncStatusResponseShape::None {
            return None;
        }
        let (status, stripped_bytes) = extract_and_strip_sync_status(method, response_bytes)?;
        let workflow_status_push = (status.last_workflow_result.is_some()
            || !status.cancelled_workflow_results.is_empty())
        .then(|| NativePushEvent::from_sync_status(&status));

        let is_logout = method == "tearleads.engine.v1.EngineSyncService/SyncLogout";
        let (transport_effects, logout_http_effects, invalidated) =
            split_status_effects(is_logout, status.effects);
        let decoded_req = matches!(
            method,
            "tearleads.engine.v1.EngineSyncService/SyncInit"
                | "tearleads.engine.v1.EngineSyncService/SyncSetOnline"
        )
        .then(|| decode_rpc_request(request_bytes))
        .flatten();
        let outcome = self.apply_proto_call_transition(
            method,
            decoded_req.as_ref().map(|r| r.payload.as_slice()),
            status.lifecycle,
            status.active_http_request_ids.is_empty(),
            transport_effects,
            !logout_http_effects.is_empty(),
        )?;
        if let Some(message) = outcome.init_origin_error {
            self.events.push(NativePushEvent::SyncError { message });
        }
        if let Some((logout_port, logout_gen)) = outcome.logout_launch {
            for http_eff in &logout_http_effects {
                spawn_logout_http_detached(
                    &self.shared,
                    &self.wake,
                    &self.events,
                    logout_port.clone(),
                    logout_gen,
                    http_eff,
                );
            }
        }
        if outcome.should_wake {
            self.wake.notify_all();
        }
        if !invalidated.is_empty() {
            self.events.push(NativePushEvent::InvalidateSlices {
                slice_keys: invalidated.into_iter().collect(),
            });
        }
        if let Some(ev) = workflow_status_push {
            self.events.push(ev);
        }
        Some(stripped_bytes)
    }

    fn apply_proto_call_transition(
        &self,
        method: &str,
        decoded_payload: Option<&[u8]>,
        lifecycle: i32,
        no_active_http: bool,
        transport_effects: Vec<pb::HostEffect>,
        has_logout_http: bool,
    ) -> Option<ProtoTransitionOutcome> {
        let mut guard = self.shared.lock().ok()?;
        if guard.shutdown {
            return None;
        }
        let mut should_wake = false;
        let mut logout_launch = None;
        let mut init_origin_error = None;
        match method {
            "tearleads.engine.v1.EngineSyncService/SyncInit" => {
                guard.http_port =
                    decoded_payload
                        .and_then(parse_sync_init_origin)
                        .and_then(
                            |origin| match build_http_port(&origin, guard.http_timeout) {
                                Ok(port) => Some(port),
                                Err(err) => {
                                    init_origin_error =
                                        Some(format!("Invalid SyncInit apiOrigin: {err}"));
                                    None
                                }
                            },
                        );
                guard.engine_online = true;
                let _ = guard.bump_generation_and_reset(&self.events);
                should_wake = true;
            }
            "tearleads.engine.v1.EngineSyncService/SyncSetOnline" => {
                if lifecycle != i32::from(pb::SyncLifecycle::LoggedOut)
                    && let Some(online) = decoded_payload.and_then(parse_sync_set_online)
                {
                    let was_online = guard.engine_online;
                    guard.engine_online = online;
                    if !online && was_online && no_active_http {
                        let _ = guard.bump_generation_and_reset(&self.events);
                        should_wake = true;
                    }
                }
            }
            "tearleads.engine.v1.EngineSyncService/SyncLogout"
                if has_logout_http || !transport_effects.is_empty() || no_active_http =>
            {
                let logout_port = guard.http_port.clone();
                let next_gen = guard.bump_generation_and_reset(&self.events);
                if has_logout_http {
                    logout_launch = Some((logout_port, next_gen));
                }
                should_wake = true;
            }
            _ => {}
        }
        if !transport_effects.is_empty() {
            let current_gen = guard.generation;
            guard.commands.push_back(DriverCommand::ApplyEffects {
                generation: current_gen,
                effects: transport_effects,
            });
            should_wake = true;
        }
        Some(ProtoTransitionOutcome {
            should_wake,
            logout_launch,
            init_origin_error,
        })
    }

    /// Stops the driver loop, cancels in-flight HTTP, closes any active
    /// WebSocket, closes the push-event queue, and joins the worker thread.
    pub(crate) fn shutdown(&self) {
        if let Ok(mut guard) = self.shared.lock() {
            guard.shutdown = true;
            let _ = guard.bump_generation_and_reset(&self.events);
            self.wake.notify_all();
        }
        self.events.close();
        if let Ok(mut slot) = self.worker.lock()
            && let Some(handle) = slot.take()
        {
            let _ = handle.join();
        }
    }
}

impl Drop for NativeSyncDriver {
    fn drop(&mut self) {
        self.shutdown();
    }
}
