//! Step-driven Sans-I/O sync coordinator wrapping `tearleads-engine`'s
//! [`SyncEngine`] inside `tearleads-engine-wasm` so browser Dedicated Workers
//! execute `fetch()`, `WebSocket`, and `setTimeout()` asynchronously without
//! blocking local SQLite UI queries or using synchronous XHR / `SharedArrayBuffer`.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpResponse, PortError, WebSocketFrame, WebSocketState};
use tearleads_client::sync::pauses::OrganizationSyncPauseRead;
use tearleads_engine::auth::device_pairing::{DevicePairingCandidate, InitiatorPairingSession};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::auth::logout_session;
use tearleads_engine::sync::coordinator::{
    SyncEngine, SyncEngineConfig, SyncEngineDeps, SyncEngineLifecycle, classify_sync_error,
};
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::http::SessionContext;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::realtime::{RealtimeConnectionState, RealtimeOutcomeKind};

use crate::host_bridge::{
    EngineHostCallbacks, FixedClock, HostBlobStore, HostRng, HostStoragePort,
};
use crate::remote_secrets::SensitiveWorkflowStash;
use crate::session_state::InstalledBlobEncryption;
use crate::sync_effects::{
    EffectWebSocketPort, PendingHttpOp, StepHttpPort, load_org_pauses_from_storage,
};
use crate::sync_state::{DriverEvent, WasmSyncDriverState};
use crate::sync_workflow_codec::encode_logout_cancelled_workflow;

const fn min_opt_u64(a: Option<u64>, b: Option<u64>) -> Option<u64> {
    match (a, b) {
        (Some(x), Some(y)) => Some(if x < y { x } else { y }),
        (Some(x), None) | (None, Some(x)) => Some(x),
        (None, None) => None,
    }
}

/// Persistent per-instance step-driven sync runtime stored in `WasmEngineState`.
#[derive(Debug)]
pub(crate) struct WasmSyncRuntime {
    pub(crate) engine: SyncEngine,
    pub(crate) driver: WasmSyncDriverState,
    pub(crate) executor: Option<DefaultSyncLaneExecutor>,
    pub(crate) pending_document_syncs: BTreeSet<(String, String)>,
    pub(crate) pending_metadata_syncs: BTreeSet<(String, String)>,
    pub(crate) pending_attachment_syncs: BTreeSet<(String, String)>,
    pub(crate) pending_local_intents: bool,
    pub(crate) root_listing_confirmed_generation: u64,
    pub(crate) root_listing_confirmed_at: Option<String>,
    pub(crate) pending_root_refresh_target_gen: Option<u64>,
    pub(crate) sensitive_workflow_results: SensitiveWorkflowStash,
    pub(crate) initiator_pairings: BTreeMap<String, InitiatorPairingSession>,
    pub(crate) inspected_pairings: BTreeMap<String, DevicePairingCandidate>,
}

impl WasmSyncRuntime {
    pub(crate) fn new(config: SyncEngineConfig) -> Self {
        Self {
            engine: SyncEngine::new(config),
            driver: WasmSyncDriverState::new(),
            executor: None,
            pending_document_syncs: BTreeSet::new(),
            pending_metadata_syncs: BTreeSet::new(),
            pending_attachment_syncs: BTreeSet::new(),
            pending_local_intents: false,
            root_listing_confirmed_generation: 0,
            root_listing_confirmed_at: None,
            pending_root_refresh_target_gen: None,
            sensitive_workflow_results: SensitiveWorkflowStash::default(),
            initiator_pairings: BTreeMap::new(),
            inspected_pairings: BTreeMap::new(),
        }
    }

    pub(crate) fn set_session(
        &mut self,
        session: SessionContext,
    ) -> Result<(), (&'static str, String)> {
        let prev_user = self.engine.session().map(|prev| prev.user_id.clone());
        let session_actor_changed = prev_user.as_deref() != Some(session.user_id.as_str());
        let switched_authenticated_user = prev_user
            .as_deref()
            .is_some_and(|prev| prev != session.user_id.as_str());
        let executor_mismatched = self
            .executor
            .as_ref()
            .is_some_and(|exec| exec.author().signer_user_id != session.user_id);
        self.engine
            .set_session(session)
            .map_err(|e| ("sync_error", e.to_string()))?;
        if session_actor_changed {
            // Wipe unclaimed sensitive workflow results across any session actor transition.
            self.sensitive_workflow_results.clear();
        }
        if switched_authenticated_user || executor_mismatched {
            // Preserve credentials pre-installed for the same user before the
            // initial syncSetSession, but wipe on any user switch or mismatch.
            self.executor = None;
        }
        let mut ignored = Vec::new();
        self.driver
            .transition(DriverEvent::SessionUpdated, &mut ignored);
        Ok(())
    }

