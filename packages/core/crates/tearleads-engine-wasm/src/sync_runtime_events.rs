//! WebSocket lifecycle, online/offline suspension, and logout handlers for
//! [`WasmSyncRuntime`].

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{WebSocketFrame, WebSocketState};
use tearleads_client::repos::org_read_model::load_applied_org_read_model_cursor;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::auth::logout_session;
use tearleads_engine::sync::coordinator::{
    SyncEngineDeps, SyncEngineLifecycle, classify_sync_error,
};
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::realtime::{RealtimeEffects, RealtimeOutcomeKind};

use crate::host_bridge::{
    EngineHostCallbacks, FixedClock, HostBlobStore, HostRng, HostStoragePort,
};
use crate::session_state::InstalledBlobEncryption;
use crate::sync_effects::{EffectWebSocketPort, PendingHttpOp, StepHttpPort};
use crate::sync_runtime::WasmSyncRuntime;
use crate::sync_state::{DriverEvent, IntentReplayWaitState, RootListingRefreshEvent};
use crate::sync_workflow_codec::encode_logout_cancelled_workflow;

impl WasmSyncRuntime {
    pub(crate) fn on_ws_open<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        blob_encryption: Option<&InstalledBlobEncryption>,
    ) -> Result<Value, (&'static str, String)> {
        self.engine
            .ensure_active()
            .map_err(crate::cmd_errors::sync_err)?;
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
            .map_err(crate::cmd_errors::sync_err)?;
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
                self.apply_ws_frame_effects(host, &rt_effects, &mut effects);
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

    fn apply_ws_frame_effects<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        rt_effects: &RealtimeEffects,
        effects: &mut Vec<HostEffect>,
    ) {
        if let Some(exec) = self.executor.as_mut() {
            if !rt_effects.evict_writer_projection_container_ids.is_empty() {
                exec.evict_container_projections(&rt_effects.evict_writer_projection_container_ids);
            }
            if !rt_effects.sync_document_ids.is_empty() {
                exec.evict_document_projections(&rt_effects.sync_document_ids);
            }
            if !rt_effects.evict_doc_projection_ids.is_empty() {
                exec.evict_document_projections(&rt_effects.evict_doc_projection_ids);
            }
            if !rt_effects.purge_hint_document_ids.is_empty() {
                exec.evict_document_projections(&rt_effects.purge_hint_document_ids);
            }
        }
        if (!rt_effects.organization_read_model_cursors.is_empty()
            || !rt_effects.organization_read_model_revoked.is_empty())
            && let Some(uid) = self.engine.session().map(|s| s.user_id.clone())
        {
            let mut org_storage = HostStoragePort::new(host);
            for (org_id, cursor) in &rt_effects.organization_read_model_cursors {
                if let Ok(Some(applied)) =
                    load_applied_org_read_model_cursor(&mut org_storage, org_id, &uid)
                    && applied != *cursor
                {
                    if let Some(existing) = self.pending_org_read_model_syncs.get_mut(org_id) {
                        if existing.is_some() {
                            *existing = Some(cursor.clone());
                        }
                    } else {
                        let _ = self
                            .pending_org_read_model_syncs
                            .insert(org_id.clone(), Some(cursor.clone()));
                    }
                }
            }
            for org_id in &rt_effects.organization_read_model_revoked {
                if load_applied_org_read_model_cursor(&mut org_storage, org_id, &uid)
                    .ok()
                    .flatten()
                    .is_some()
                {
                    self.pending_org_read_model_syncs
                        .insert(org_id.clone(), None);
                }
            }
        }
        if rt_effects.outcome == RealtimeOutcomeKind::InitialAcknowledged {
            let mut ack_storage = HostStoragePort::new(host);
            if std::mem::take(&mut self.pending_ack_discovery_recovery) {
                self.enqueue_durable_discovery_syncs(&mut ack_storage);
            } else {
                let app_kind = self.engine.config().app_kind.clone();
                self.enqueue_unhydrated_attachments(&mut ack_storage, &app_kind);
            }
        }
        let mut slices = Vec::new();
        if rt_effects.crawl_root_lane || !rt_effects.reconcile_container_ids.is_empty() {
            slices.push("containers".to_owned());
        }
        if !rt_effects.sync_document_ids.is_empty()
            || !rt_effects.purge_hint_document_ids.is_empty()
        {
            slices.push("documents".to_owned());
        }
        if rt_effects.refresh_organization_memberships {
            self.engine
                .realtime_mut()
                .set_applied_memberships_revision(None);
            self.memberships.refresh_pending = true;
        }
        if !slices.is_empty() {
            effects.push(HostEffect::InvalidateSlices { slice_keys: slices });
        }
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
        if !self.online {
            return self.status_json(&effects);
        }
        let rt_effects = self.engine.on_ws_close(code, now_ms);
        if rt_effects.outcome == RealtimeOutcomeKind::NeedsSessionReauth {
            self.driver
                .transition(DriverEvent::WsReauthRequired, &mut effects);
        }
        if std::mem::take(&mut self.pending_ack_discovery_recovery) {
            let mut storage = HostStoragePort::new(host);
            self.enqueue_durable_discovery_syncs(&mut storage);
        }
        self.reconcile_wakeup_timer(now_ms, &mut effects);
        self.status_json(&effects)
    }

    fn clear_ephemeral_state(&mut self) {
        self.executor = None;
        self.pending_document_syncs.clear();
        self.pending_metadata_syncs.clear();
        self.pending_attachment_syncs.clear();
        self.intent_replay_wait = IntentReplayWaitState::Idle;
        self.transition_root_refresh(RootListingRefreshEvent::Reset);
        self.primary_doc_cache_dirty = false;
        *self.engine.held_citations_mut() = HeldProjectionCitations::default();
        self.sensitive_workflow_results.clear();
        self.initiator_pairings.clear();
        self.session_root_binding = None;
        self.rejected_reconcile_targets.clear();
        self.pending_login_ws_ticket = None;
        self.primed_bootstrap = None;
        self.pending_org_read_model_syncs.clear();
        self.inspected_pairings.clear();
        self.pending_ack_discovery_recovery = false;
        self.memberships.clear();
    }

    pub(crate) fn set_online<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        blob_encryption: Option<&InstalledBlobEncryption>,
        online: bool,
    ) -> Value {
        if self.engine.lifecycle() == SyncEngineLifecycle::LoggedOut {
            return self.status_json(&[]);
        }
        if self.online == online {
            return self.status_json(&[]);
        }
        self.online = online;
        let mut effects = Vec::new();
        if !online {
            let cancelled_workflow = self.release_inflight_http_for_offline();
            self.driver
                .transition(DriverEvent::SuspendOffline, &mut effects);
            let mut ws = EffectWebSocketPort::new(self.driver.ws_state());
            self.engine.realtime_mut().suspend_for_offline(&mut ws);
            let (ws_state, ws_effects) = ws.into_parts();
            self.driver
                .transition(DriverEvent::WsStateChanged(ws_state), &mut effects);
            effects.extend(ws_effects);
            return self.status_json_with_workflow(&effects, cancelled_workflow.as_ref());
        }
        self.pump_effects(host, blob_encryption, &mut effects);
        self.status_json(&effects)
    }

    fn release_inflight_http_for_offline(&mut self) -> Option<Value> {
        let op = self.driver.take_any_http()?;
        match op {
            PendingHttpOp::ParentLanePage(page) => {
                for lane in page.lanes {
                    if lane.synthetic_membership {
                        continue;
                    }
                    self.engine
                        .scheduler_mut()
                        .settle_success(&lane.admitted_key, lane.admitted_token);
                    self.engine.request_container_crawl(lane.entry.parent_id);
                }
                if let Some(root_lane) = page.root_membership.and_then(|rm| rm.deferred_root_lane) {
                    self.engine
                        .scheduler_mut()
                        .settle_success(&root_lane.admitted_key, root_lane.admitted_token);
                    self.engine
                        .request_container_crawl(root_lane.entry.parent_id);
                }
                None
            }
            PendingHttpOp::DocumentLanePage(page) => {
                for lane in page.lanes {
                    self.engine
                        .scheduler_mut()
                        .settle_success(&lane.admitted_key, lane.admitted_token);
                    self.engine
                        .request_document_lane_crawl(lane.entry.container_id);
                }
                None
            }
            PendingHttpOp::IntentReplay(op) => {
                self.engine
                    .scheduler_mut()
                    .settle_success(&op.admitted_key, op.admitted_token);
                self.engine.request_local_intents_replay();
                None
            }
            PendingHttpOp::DocumentSync(op) => {
                self.engine
                    .scheduler_mut()
                    .settle_success(&op.admitted_key, op.admitted_token);
                if op.machine.app_kind() == tearleads_engine::editing::CONTAINER_METADATA_APP_KIND {
                    self.engine
                        .request_metadata_document_sync(op.local_id, op.document_id);
                } else {
                    self.engine
                        .request_document_sync(op.local_id, op.document_id);
                }
                None
            }
            PendingHttpOp::AttachmentSync(op) => {
                self.engine
                    .scheduler_mut()
                    .settle_success(&op.admitted_key, op.admitted_token);
                self.engine
                    .request_attachment_sync(op.local_id, op.document_id);
                None
            }
            PendingHttpOp::RefreshOrganizationMemberships { .. } => {
                self.memberships.refresh_pending = true;
                None
            }
            PendingHttpOp::MintWsTicket { .. } | PendingHttpOp::Logout { .. } => None,
            other => encode_logout_cancelled_workflow(other),
        }
    }

    pub(crate) fn logout_with_options<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        revoke_session: bool,
    ) -> Value {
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

        if revoke_session && self.engine.session().is_some() {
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
}
