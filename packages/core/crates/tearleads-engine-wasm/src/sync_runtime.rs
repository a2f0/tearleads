//! Step-driven Sans-I/O sync coordinator wrapping `tearleads-engine`'s
//! [`SyncEngine`] inside `tearleads-engine-wasm` so browser Dedicated Workers
//! execute `fetch()`, `WebSocket`, and `setTimeout()` asynchronously without
//! blocking local SQLite UI queries or using synchronous XHR / `SharedArrayBuffer`.

use std::collections::BTreeSet;

use serde_json::{Value, json};
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpResponse, PortError, WebSocketFrame, WebSocketState};
use tearleads_client::sync::attention::SyncRefusalCode;
use tearleads_client::sync::pauses::OrganizationSyncPauseRead;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::auth::logout_session;
use tearleads_engine::sync::coordinator::{
    SyncEngine, SyncEngineConfig, SyncEngineDeps, SyncEngineLifecycle, classify_sync_error,
};
use tearleads_engine::sync::http::SessionContext;
use tearleads_engine::sync::realtime::{RealtimeConnectionState, RealtimeOutcomeKind};
use tearleads_engine::sync::ws_codec::resolve_ws_ticket;

use crate::host_bridge::{
    EngineHostCallbacks, FixedClock, HostBlobStore, HostRng, HostStoragePort,
};
use crate::sync_effects::{
    EffectWebSocketPort, PendingHttpOp, StepHttpPort, encode_host_effects,
    load_org_pauses_from_storage,
};

/// Persistent per-instance step-driven sync runtime stored in `WasmEngineState`.
#[derive(Debug)]
pub(crate) struct WasmSyncRuntime {
    pub(crate) engine: SyncEngine,
    pub(crate) ws_state: WebSocketState,
    pub(crate) pending_http: Option<PendingHttpOp>,
    next_request_id: u64,
    next_timer_id: u64,
    active_timer_id: Option<u64>,
    pub(crate) pending_document_syncs: BTreeSet<(String, String)>,
    pub(crate) pending_attachment_syncs: BTreeSet<(String, String)>,
}

impl WasmSyncRuntime {
    pub(crate) fn new(config: SyncEngineConfig) -> Self {
        Self {
            engine: SyncEngine::new(config),
            ws_state: WebSocketState::Closed,
            pending_http: None,
            next_request_id: 1,
            next_timer_id: 1,
            active_timer_id: None,
            pending_document_syncs: BTreeSet::new(),
            pending_attachment_syncs: BTreeSet::new(),
        }
    }

    pub(crate) fn set_session(
        &mut self,
        session: SessionContext,
    ) -> Result<(), (&'static str, String)> {
        self.engine
            .set_session(session)
            .map_err(|e| ("sync_error", e.to_string()))
    }

    pub(crate) fn request_container_crawl(&mut self, parent_id: Option<String>) {
        self.engine.request_container_crawl(parent_id);
    }

    pub(crate) fn request_document_lane_crawl(&mut self, container_id: String) {
        self.engine.request_document_lane_crawl(container_id);
    }

    pub(crate) fn alloc_request_id(&mut self) -> u64 {
        let id = self.next_request_id;
        self.next_request_id = self.next_request_id.saturating_add(1);
        id
    }

    pub(crate) fn schedule_timer(&mut self, delay_ms: u64, effects: &mut Vec<HostEffect>) {
        if let Some(prev) = self.active_timer_id.take() {
            effects.push(HostEffect::CancelTimer { timer_id: prev });
        }
        let timer_id = self.next_timer_id;
        self.next_timer_id = self.next_timer_id.saturating_add(1);
        self.active_timer_id = Some(timer_id);
        effects.push(HostEffect::ScheduleTimer { timer_id, delay_ms });
    }

    fn cancel_active_timer(&mut self, effects: &mut Vec<HostEffect>) {
        if let Some(prev) = self.active_timer_id.take() {
            effects.push(HostEffect::CancelTimer { timer_id: prev });
        }
    }

