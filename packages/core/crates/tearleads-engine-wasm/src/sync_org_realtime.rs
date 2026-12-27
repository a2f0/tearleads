//! Organization read-model WebSocket declaration refresh and hint/ack routing
//! for [`WasmSyncRuntime`] (#3424).

use tearleads_client::execution::HostEffect;
use tearleads_client::ports::WebSocketState;
use tearleads_client::repos::org_read_model::{
    load_applied_org_read_model_cursor, load_org_read_model_state,
};
use tearleads_core::canonical::StringMap;
use tearleads_engine::sync::realtime::RealtimeEffects;

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::sync_effects::EffectWebSocketPort;
use crate::sync_runtime::WasmSyncRuntime;

fn enqueue_pending_org_read_model_sync(
    pending: &mut StringMap<Option<String>>,
    org_id: &str,
    cursor: Option<String>,
) {
    if let Some(existing) = pending.get_mut(org_id) {
        if cursor.is_none() {
            *existing = None;
        } else if existing.is_some() {
            *existing = cursor;
        }
    } else {
        let _ = pending.insert(org_id.to_owned(), cursor);
    }
}

impl WasmSyncRuntime {
    /// Refreshes the held `readModelCursor` (and drops paused orgs) right before
    /// `engine.on_ws_open` sends `known_organizations`, so unchanged reconnects
    /// skip `GET /organizations/:id/read-model`.
    pub(crate) fn refresh_declared_org_before_ws_open<H: EngineHostCallbacks>(&mut self, host: &H) {
        let desired_org = self
            .engine
            .realtime()
            .desired_organization_id()
            .map(str::to_owned);
        let Some(org_id) = desired_org else {
            return;
        };
        if self.engine.is_organization_sync_blocked(&org_id) {
            let mut ws_clear = EffectWebSocketPort::new(WebSocketState::Closed);
            let _ = self
                .engine
                .realtime_mut()
                .set_desired_organization_with_cursor(&mut ws_clear, None, None);
            return;
        }
        let cursor = self.engine.session().and_then(|s| {
            load_applied_org_read_model_cursor(&mut HostStoragePort::new(host), &org_id, &s.user_id)
                .ok()
                .flatten()
        });
        self.engine
            .realtime_mut()
            .set_desired_organization_cursor(cursor.as_deref());
    }

    /// Processes `organization_read_model_changed`, `organization_read_model_access_revoked`,
    /// and matching `known_organizations_ack` effects against local SQLite cursors.
    pub(crate) fn apply_org_read_model_ws_effects<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        rt_effects: &RealtimeEffects,
    ) {
        if rt_effects.organization_read_model_cursors.is_empty()
            && rt_effects.organization_read_model_revoked.is_empty()
            && rt_effects.organization_ack.is_none()
        {
            return;
        }
        let Some(uid) = self.engine.session().map(|s| s.user_id.clone()) else {
            return;
        };
        let mut org_storage = HostStoragePort::new(host);
        for (org_id, cursor) in &rt_effects.organization_read_model_cursors {
            if self.engine.is_organization_sync_blocked(org_id) {
                continue;
            }
            let applied = load_applied_org_read_model_cursor(&mut org_storage, org_id, &uid)
                .ok()
                .flatten();
            if applied.as_deref() != Some(cursor.as_str()) {
                let _ = self.org_read_model_retry.remove(org_id);
                enqueue_pending_org_read_model_sync(
                    &mut self.pending_org_read_model_syncs,
                    org_id,
                    Some(cursor.clone()),
                );
            }
        }
        for org_id in &rt_effects.organization_read_model_revoked {
            if load_applied_org_read_model_cursor(&mut org_storage, org_id, &uid)
                .ok()
                .flatten()
                .is_some()
                || load_org_read_model_state(&mut org_storage, org_id)
                    .ok()
                    .flatten()
                    .is_some()
            {
                self.pending_org_read_model_syncs
                    .insert(org_id.clone(), None);
            }
        }
        if let Some(ack) = &rt_effects.organization_ack
            && let Some(org_id) = ack.organization_id.as_deref()
            && !self.engine.is_organization_sync_blocked(org_id)
        {
            let applied = load_applied_org_read_model_cursor(&mut org_storage, org_id, &uid)
                .ok()
                .flatten();
            if ack.authorized {
                let up_to_date = matches!(
                    (applied.as_deref(), ack.read_model_cursor.as_deref()),
                    (Some(local), Some(remote)) if local == remote
                );
                if up_to_date {
                    let _ = self.org_read_model_retry.remove(org_id);
                    self.schedule_active_org_policy_warm(org_id);
                } else {
                    let _ = self.org_read_model_retry.remove(org_id);
                    enqueue_pending_org_read_model_sync(
                        &mut self.pending_org_read_model_syncs,
                        org_id,
                        ack.read_model_cursor.clone(),
                    );
                }
            } else if applied.is_some()
                || load_org_read_model_state(&mut org_storage, org_id)
                    .ok()
                    .flatten()
                    .is_some()
            {
                self.pending_org_read_model_syncs
                    .insert(org_id.to_owned(), None);
            }
        }
    }

    /// Reconciles the WebSocket `known_organizations` declaration with current
    /// active organization and sync pauses so the socket always tracks the
    /// active unpaused organization (or `None` when paused/unset).
    pub(crate) fn reconcile_declared_organization<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        effects: &mut Vec<HostEffect>,
    ) {
        let target = self
            .active_organization_id()
            .filter(|id| !self.engine.is_organization_sync_blocked(id))
            .map(str::to_owned);
        let desired = self
            .engine
            .realtime()
            .desired_organization_id()
            .map(str::to_owned);
        if let Some(ref org_id) = desired
            && self.engine.is_organization_sync_blocked(org_id)
        {
            let _ = self.pending_org_read_model_syncs.remove(org_id);
            let _ = self.org_read_model_retry.remove(org_id);
            self.checks.org_policy_warm.clear_org(org_id);
        }
        if desired != target {
            self.sync_declared_organization(host, target.as_deref(), effects);
        }
    }

    /// Schedules an exponential-backoff retry (`10s -> 20s -> 40s -> 60s`) for a
    /// failed background read-model sync.
    pub(crate) fn schedule_bg_org_read_model_retry(&mut self, organization_id: &str, now_ms: u64) {
        if self.engine.is_organization_sync_blocked(organization_id) {
            return;
        }
        let attempts = self
            .org_read_model_retry
            .get(organization_id)
            .map_or(0, |(a, _)| *a)
            .saturating_add(1);
        let delay = 10_000_u64
            .saturating_mul(1 << attempts.saturating_sub(1).min(8))
            .min(60_000);
        let _ = self.org_read_model_retry.insert(
            organization_id.to_owned(),
            (attempts, now_ms.saturating_add(delay)),
        );
        let _ = self
            .pending_org_read_model_syncs
            .insert(organization_id.to_owned(), None);
    }

    /// Earliest future retry deadline for a failed background read-model sync.
    pub(crate) fn org_read_model_retry_wakeup_ms(&self) -> Option<u64> {
        self.pending_org_read_model_syncs
            .keys()
            .filter(|org_id| !self.engine.is_organization_sync_blocked(org_id))
            .filter_map(|org_id| self.org_read_model_retry.get(org_id).map(|(_, at)| *at))
            .min()
    }
}
