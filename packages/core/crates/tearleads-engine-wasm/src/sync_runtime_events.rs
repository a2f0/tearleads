//! WebSocket lifecycle, online/offline suspension, and logout handlers for
//! [`WasmSyncRuntime`].

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{WebSocketFrame, WebSocketState};
use tearleads_client::repos::local_sync_notices::forget_kept_folder_names;
use tearleads_client::repos::org_read_model::load_applied_org_read_model_cursor;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::auth::logout_session;
use tearleads_engine::sync::coordinator::{SyncEngineDeps, SyncEngineLifecycle};
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::realtime::{RealtimeEffects, RealtimeOutcomeKind};

use crate::enrollment_retry::{EnrollmentRetry, EnrollmentRetryEvent};
use crate::host_bridge::{
    EngineHostCallbacks, FixedClock, HostBlobStore, HostRng, HostStoragePort,
};
use crate::personal_org_rotation_retry::{PersonalOrgRotationEvent, PersonalOrgRotationRetry};
use crate::session_renewal::SessionRenewal;
use crate::session_state::SyncHostDeps;
use crate::sync_cancelled_workflows::{CancelReason, cancel_workflow};
use crate::sync_effects::{EffectWebSocketPort, PendingHttpOp, StepHttpPort};
use crate::sync_root_refresh_runtime::policy_cache_clear::PendingPolicyCacheClear;
use crate::sync_runtime::WasmSyncRuntime;
use crate::sync_runtime::shared_org_rotation_retry::SharedOrgRotationEvent;
use crate::sync_state::{DriverEvent, IntentReplayWaitState, RootListingRefreshEvent};

/// Both ways to log out call this. Neither fails because of it.
pub(crate) fn forget_names_on_logout<H: EngineHostCallbacks>(host: &H) {
    let _ = forget_kept_folder_names(&mut HostStoragePort::new(host));
}

