//! Public handle API and shared coordination state for the in-process native
//! Rust sync effect driver (`NativeSyncDriver`).
//!
//! Lock discipline: `NativeEngineEntry::instance` is ONLY locked during fast
//! synchronous `dispatch_engine_proto_with_state` calls — NEVER during HTTP
//! requests, WebSocket dials/polls, or driver shutdown joins.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, Weak};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use tearleads_client::ports::{HttpMethod, HttpResponse, PortError};
use tearleads_host::http_port::{DEFAULT_HTTP_TIMEOUT_SECS, NativeHttpConfig, NativeHttpPort};
use tearleads_host::ws_port::{DEFAULT_WS_CONNECT_TIMEOUT_SECS, NativeWebSocketPort};
use tearleads_proto::engine::v1 as pb;

use super::events::{NativePushEvent, PushEventQueue};
use super::proto::{extract_and_strip_sync_status, parse_sync_init_origin, parse_sync_set_online};
use super::worker::run_driver_loop;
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
    pub(crate) http_timeout: Duration,
    pub(crate) ws_connect_timeout: Duration,
    pub(crate) http_port: Option<Arc<NativeHttpPort>>,
    pub(crate) in_flight_http: BTreeMap<u64, Arc<AtomicBool>>,
    pub(crate) commands: VecDeque<DriverCommand>,
    pub(crate) completed_http: VecDeque<CompletedHttp>,
    pub(crate) completed_ws_dial: VecDeque<CompletedWsDial>,
}

impl DriverShared {
    fn new(config: &NativeSyncDriverConfig) -> Result<Self, String> {
        let http_port = match config.api_origin.as_deref() {
            Some(origin) => Some(build_http_port(origin, config.http_timeout)?),
            None => None,
        };
        Ok(Self {
            generation: 1,
            ws_generation: 0,
            shutdown: false,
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

    fn bump_generation_and_reset(&mut self) -> u64 {
        self.generation = self.generation.saturating_add(1);
        self.ws_generation = self.ws_generation.saturating_add(1);
        self.cancel_in_flight_http();
        self.commands.clear();
        self.completed_http.clear();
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

/// Active in-process native sync driver attached to a [`NativeEngineEntry`].
pub(crate) struct NativeSyncDriver {
    shared: Arc<Mutex<DriverShared>>,
    wake: Arc<Condvar>,
    events: Arc<PushEventQueue>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl NativeSyncDriver {
    pub(crate) fn start(
        entry: Weak<NativeEngineEntry>,
        events: Arc<PushEventQueue>,
        config: &NativeSyncDriverConfig,
    ) -> Result<Self, String> {
        events.reopen();
        let shared = Arc::new(Mutex::new(DriverShared::new(config)?));
        let wake = Arc::new(Condvar::new());
        let worker_shared = Arc::clone(&shared);
        let worker_wake = Arc::clone(&wake);
        let worker_events = Arc::clone(&events);
        let handle = thread::Builder::new()
            .name("tearleads-native-sync".to_owned())
            .spawn(move || {
                run_driver_loop(&entry, &worker_shared, &worker_wake, &worker_events);
            })
            .map_err(|err| format!("Failed to spawn native sync driver thread: {err}"))?;
        Ok(Self {
            shared,
            wake,
            events,
            worker: Mutex::new(Some(handle)),
        })
    }

    /// Applies synchronous pre-dispatch lifecycle resets (`SyncInit`,
    /// `SyncSetOnline(false)`, `SyncLogout`) and returns the generation tag
    /// under which any effects from this `proto_call` should be scheduled.
    pub(crate) fn before_proto_call(&self, method: &str, payload: &[u8]) -> u64 {
        let Ok(mut guard) = self.shared.lock() else {
            return 0;
        };
        match method {
            "tearleads.engine.v1.EngineSyncService/SyncInit" => {
                if let Some(origin) = parse_sync_init_origin(payload) {
                    guard.http_port = build_http_port(&origin, guard.http_timeout).ok();
                }
                let driver_gen = guard.bump_generation_and_reset();
                self.wake.notify_all();
                driver_gen
            }
            "tearleads.engine.v1.EngineSyncService/SyncSetOnline" => {
                if parse_sync_set_online(payload) == Some(false) {
                    guard.cancel_in_flight_http();
                }
                guard.generation
            }
            "tearleads.engine.v1.EngineSyncService/SyncLogout" => {
                let driver_gen = guard.bump_generation_and_reset();
                self.wake.notify_all();
                driver_gen
            }
            _ => guard.generation,
        }
    }

    /// Extracts and strips `SyncStatus.effects` from a completed `proto_call`
    /// response, handing transport effects to the driver loop.
    pub(crate) fn after_proto_call(
        &self,
        generation: u64,
        method: &str,
        response_bytes: &[u8],
    ) -> Option<Vec<u8>> {
        let (status, stripped_bytes) = extract_and_strip_sync_status(method, response_bytes)?;
        if status.effects.is_empty() {
            return Some(stripped_bytes);
        }
        let mut transport_effects = Vec::with_capacity(status.effects.len());
        let mut invalidated = BTreeSet::new();
        for effect in status.effects {
            match effect.effect {
                Some(pb::host_effect::Effect::InvalidateSlices(inv)) => {
                    invalidated.extend(inv.slice_keys);
                }
                Some(_) => transport_effects.push(effect),
                None => {}
            }
        }
        if !invalidated.is_empty() {
            self.events.push(NativePushEvent::InvalidateSlices {
                slice_keys: invalidated.into_iter().collect(),
            });
        }
        if !transport_effects.is_empty()
            && let Ok(mut guard) = self.shared.lock()
            && !guard.shutdown
            && guard.generation == generation
        {
            guard.commands.push_back(DriverCommand::ApplyEffects {
                generation,
                effects: transport_effects,
            });
            self.wake.notify_all();
        }
        Some(stripped_bytes)
    }

    /// Stops the driver loop, cancels in-flight HTTP, closes any active
    /// WebSocket, closes the push-event queue, and joins the worker thread.
    pub(crate) fn shutdown(&self) {
        if let Ok(mut guard) = self.shared.lock() {
            guard.shutdown = true;
            let _ = guard.bump_generation_and_reset();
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
