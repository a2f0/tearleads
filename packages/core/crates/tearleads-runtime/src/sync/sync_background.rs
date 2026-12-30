//! Starts background sync passes on [`WasmSyncRuntime`] as slots free up.

use tearleads_client::execution::HostEffect;
use tearleads_client::repos::org_read_model::load_applied_org_read_model_cursor;
use tearleads_client::sync::http_slots::BackgroundPass;
use tearleads_client::sync::pauses::OrganizationSyncPauseRead;
use tearleads_engine::sync::coordinator::SyncEngineLifecycle;

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::session_state::SyncHostDeps;
use crate::sync::sync_http_slots::MEMBERSHIPS_READ_MODEL;
use crate::sync::sync_memberships::load_org_pauses_from_storage;
use crate::sync::sync_runtime::WasmSyncRuntime;

#[path = "sync_unused_files.rs"]
mod sync_unused_files;
pub(crate) use sync_unused_files::UnusedFilesSchedule;

/// Idle pause after the latest interactive edit before flushing deferred FTS5
/// search entries in the background sync loop.
pub(crate) const DEFERRED_SEARCH_IDLE_FLUSH_MS: u64 = 1_000;

/// Whether an out-of-band workflow drop needs a sync pump on its late response.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum DroppedHttpPump {
    #[default]
    Idle,
    Needed,
}

impl WasmSyncRuntime {
    pub(crate) fn step<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        sync_deps: &mut SyncHostDeps<'_>,
    ) -> Vec<HostEffect> {
        let mut effects = Vec::new();
        self.pump_effects(host, sync_deps, &mut effects);
        effects
    }

    pub(crate) fn pump_effects<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        sync_deps: &mut SyncHostDeps<'_>,
        effects: &mut Vec<HostEffect>,
    ) {
        let now_ms = host.now_ms();
        if sync_deps.editing_sessions.has_deferred_search_indexes() {
            let mut storage = HostStoragePort::new(host);
            let _ = sync_deps
                .editing_sessions
                .flush_due_deferred_search_indexes(
                    &mut storage,
                    now_ms,
                    DEFERRED_SEARCH_IDLE_FLUSH_MS,
                );
        }
        self.dropped_http_pump = DroppedHttpPump::Idle;
        self.settle_abandoned_roles(host, now_ms);
        if !self.online
            || self.engine.lifecycle() != SyncEngineLifecycle::Active
            || self.engine.session().is_none()
        {
            self.evaluate_unacknowledged_catch_up(now_ms);
            self.reconcile_wakeup_timer(now_ms, sync_deps.editing_sessions, effects);
            return;
        }
        if self.flush_pending_policy_cache_clear(host) {
            self.reconcile_wakeup_timer(now_ms, sync_deps.editing_sessions, effects);
            return;
        }
        if !self.session_renewal.allows_sync() {
            self.evaluate_unacknowledged_catch_up(now_ms);
            if !self.driver.is_http_in_flight() {
                self.try_start_session_renewal(host, now_ms, effects);
            }
            self.reconcile_wakeup_timer(now_ms, sync_deps.editing_sessions, effects);
            return;
        }
        self.evaluate_unacknowledged_catch_up(now_ms);
        self.try_start_open_enrollment(host, now_ms, effects);
        self.try_start_due_personal_org_rotation(host, now_ms, effects);
        self.try_start_due_shared_org_rotation(host, now_ms, effects);
        if !matches!(
            self.engine.pause_read_state(),
            OrganizationSyncPauseRead::Read
        ) {
            let mut storage = HostStoragePort::new(host);
            load_org_pauses_from_storage(&mut storage, &mut self.engine);
        }
        self.reconcile_declared_organization(host, effects);
        if self.admits_background(BackgroundPass::Other, None, now_ms) {
            self.start_background_pass(host, sync_deps, now_ms, effects);
        } else if self.admits_background(BackgroundPass::Discovery, None, now_ms) {
            self.try_admit_discovery_lane(host, now_ms, effects);
        }
        self.delete_unused_files_if_due(host, sync_deps.editing_sessions, now_ms);
        self.reconcile_wakeup_timer(now_ms, sync_deps.editing_sessions, effects);
    }

    /// Starts the most urgent background pass that is due.
    fn start_background_pass<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        sync_deps: &mut SyncHostDeps<'_>,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) {
        let idle = |rt: &Self| rt.admits_background(BackgroundPass::Other, None, now_ms);
        self.try_start_realtime_connect(host, now_ms, effects);
        if !idle(self) {
            return;
        }
        if self
            .engine
            .realtime_mut()
            .poll_reconnect_refresh_retry(now_ms)
        {
            self.engine.request_container_crawl(None);
        }
        self.poll_unacknowledged_catch_up(host, now_ms);
        self.start_pending_org_read_model_sync(host, now_ms, effects);
        if self.memberships.refresh_pending
            && self.admits_background(BackgroundPass::Other, Some(MEMBERSHIPS_READ_MODEL), now_ms)
        {
            self.memberships.refresh_pending = false;
            self.try_start_background_memberships_refresh(now_ms, effects);
        }
        if idle(self) {
            self.try_admit_next_lane(host, sync_deps, now_ms, effects);
        }
        self.start_pending_leave_request_checks(host, now_ms, effects);
        self.start_due_group_names(host, now_ms, effects);
        if idle(self) {
            self.try_start_local_personal_org_rotation(host, now_ms, effects);
        }
        if idle(self) {
            self.try_start_quiet_shared_org_rotation(host, now_ms, effects);
        }
        self.start_due_org_policy_warm(host, now_ms, effects);
    }

    /// Starts the next hinted read-model pass, leaving an organization that a
    /// foreground read is reconciling for later.
    fn start_pending_org_read_model_sync<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) {
        let next_org = |rt: &Self| {
            rt.org_read_model_syncs
                .due_org_ids(now_ms)
                .into_iter()
                .find(|org_id| rt.admits_background(BackgroundPass::Other, Some(org_id), now_ms))
        };
        while let Some(org_id) = next_org(self) {
            let Some((expected_cursor, prior_attempts, revocation)) =
                self.org_read_model_syncs.take_org(&org_id)
            else {
                continue;
            };
            if self.engine.is_organization_sync_blocked(&org_id)
                || (!revocation && self.active_organization_id() != Some(org_id.as_str()))
            {
                continue;
            }
            if let (Some(cursor), Some(uid)) = (
                expected_cursor.as_deref(),
                self.engine.session().map(|s| s.user_id.as_str()),
            ) && load_applied_org_read_model_cursor(
                &mut HostStoragePort::new(host),
                &org_id,
                uid,
            )
            .ok()
            .flatten()
            .as_deref()
                == Some(cursor)
            {
                self.plan_organization_checks(host);
                continue;
            }
            self.try_start_background_org_read_model_sync(
                host,
                org_id,
                prior_attempts,
                revocation,
                now_ms,
                effects,
            );
        }
    }
}

#[cfg(test)]
#[path = "tests_deferred_search.rs"]
mod deferred_search_tests;
