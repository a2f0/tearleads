//! WebSocket lifecycle, online/offline suspension, and logout handlers for
//! [`WasmSyncRuntime`].

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{WebSocketFrame, WebSocketState};
use tearleads_client::repos::local_sync_notices::forget_kept_folder_names;
use tearleads_client::repos::org_read_model::{
    list_organizations_with_directory_user, load_applied_org_read_model_cursor,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::editing::DocumentSessionManager;
use tearleads_engine::sync::auth::logout_session;
use tearleads_engine::sync::coordinator::{SyncEngine, SyncEngineDeps, SyncEngineLifecycle};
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

type WsStepDeps<'a, 'h, H> = SyncEngineDeps<
    'a,
    HostStoragePort<'h, H>,
    StepHttpPort,
    EffectWebSocketPort,
    HostBlobStore<'h, H>,
    PureRustBulkCrypto,
    FixedClock,
    HostRng<'h, H>,
>;

impl WasmSyncRuntime {
    fn run_ws_step<'h, H: EngineHostCallbacks, T>(
        &mut self,
        host: &'h H,
        now_ms: u64,
        ws_state: WebSocketState,
        op: impl for<'a> FnOnce(&mut SyncEngine, &mut WsStepDeps<'a, 'h, H>) -> T,
    ) -> (T, Vec<HostEffect>) {
        let mut storage = HostStoragePort::new(host);
        let mut http = StepHttpPort::capture();
        let mut ws = EffectWebSocketPort::new(ws_state);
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
        let out = op(&mut self.engine, &mut deps);
        let (next_state, ws_effects) = ws.into_parts();
        let mut effects = Vec::new();
        self.driver
            .transition(DriverEvent::WsStateChanged(next_state), &mut effects);
        effects.extend(ws_effects);
        (out, effects)
    }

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
        let (open_res, step_effects) =
            self.run_ws_step(host, now_ms, WebSocketState::Open, |engine, deps| {
                engine.on_ws_open(deps)
            });
        effects.extend(step_effects);
        match open_res {
            Ok(()) => {
                self.engine.clear_lane_failure("realtime:open");
                self.pump_effects(host, sync_deps, &mut effects);
            }
            Err(err) => {
                self.engine.record_lane_failure("realtime:open", &err);
                self.reconcile_wakeup_timer(now_ms, sync_deps.editing_sessions, &mut effects);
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
        let ws_state = self.driver.ws_state();
        let (frame_res, mut effects) = self.run_ws_step(host, now_ms, ws_state, |engine, deps| {
            engine.on_ws_frame(deps, &WebSocketFrame::Text(text.to_owned()))
        });
        match frame_res {
            Ok(rt_effects) => {
                self.engine.clear_lane_failure("realtime:frame");
                self.apply_ws_frame_effects(host, &rt_effects, &mut effects);
                self.pump_effects(host, sync_deps, &mut effects);
            }
            Err(err) => {
                self.engine.record_lane_failure("realtime:frame", &err);
                self.reconcile_wakeup_timer(now_ms, sync_deps.editing_sessions, &mut effects);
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
        if !rt_effects.user_key_epochs.is_empty() {
            self.apply_user_key_epoch_hints(host, &rt_effects.user_key_epochs);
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

    fn apply_user_key_epoch_hints<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        epochs: &tearleads_core::canonical::StringMap<u32>,
    ) {
        let now_ms = host.now_ms();
        let own_uid = self.engine.session().map(|s| s.user_id.clone());
        let mut key_storage = HostStoragePort::new(host);
        for (user_id, &key_epoch) in epochs {
            if !self.record_hinted_user_key_epoch(user_id, key_epoch) {
                continue;
            }
            if own_uid.as_deref() == Some(user_id.as_str()) {
                self.personal_org_rotation
                    .apply(PersonalOrgRotationEvent::LocalCheckWanted);
            }
            match list_organizations_with_directory_user(&mut key_storage, user_id) {
                Ok(orgs) => {
                    for (org_id, stored_epoch) in orgs {
                        if stored_epoch.is_none_or(|e| e < i64::from(key_epoch)) {
                            self.note_shared_org_rotation_wanted(Some(org_id), now_ms);
                        }
                    }
                }
                Err(_) => {
                    self.note_shared_org_rotation_wanted(None, now_ms);
                }
            }
        }
    }

    pub(crate) fn on_ws_close<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        editing_sessions: &DocumentSessionManager,
    ) -> Vec<HostEffect> {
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
        self.clear_hinted_user_key_epochs();
        let _ = self.apply_shared_org_rotation_event(
            SharedOrgRotationEvent::Disconnected,
            Some(&mut effects),
        );
        if std::mem::take(&mut self.pending_ack_discovery_recovery) {
            let mut storage = HostStoragePort::new(host);
            self.enqueue_durable_discovery_syncs(&mut storage);
        }
        self.reconcile_wakeup_timer(now_ms, editing_sessions, &mut effects);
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
        self.hinted_user_key_epochs.clear();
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
            self.clear_hinted_user_key_epochs();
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

    fn drive_ws(
        &mut self,
        effects: &mut Vec<HostEffect>,
        update: impl FnOnce(&mut SyncEngine, &mut EffectWebSocketPort),
    ) {
        let mut ws = EffectWebSocketPort::new(self.driver.ws_state());
        update(&mut self.engine, &mut ws);
        let (ws_state, ws_effects) = ws.into_parts();
        self.driver
            .transition(DriverEvent::WsStateChanged(ws_state), effects);
        effects.extend(ws_effects);
    }
}