    pub(crate) fn step<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
    ) -> Result<Value, (&'static str, String)> {
        let mut effects = Vec::new();
        self.pump_effects(host, &mut effects)?;
        Ok(self.status_json(&effects))
    }

    pub(crate) fn on_ws_open<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
    ) -> Result<Value, (&'static str, String)> {
        self.engine
            .ensure_active()
            .map_err(|e| ("sync_error", e.to_string()))?;
        self.ws_state = WebSocketState::Open;
        let mut storage = HostStoragePort::new(host);
        let mut http = StepHttpPort::capture();
        let mut ws = EffectWebSocketPort::new(WebSocketState::Open);
        let mut blobs = HostBlobStore::new(host);
        let mut rng = HostRng::new(host);
        let clock = FixedClock(host.now_ms());
        let mut deps = SyncEngineDeps {
            storage: &mut storage,
            http: &mut http,
            ws: &mut ws,
            blob_store: &mut blobs,
            crypto: &PureRustBulkCrypto,
            clock: &clock,
            rng: &mut rng,
        };
        self.engine
            .on_ws_open(&mut deps)
            .map_err(|e| ("sync_error", e.to_string()))?;
        let (ws_state, mut effects) = ws.into_parts();
        self.ws_state = ws_state;
        self.pump_effects(host, &mut effects)?;
        Ok(self.status_json(&effects))
    }

    pub(crate) fn on_ws_frame<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        text: &str,
    ) -> Result<Value, (&'static str, String)> {
        self.engine
            .ensure_active()
            .map_err(|e| ("sync_error", e.to_string()))?;
        let mut storage = HostStoragePort::new(host);
        let mut http = StepHttpPort::capture();
        let mut ws = EffectWebSocketPort::new(self.ws_state);
        let mut blobs = HostBlobStore::new(host);
        let mut rng = HostRng::new(host);
        let clock = FixedClock(host.now_ms());
        let mut deps = SyncEngineDeps {
            storage: &mut storage,
            http: &mut http,
            ws: &mut ws,
            blob_store: &mut blobs,
            crypto: &PureRustBulkCrypto,
            clock: &clock,
            rng: &mut rng,
        };
        let rt_effects = self
            .engine
            .on_ws_frame(&mut deps, &WebSocketFrame::Text(text.to_owned()))
            .map_err(|e| ("sync_error", e.to_string()))?;
        let (ws_state, mut effects) = ws.into_parts();
        self.ws_state = ws_state;
        let mut slices = Vec::new();
        if rt_effects.crawl_root_lane || !rt_effects.reconcile_container_ids.is_empty() {
            slices.push("containers".to_owned());
        }
        if !rt_effects.sync_document_ids.is_empty()
            || !rt_effects.purge_hint_document_ids.is_empty()
        {
            slices.push("documents".to_owned());
        }
        if !slices.is_empty() {
            effects.push(HostEffect::InvalidateSlices { slice_keys: slices });
        }
        self.pump_effects(host, &mut effects)?;
        Ok(self.status_json(&effects))
    }

    pub(crate) fn on_ws_close<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        code: Option<u16>,
    ) -> Value {
        self.ws_state = WebSocketState::Closed;
        let now_ms = host.now_ms();
        let rt_effects = self.engine.on_ws_close(code, now_ms);
        let mut effects = Vec::new();
        if rt_effects.outcome != RealtimeOutcomeKind::NeedsSessionReauth
            && let RealtimeConnectionState::Disconnected {
                next_reconnect_at_ms,
                ..
            } = *self.engine.realtime().connection_state()
        {
            let delay = next_reconnect_at_ms.saturating_sub(now_ms);
            self.schedule_timer(delay, &mut effects);
        }
        self.status_json(&effects)
    }

    pub(crate) fn on_timer<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        timer_id: u64,
    ) -> Result<Value, (&'static str, String)> {
        if self.active_timer_id != Some(timer_id) {
            return Ok(self.status_json(&[]));
        }
        self.active_timer_id = None;
        let mut effects = Vec::new();
        self.pump_effects(host, &mut effects)?;
        Ok(self.status_json(&effects))
    }

    pub(crate) fn logout<H: EngineHostCallbacks>(&mut self, host: &H) -> Value {
        if self.engine.lifecycle() == SyncEngineLifecycle::LoggedOut {
            return self.status_json(&[]);
        }
        let mut effects = Vec::new();
        self.cancel_active_timer(&mut effects);
        self.pending_http = None;
        let mut ws = EffectWebSocketPort::new(self.ws_state);
        self.engine.realtime_mut().stop(&mut ws);
        let (ws_state, ws_effects) = ws.into_parts();
        self.ws_state = ws_state;
        effects.extend(ws_effects);
        self.engine.scheduler_mut().dispose();

        if self.engine.session().is_some() {
            let clock = FixedClock(host.now_ms());
            let mut http = StepHttpPort::capture();
            if let Ok(mut client) = self.engine.http_client(&mut http, &clock) {
                let _ = logout_session(&mut client);
            }
            if let Some(request) = http.take_captured() {
                let request_id = self.alloc_request_id();
                self.pending_http = Some(PendingHttpOp::Logout { request_id });
                effects.push(HostEffect::SendHttp {
                    request_id,
                    request,
                });
            }
        }
        self.engine.enter_logged_out();
        self.status_json(&effects)
    }

    pub(crate) fn deliver_http<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        request_id: u64,
        response: Result<HttpResponse, PortError>,
    ) -> Result<Value, (&'static str, String)> {
        if self
            .pending_http
            .as_ref()
            .is_none_or(|op| op.request_id() != request_id)
        {
            return Ok(self.status_json(&[]));
        }
        let Some(op) = self.pending_http.take() else {
            return Ok(self.status_json(&[]));
        };
        let mut effects = Vec::new();
        match op {
            PendingHttpOp::MintWsTicket { .. } => {
                self.finish_mint_ws_ticket(host, response, &mut effects)?;
            }
            PendingHttpOp::ParentLanePage(page) => {
                self.finish_parent_lane_page(host, *page, response, &mut effects)?;
            }
            PendingHttpOp::DocumentLanePage(page) => {
                self.finish_document_lane_page(host, *page, response, &mut effects)?;
            }
            PendingHttpOp::Logout { .. } => {}
        }
        if self.engine.lifecycle() == SyncEngineLifecycle::Active {
            self.pump_effects(host, &mut effects)?;
        }
        Ok(self.status_json(&effects))
    }

    fn pump_effects<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        effects: &mut Vec<HostEffect>,
    ) -> Result<(), (&'static str, String)> {
        if self.engine.lifecycle() != SyncEngineLifecycle::Active || self.engine.session().is_none()
        {
            return Ok(());
        }
        let now_ms = host.now_ms();
        if matches!(
            self.engine.pause_read_state(),
            OrganizationSyncPauseRead::Unread
        ) {
            let mut storage = HostStoragePort::new(host);
            load_org_pauses_from_storage(&mut storage, &mut self.engine);
        }
        if self.pending_http.is_some() {
            return Ok(());
        }
        self.try_start_realtime_connect(now_ms, effects)?;
        if self.pending_http.is_some() {
            return Ok(());
        }
        if self
            .engine
            .realtime_mut()
            .poll_reconnect_refresh_retry(now_ms)
        {
            self.engine.request_container_crawl(None);
        }
        self.try_admit_next_lane(host, now_ms, effects)
    }

    fn try_start_realtime_connect(
        &mut self,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) -> Result<(), (&'static str, String)> {
        let RealtimeConnectionState::Disconnected {
            next_reconnect_at_ms,
            ..
        } = *self.engine.realtime().connection_state()
        else {
            return Ok(());
        };
        if now_ms < next_reconnect_at_ms {
            if self.active_timer_id.is_none() {
                self.schedule_timer(next_reconnect_at_ms - now_ms, effects);
            }
            return Ok(());
        }
        let clock = FixedClock(now_ms);
        let mut http = StepHttpPort::capture();
        let mut client = self
            .engine
            .http_client(&mut http, &clock)
            .map_err(|e| ("sync_error", e.to_string()))?;
        let ticket_res = resolve_ws_ticket(&mut client);
        let api_origin = client.api_origin().to_owned();
        let updated_session = client.session().cloned();
        drop(client);
        if let Some(request) = http.take_captured() {
            let request_id = self.alloc_request_id();
            self.pending_http = Some(PendingHttpOp::MintWsTicket { request_id });
            effects.push(HostEffect::SendHttp {
                request_id,
                request,
            });
            return Ok(());
        }
        self.engine.replace_session_snapshot(updated_session);
        self.apply_resolved_ws_ticket(&api_origin, ticket_res, now_ms, effects);
        Ok(())
    }

    fn finish_mint_ws_ticket<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) -> Result<(), (&'static str, String)> {
        let now_ms = host.now_ms();
        let clock = FixedClock(now_ms);
        let mut http = StepHttpPort::replay(response);
        let mut client = self
            .engine
            .http_client(&mut http, &clock)
            .map_err(|e| ("sync_error", e.to_string()))?;
        let ticket_res = resolve_ws_ticket(&mut client);
        let api_origin = client.api_origin().to_owned();
        let updated_session = client.session().cloned();
        drop(client);
        self.engine.replace_session_snapshot(updated_session);
        self.apply_resolved_ws_ticket(&api_origin, ticket_res, now_ms, effects);
        Ok(())
    }

    fn apply_resolved_ws_ticket(
        &mut self,
        api_origin: &str,
        ticket_res: Result<String, tearleads_engine::sync::SyncError>,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) {
        let outcome = match ticket_res {
            Ok(ticket) => {
                let mut ws = EffectWebSocketPort::new(self.ws_state);
                let res = self
                    .engine
                    .realtime_mut()
                    .connect_with_ticket(api_origin, &ticket, &mut ws, now_ms);
                let (ws_state, ws_effects) = ws.into_parts();
                self.ws_state = ws_state;
                effects.extend(ws_effects);
                res
            }
            Err(err) => {
                self.engine.realtime_mut().record_connect_failure(now_ms);
                Err(err)
            }
        };
        match outcome {
            Ok(_) => self.engine.record_lane_refusal("realtime:connect", None),
            Err(err) => {
                self.engine
                    .record_lane_refusal("realtime:connect", Some(classify_sync_error(&err)));
                if let RealtimeConnectionState::Disconnected {
                    next_reconnect_at_ms: retry_at,
                    ..
                } = *self.engine.realtime().connection_state()
                {
                    self.schedule_timer(retry_at.saturating_sub(now_ms), effects);
                }
            }
        }
    }

    pub(crate) fn status_json(&self, effects: &[HostEffect]) -> Value {
        let lifecycle = match self.engine.lifecycle() {
            SyncEngineLifecycle::Active => "active",
            SyncEngineLifecycle::LoggedOut => "logged_out",
        };
        let realtime_state = match self.engine.realtime().connection_state() {
            RealtimeConnectionState::Disconnected { .. } => "disconnected",
            RealtimeConnectionState::Connecting { .. } => "connecting",
            RealtimeConnectionState::AwaitingTree { .. } => "awaiting_tree",
            RealtimeConnectionState::DeclaringInitial { .. } => "declaring_initial",
            RealtimeConnectionState::Acknowledged { .. } => "acknowledged",
            RealtimeConnectionState::Closed => "closed",
        };
        let pending_docs: Vec<Value> = self
            .pending_document_syncs
            .iter()
            .map(
                |(local_id, document_id)| json!({ "localId": local_id, "documentId": document_id }),
            )
            .collect();
        let pending_atts: Vec<Value> = self
            .pending_attachment_syncs
            .iter()
            .map(
                |(local_id, document_id)| json!({ "localId": local_id, "documentId": document_id }),
            )
            .collect();
        json!({
            "lifecycle": lifecycle,
            "authenticated": self.engine.session().is_some(),
            "realtimeState": realtime_state,
            "treeReady": self.engine.is_tree_ready(),
            "pendingHttpRequestId": self.pending_http.as_ref().map(PendingHttpOp::request_id),
            "primaryAttention": self.engine.primary_attention_code().map(SyncRefusalCode::as_str),
            "pendingDocumentSyncs": pending_docs,
            "pendingAttachmentSyncs": pending_atts,
            "effects": encode_host_effects(effects),
        })
    }
}