    pub(crate) fn request_container_crawl(&mut self, parent_id: Option<String>) {
        self.engine.request_container_crawl(parent_id);
    }

    pub(crate) fn request_document_lane_crawl(&mut self, container_id: String) {
        self.engine.request_document_lane_crawl(container_id);
    }

    pub(crate) fn request_document_sync(&mut self, local_id: String, document_id: String) {
        self.engine.request_document_sync(local_id, document_id);
    }

    pub(crate) fn request_metadata_document_sync(
        &mut self,
        container_id: String,
        document_id: String,
    ) {
        self.engine
            .request_metadata_document_sync(container_id, document_id);
    }

    pub(crate) fn request_local_intents_replay(&mut self) {
        self.engine.request_local_intents_replay();
    }

    pub(crate) fn request_attachment_sync(&mut self, local_id: String, document_id: String) {
        self.engine.request_attachment_sync(local_id, document_id);
    }

    pub(crate) fn step<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        blob_encryption: Option<&InstalledBlobEncryption>,
    ) -> Value {
        let mut effects = Vec::new();
        self.pump_effects(host, blob_encryption, &mut effects);
        self.status_json(&effects)
    }

    pub(crate) fn on_ws_open<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        blob_encryption: Option<&InstalledBlobEncryption>,
    ) -> Result<Value, (&'static str, String)> {
        self.engine
            .ensure_active()
            .map_err(|e| ("sync_error", e.to_string()))?;
        let now_ms = host.now_ms();
        let mut effects = Vec::new();
        self.driver.transition(
            DriverEvent::WsStateChanged(WebSocketState::Open),
            &mut effects,
        );
        let mut storage = HostStoragePort::new(host);
        let mut http = StepHttpPort::capture();
        let mut ws = EffectWebSocketPort::new(WebSocketState::Open);
        let mut blobs = HostBlobStore::new(host);
        let mut rng = HostRng::new(host);
        let clock = FixedClock(now_ms);
        let mut deps = SyncEngineDeps {
            storage: &mut storage,
            http: &mut http,
            ws: &mut ws,
            blob_store: &mut blobs,
            crypto: &PureRustBulkCrypto,
            clock: &clock,
            rng: &mut rng,
        };
        let open_res = self.engine.on_ws_open(&mut deps);
        let (ws_state, ws_effects) = ws.into_parts();
        self.driver
            .transition(DriverEvent::WsStateChanged(ws_state), &mut effects);
        effects.extend(ws_effects);
        match open_res {
            Ok(()) => {
                self.engine.record_lane_refusal("realtime:open", None);
                self.pump_effects(host, blob_encryption, &mut effects);
            }
            Err(err) => {
                self.engine
                    .record_lane_refusal("realtime:open", Some(classify_sync_error(&err)));
                self.reconcile_wakeup_timer(now_ms, &mut effects);
            }
        }
        Ok(self.status_json(&effects))
    }

    pub(crate) fn on_ws_frame<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        blob_encryption: Option<&InstalledBlobEncryption>,
        text: &str,
    ) -> Result<Value, (&'static str, String)> {
        self.engine
            .ensure_active()
            .map_err(|e| ("sync_error", e.to_string()))?;
        let now_ms = host.now_ms();
        let mut storage = HostStoragePort::new(host);
        let mut http = StepHttpPort::capture();
        let mut ws = EffectWebSocketPort::new(self.driver.ws_state());
        let mut blobs = HostBlobStore::new(host);
        let mut rng = HostRng::new(host);
        let clock = FixedClock(now_ms);
        let mut deps = SyncEngineDeps {
            storage: &mut storage,
            http: &mut http,
            ws: &mut ws,
            blob_store: &mut blobs,
            crypto: &PureRustBulkCrypto,
            clock: &clock,
            rng: &mut rng,
        };
        let frame_res = self
            .engine
            .on_ws_frame(&mut deps, &WebSocketFrame::Text(text.to_owned()));
        let (ws_state, mut effects) = ws.into_parts();
        self.driver
            .transition(DriverEvent::WsStateChanged(ws_state), &mut effects);
        match frame_res {
            Ok(rt_effects) => {
                self.engine.record_lane_refusal("realtime:frame", None);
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
                self.pump_effects(host, blob_encryption, &mut effects);
            }
            Err(err) => {
                self.engine
                    .record_lane_refusal("realtime:frame", Some(classify_sync_error(&err)));
                self.reconcile_wakeup_timer(now_ms, &mut effects);
            }
        }
        Ok(self.status_json(&effects))
    }

    pub(crate) fn on_ws_close<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        code: Option<u16>,
    ) -> Value {
        let now_ms = host.now_ms();
        let mut effects = Vec::new();
        self.driver.transition(
            DriverEvent::WsStateChanged(WebSocketState::Closed),
            &mut effects,
        );
        let rt_effects = self.engine.on_ws_close(code, now_ms);
        if rt_effects.outcome == RealtimeOutcomeKind::NeedsSessionReauth {
            self.driver
                .transition(DriverEvent::WsReauthRequired, &mut effects);
        }
        self.reconcile_wakeup_timer(now_ms, &mut effects);
        self.status_json(&effects)
    }

    pub(crate) fn on_timer<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        blob_encryption: Option<&InstalledBlobEncryption>,
        timer_id: u64,
    ) -> Value {
        if !self.driver.consume_fired_timer(timer_id) {
            return self.status_json(&[]);
        }
        let mut effects = Vec::new();
        self.pump_effects(host, blob_encryption, &mut effects);
        self.status_json(&effects)
    }

    fn clear_ephemeral_state(&mut self) {
        self.executor = None;
        self.pending_document_syncs.clear();
        self.pending_metadata_syncs.clear();
        self.pending_attachment_syncs.clear();
        self.pending_local_intents = false;
        self.pending_root_refresh_target_gen = None;
        *self.engine.held_citations_mut() = HeldProjectionCitations::default();
        self.sensitive_workflow_results.clear();
        self.initiator_pairings.clear();
        self.inspected_pairings.clear();
    }

    pub(crate) fn logout<H: EngineHostCallbacks>(&mut self, host: &H) -> Value {
        if self.engine.lifecycle() == SyncEngineLifecycle::LoggedOut {
            return self.status_json(&[]);
        }
        let cancelled_workflow = self
            .driver
            .take_any_http()
            .and_then(encode_logout_cancelled_workflow);
        let mut effects = Vec::new();
        self.driver
            .transition(DriverEvent::ResetForLogout, &mut effects);
        let mut ws = EffectWebSocketPort::new(self.driver.ws_state());
        self.engine.realtime_mut().stop(&mut ws);
        let (ws_state, ws_effects) = ws.into_parts();
        self.driver
            .transition(DriverEvent::WsStateChanged(ws_state), &mut effects);
        effects.extend(ws_effects);
        self.engine.scheduler_mut().dispose();

        if self.engine.session().is_some() {
            let clock = FixedClock(host.now_ms());
            let mut http = StepHttpPort::capture();
            if let Ok(mut client) = self.engine.http_client(&mut http, &clock) {
                let _ = logout_session(&mut client);
            }
            if let Some(request) = http.take_captured() {
                let request_id = self.driver.alloc_request_id();
                self.driver.transition(
                    DriverEvent::StartHttp(PendingHttpOp::Logout { request_id }),
                    &mut effects,
                );
                effects.push(HostEffect::SendHttp {
                    request_id,
                    request,
                });
            }
        }
        self.clear_ephemeral_state();
        self.engine.enter_logged_out();
        self.status_json_with_workflow(&effects, cancelled_workflow.as_ref())
    }

    /// Clears local runtime session state after `remoteAuthWorkflow` (`logout`)
    /// already completed `POST /auth/logout` over the tape.
    pub(crate) fn finalize_remote_logout(&mut self) {
        let mut ignored = Vec::new();
        self.driver
            .transition(DriverEvent::ResetForLogout, &mut ignored);
        let mut ws = EffectWebSocketPort::new(self.driver.ws_state());
        self.engine.realtime_mut().stop(&mut ws);
        self.engine.scheduler_mut().dispose();
        self.clear_ephemeral_state();
        self.engine.enter_logged_out();
    }

    pub(crate) fn deliver_http<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        blob_encryption: Option<&InstalledBlobEncryption>,
        request_id: u64,
        response: Result<HttpResponse, PortError>,
    ) -> Value {
        let Some(op) = self.driver.take_matching_http(request_id) else {
            return self.status_json(&[]);
        };
        let mut effects = Vec::new();
        let workflow_result = match op {
            PendingHttpOp::MintWsTicket { .. } => {
                self.finish_mint_ws_ticket(host, response, &mut effects);
                None
            }
            PendingHttpOp::ParentLanePage(page) => {
                self.finish_parent_lane_page(host, *page, response, &mut effects);
                None
            }
            PendingHttpOp::DocumentLanePage(page) => {
                self.finish_document_lane_page(host, *page, response, &mut effects);
                None
            }
            PendingHttpOp::IntentReplay(op) => {
                self.finish_intent_replay(host, *op, response, &mut effects);
                None
            }
            PendingHttpOp::DocumentSync(doc_op) => {
                self.finish_live_document_sync(host, *doc_op, response, &mut effects);
                None
            }
            PendingHttpOp::AttachmentSync(att_op) => {
                self.finish_live_attachment_sync(
                    host,
                    blob_encryption,
                    *att_op,
                    response,
                    &mut effects,
                );
                None
            }
            PendingHttpOp::DocumentPullPage(op) => {
                Some(self.finish_document_pull_page(host, &op, response))
            }
            PendingHttpOp::PurgeProofFetch(op) => {
                Some(self.finish_purge_proof_fetch(host, &op, response))
            }
            PendingHttpOp::ContainerProjectionsQuery(op) => {
                Some(self.finish_container_projections_query(host, &op, response))
            }
            PendingHttpOp::DocumentAttachmentsList(op) => {
                Some(self.finish_document_attachments_list(host, &op, response))
            }
            PendingHttpOp::RemoteWorkflow(op) => {
                self.deliver_remote_workflow(host, *op, response, &mut effects)
            }
            PendingHttpOp::Logout { .. } => None,
        };
        if self.engine.lifecycle() == SyncEngineLifecycle::Active {
            self.pump_effects(host, blob_encryption, &mut effects);
        }
        self.status_json_with_workflow(&effects, workflow_result.as_ref())
    }

    fn compute_next_wakeup_ms(&self, now_ms: u64) -> Option<u64> {
        if self.engine.lifecycle() != SyncEngineLifecycle::Active || self.engine.session().is_none()
        {
            return None;
        }
        let in_flight = self.driver.is_http_in_flight();
        let keep = |deadline: u64| !in_flight || deadline > now_ms;
        let ws_reconnect = if self.driver.ws_reauth_required() {
            None
        } else if let RealtimeConnectionState::Disconnected {
            next_reconnect_at_ms,
            ..
        } = *self.engine.realtime().connection_state()
        {
            keep(next_reconnect_at_ms).then_some(next_reconnect_at_ms)
        } else {
            None
        };
        let refresh = self
            .engine
            .realtime()
            .next_reconnect_refresh_at_ms()
            .filter(|&t| keep(t));
        let lanes = self
            .engine
            .scheduler()
            .next_wakeup_ms()
            .filter(|&t| keep(t));
        min_opt_u64(min_opt_u64(ws_reconnect, refresh), lanes)
    }

    fn reconcile_wakeup_timer(&mut self, now_ms: u64, effects: &mut Vec<HostEffect>) {
        let desired_at_ms = self.compute_next_wakeup_ms(now_ms);
        self.driver.transition(
            DriverEvent::ReconcileTimer {
                now_ms,
                desired_at_ms,
            },
            effects,
        );
    }

    fn pump_effects<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        blob_encryption: Option<&InstalledBlobEncryption>,
        effects: &mut Vec<HostEffect>,
    ) {
        let now_ms = host.now_ms();
        if self.engine.lifecycle() != SyncEngineLifecycle::Active || self.engine.session().is_none()
        {
            self.reconcile_wakeup_timer(now_ms, effects);
            return;
        }
        if matches!(
            self.engine.pause_read_state(),
            OrganizationSyncPauseRead::Unread
        ) {
            let mut storage = HostStoragePort::new(host);
            load_org_pauses_from_storage(&mut storage, &mut self.engine);
        }
        if !self.driver.is_http_in_flight() {
            if !self.driver.ws_reauth_required() {
                self.try_start_realtime_connect(now_ms, effects);
            }
            if !self.driver.is_http_in_flight() {
                if self
                    .engine
                    .realtime_mut()
                    .poll_reconnect_refresh_retry(now_ms)
                {
                    self.engine.request_container_crawl(None);
                }
                self.try_admit_next_lane(host, blob_encryption, now_ms, effects);
            }
        }
        self.reconcile_wakeup_timer(now_ms, effects);
    }
}