impl WasmSyncRuntime {
    pub(crate) fn on_ws_open<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        sync_deps: &mut SyncHostDeps<'_>,
    ) -> Result<Vec<HostEffect>, (&'static str, String)> {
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
                self.engine.clear_lane_failure("realtime:open");
                self.pump_effects(host, sync_deps, &mut effects);
            }
            Err(err) => {
                self.engine.record_lane_failure("realtime:open", &err);
                self.reconcile_wakeup_timer(now_ms, &mut effects);
            }
        }
        Ok(effects)
    }

    pub(crate) fn on_ws_frame<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        sync_deps: &mut SyncHostDeps<'_>,
        text: &str,
    ) -> Result<Vec<HostEffect>, (&'static str, String)> {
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
                self.engine.clear_lane_failure("realtime:frame");
                self.apply_ws_frame_effects(host, &rt_effects, &mut effects);
                self.pump_effects(host, sync_deps, &mut effects);
            }
            Err(err) => {
                self.engine.record_lane_failure("realtime:frame", &err);
                self.reconcile_wakeup_timer(now_ms, &mut effects);
            }
        }
        Ok(effects)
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
            self.personal_org_rotation
                .apply(PersonalOrgRotationEvent::LocalCheckWanted);
            if let Some(user_id) = self.engine.session().map(|s| s.user_id.clone()) {
                let _ = self.apply_shared_org_rotation_event(
                    SharedOrgRotationEvent::Connected {
                        user_id,
                        now_ms: host.now_ms(),
                    },
                    Some(effects),
                );
            }
            let mut ack_storage = HostStoragePort::new(host);
            let mut ack_rng = HostRng::new(host);
            self.enqueue_durable_outbound_syncs(&mut ack_storage, &mut ack_rng, false);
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

    pub(crate) fn on_ws_close<H: EngineHostCallbacks>(&mut self, host: &H) -> Vec<HostEffect> {
        let now_ms = host.now_ms();
        let mut effects = Vec::new();
        self.driver.transition(
            DriverEvent::WsStateChanged(WebSocketState::Closed),
            &mut effects,
        );
        if !self.online || !self.engine.realtime().connection_state().has_socket() {
            return effects;
        }
        self.engine.on_ws_close(now_ms);
        let _ = self.apply_shared_org_rotation_event(
            SharedOrgRotationEvent::Disconnected,
            Some(&mut effects),
        );
        if std::mem::take(&mut self.pending_ack_discovery_recovery) {
            let mut storage = HostStoragePort::new(host);
            self.enqueue_durable_discovery_syncs(&mut storage);
        }
        self.reconcile_wakeup_timer(now_ms, &mut effects);
        effects
    }

    fn clear_ephemeral_state(&mut self) {
        self.executor = None;
        self.pending_document_syncs.clear();
        self.pending_metadata_syncs.clear();
        self.pending_attachment_syncs.clear();
        self.held_by_moves.clear();
        self.intent_replay_wait = IntentReplayWaitState::Idle;
        self.transition_root_refresh(RootListingRefreshEvent::Reset);
        self.pending_policy_cache_clear = PendingPolicyCacheClear::Idle;
        self.primary_doc_cache_dirty = false;
        *self.engine.held_citations_mut() = HeldProjectionCitations::default();
        self.sensitive_workflow_results.clear();
        self.session_renewal = SessionRenewal::default();
        self.enrollment_retry = EnrollmentRetry::Idle;
        self.personal_org_rotation = PersonalOrgRotationRetry::default();
        let _ = self.end_shared_org_rotation();
        self.dropped_http_pump = crate::sync_background::DroppedHttpPump::Idle;
        self.launch_move_wake = crate::sync_runtime::LaunchMoveWakeState::Pending;
        self.initiator_pairings.clear();
        self.session_root_binding = None;
        self.rejected_reconcile_targets.clear();
        self.attempted_root_proof_backfills.get_mut().clear();
        self.unsettled_deletion_orgs.clear();
        self.pending_deleted_create_widening.clear();
        self.claimed_role_ids.clear();
        let _ = self.clear_adoption_retry_backoff();
        self.pending_login_ws_ticket = None;
        self.primed_bootstrap = None;
        self.pending_org_read_model_syncs.clear();
        self.checks.clear();
        self.inspected_pairings.clear();
        self.pending_ack_discovery_recovery = false;
        self.memberships.clear();
        let _ = self.download_history.clear();
    }

    pub(crate) fn set_online<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        sync_deps: &mut SyncHostDeps<'_>,
        online: bool,
    ) -> (Vec<HostEffect>, Option<Value>) {
        if self.engine.lifecycle() == SyncEngineLifecycle::LoggedOut {
            return (Vec::new(), None);
        }
        if self.online == online {
            return (Vec::new(), None);
        }
        self.online = online;
        self.enrollment_retry.apply(EnrollmentRetryEvent::RetryNow);
        self.personal_org_rotation
            .apply(PersonalOrgRotationEvent::RetryNow);
        let mut effects = Vec::new();
        if !online {
            let _ = self.apply_shared_org_rotation_event(
                SharedOrgRotationEvent::Disconnected,
                Some(&mut effects),
            );
            self.settle_logins_for_offline(host, &mut effects);
            self.settle_removals_for_offline(host, &mut effects);
            self.cancel_inflight_http(host, &mut effects);
            self.driver
                .transition(DriverEvent::SuspendOffline, &mut effects);
            self.drive_ws(&mut effects, |engine, ws| {
                engine.realtime_mut().suspend_for_offline(ws);
            });
            return (effects, self.cancelled_workflow_results.first().cloned());
        }
        if self.clear_adoption_retry_backoff() {
            self.engine.request_local_intents_replay();
        }
        self.engine.scheduler_mut().retry_failed_lanes_first();
        if self.executor.is_some() {
            let mut storage = HostStoragePort::new(host);
            let mut rng = HostRng::new(host);
            self.enqueue_durable_outbound_syncs(&mut storage, &mut rng, false);
        }
        self.pump_effects(host, sync_deps, &mut effects);
        (effects, None)
    }

    /// Drops every operation in flight: background passes return to their queue,
    /// and each foreground workflow leaves a result for the caller waiting for it.
    pub(crate) fn cancel_inflight_http<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        effects: &mut Vec<HostEffect>,
    ) {
        for op in self.driver.take_all_http() {
            let result = self
                .requeue_interrupted_op(host, op, effects)
                .and_then(|op| {
                    if let PendingHttpOp::RemoteWorkflow(ref wf) = op
                        && let crate::remote_tape::RemoteWorkflowOpState::Tape(st) = wf.as_ref()
                    {
                        self.arm_unanswered_removal_rotation(
                            host,
                            &st.run.spec,
                            wf.server_may_have_committed(),
                            host.now_ms(),
                        );
                    }
                    cancel_workflow(host, op, CancelReason::Stopped, effects)
                });
            self.cancelled_workflow_results.extend(result);
        }
    }

    pub(crate) fn logout_with_options<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        revoke_session: bool,
    ) -> (Vec<HostEffect>, Option<Value>) {
        if self.engine.lifecycle() == SyncEngineLifecycle::LoggedOut {
            return (Vec::new(), None);
        }
        self.drop_own_workflows();
        let mut effects = Vec::new();
        let cancelled = self.driver.take_all_http().into_iter();
        self.cancelled_workflow_results.extend(
            cancelled
                .filter_map(|op| cancel_workflow(host, op, CancelReason::Stopped, &mut effects)),
        );
        self.driver
            .transition(DriverEvent::ResetForLogout, &mut effects);
        self.drive_ws(&mut effects, |engine, ws| {
            engine.realtime_mut().stop(ws);
        });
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
        forget_names_on_logout(host);
        self.clear_ephemeral_state();
        self.engine.enter_logged_out();
        (effects, self.cancelled_workflow_results.first().cloned())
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

    pub(crate) fn request_container_crawl(&mut self, parent_id: Option<String>) {
        self.engine.request_container_crawl(parent_id);
    }

    pub(crate) fn request_document_lane_crawl(&mut self, container_id: String) {
        self.engine.request_document_lane_crawl(container_id);
    }

    pub(crate) fn request_document_sync(&mut self, local_id: String, document_id: String) {
        self.engine
            .scheduler_mut()
            .clear_backoff(&format!("doc:{document_id}"));
        self.engine.request_document_sync(local_id, document_id);
    }

    pub(crate) fn request_metadata_document_sync(
        &mut self,
        container_id: String,
        document_id: String,
    ) {
        self.engine
            .scheduler_mut()
            .clear_backoff(&["meta:", &container_id, ":", &document_id].concat());
        self.engine
            .request_metadata_document_sync(container_id, document_id);
    }

    pub(crate) fn request_local_intents_replay(&mut self) {
        self.engine.request_local_intents_replay();
    }

    /// The page asks for the attachments of a note, so its lost files are tried
    /// once more. The page asks by itself only once for each lost file.
    pub(crate) fn retry_attachment_sync(&mut self, local_id: String, document_id: String) {
        if let Some(executor) = self.executor.as_mut() {
            executor.retry_lost_files(&local_id);
        }
        self.request_attachment_sync_immediately(local_id, document_id);
    }

    pub(crate) fn request_attachment_sync_immediately(
        &mut self,
        local_id: String,
        document_id: String,
    ) {
        self.engine
            .scheduler_mut()
            .clear_backoff(&format!("blob:{document_id}"));
        self.request_attachment_sync(local_id, document_id);
    }

    pub(crate) fn request_attachment_sync(&mut self, local_id: String, document_id: String) {
        self.engine.request_attachment_sync(local_id, document_id);
    }

    fn drive_ws(
        &mut self,
        effects: &mut Vec<HostEffect>,
        update: impl FnOnce(
            &mut tearleads_engine::sync::coordinator::SyncEngine,
            &mut EffectWebSocketPort,
        ),
    ) {
        let mut ws = EffectWebSocketPort::new(self.driver.ws_state());
        update(&mut self.engine, &mut ws);
        let (ws_state, ws_effects) = ws.into_parts();
        self.driver
            .transition(DriverEvent::WsStateChanged(ws_state), effects);
        effects.extend(ws_effects);
    }
}
