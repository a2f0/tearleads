//! Organization read-model WebSocket declaration refresh, hint/ack routing,
//! and explicit background sync schedule for [`WasmSyncRuntime`] (#3424).

use tearleads_client::execution::HostEffect;
use tearleads_client::ports::WebSocketState;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::org_read_model::{
    load_applied_org_read_model_cursor, load_org_read_model_state,
};
use tearleads_core::canonical::StringMap;
use tearleads_engine::sync::error::SyncError;
use tearleads_engine::sync::realtime::RealtimeEffects;

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::sync::sync_effects::EffectWebSocketPort;
use crate::sync::sync_runtime::WasmSyncRuntime;

const BG_ORG_SYNC_BASE_RETRY_MS: u64 = 10_000;
const BG_ORG_SYNC_MAX_RETRY_MS: u64 = 60_000;

/// Shared retryability classifier for background organization read-model and
/// policy-warm passes (`5xx`/timeout/network, port I/O, and SQLite storage errors).
pub(crate) fn is_retryable_bg_sync_error(err: &SyncError) -> bool {
    match err {
        SyncError::HttpStatus(http) if matches!(http.status, 403 | 404 | 410) => false,
        other => {
            other.is_transient_failure()
                || matches!(
                    other,
                    SyncError::Port(_) | SyncError::Repo(RepoError::Storage(_))
                )
        }
    }
}

/// Per-organization schedule state for background read-model reconciliation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum OrgReadModelSyncState {
    /// Ready to run immediately (`Some(cursor)` skips if already applied locally;
    /// `None` forces reconciliation, e.g. revocation or interrupted retry).
    Due {
        expected_cursor: Option<String>,
        revocation: bool,
    },
    /// Waiting out exponential backoff (`10s -> 20s -> 40s -> 60s`) after a
    /// retryable background failure.
    Resting {
        retry_at_ms: u64,
        attempts: u32,
        revocation: bool,
    },
}

/// Typed events driving [`OrgReadModelSyncState`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum OrgReadModelSyncEvent {
    Hint {
        expected_cursor: Option<String>,
    },
    Urgent,
    Failed {
        prior_attempts: u32,
        now_ms: u64,
        revocation: bool,
    },
}

impl OrgReadModelSyncState {
    /// Pure transition for one organization's background read-model schedule.
    pub(crate) fn transition(current: Option<Self>, event: OrgReadModelSyncEvent) -> Self {
        match event {
            OrgReadModelSyncEvent::Urgent => Self::Due {
                expected_cursor: None,
                revocation: true,
            },
            OrgReadModelSyncEvent::Hint { expected_cursor } => match current {
                Some(Self::Due {
                    expected_cursor: existing,
                    revocation,
                }) => {
                    let merged = match (existing, expected_cursor) {
                        (None, _) | (_, None) => None,
                        (Some(_), Some(next)) => Some(next),
                    };
                    Self::Due {
                        expected_cursor: merged,
                        revocation,
                    }
                }
                // Any fresh hint clears Resting backoff so commits/revocations run now.
                Some(Self::Resting { revocation, .. }) => Self::Due {
                    expected_cursor: if revocation { None } else { expected_cursor },
                    revocation,
                },
                None => Self::Due {
                    expected_cursor,
                    revocation: false,
                },
            },
            OrgReadModelSyncEvent::Failed {
                prior_attempts,
                now_ms,
                revocation,
            } => match current {
                // Keep a newer Due hint that arrived while the failed pass was in flight.
                Some(Self::Due {
                    expected_cursor,
                    revocation: existing_revocation,
                }) => Self::Due {
                    expected_cursor: if existing_revocation || revocation {
                        None
                    } else {
                        expected_cursor
                    },
                    revocation: existing_revocation || revocation,
                },
                None | Some(Self::Resting { .. }) => {
                    let existing_revocation = matches!(
                        current,
                        Some(Self::Resting {
                            revocation: true,
                            ..
                        })
                    );
                    let attempts = prior_attempts.saturating_add(1);
                    let delay = BG_ORG_SYNC_BASE_RETRY_MS
                        .saturating_mul(1 << attempts.saturating_sub(1).min(8))
                        .min(BG_ORG_SYNC_MAX_RETRY_MS);
                    Self::Resting {
                        retry_at_ms: now_ms.saturating_add(delay),
                        attempts,
                        revocation: existing_revocation || revocation,
                    }
                }
            },
        }
    }

    fn is_due(&self, now_ms: u64) -> bool {
        match self {
            Self::Due { .. } => true,
            Self::Resting { retry_at_ms, .. } => *retry_at_ms <= now_ms,
        }
    }

    const fn is_revocation(&self) -> bool {
        match self {
            Self::Due { revocation, .. } | Self::Resting { revocation, .. } => *revocation,
        }
    }
}

/// Owns the per-organization background read-model queue and retry backoff as
/// one explicit state machine so pending demand and backoff can never drift.
#[derive(Debug, Default)]
pub(crate) struct OrgReadModelSyncQueue {
    entries: StringMap<OrgReadModelSyncState>,
}

impl OrgReadModelSyncQueue {
    pub(crate) fn enqueue_hint(&mut self, org_id: &str, expected_cursor: Option<String>) {
        let prev = self.entries.remove(org_id);
        let next = OrgReadModelSyncState::transition(
            prev,
            OrgReadModelSyncEvent::Hint { expected_cursor },
        );
        let _ = self.entries.insert(org_id.to_owned(), next);
    }

    pub(crate) fn enqueue_urgent(&mut self, org_id: &str) {
        let prev = self.entries.remove(org_id);
        let next = OrgReadModelSyncState::transition(prev, OrgReadModelSyncEvent::Urgent);
        let _ = self.entries.insert(org_id.to_owned(), next);
    }

    pub(crate) fn rest(
        &mut self,
        org_id: &str,
        prior_attempts: u32,
        revocation: bool,
        now_ms: u64,
    ) {
        let prev = self.entries.remove(org_id);
        let next = OrgReadModelSyncState::transition(
            prev,
            OrgReadModelSyncEvent::Failed {
                prior_attempts,
                now_ms,
                revocation,
            },
        );
        let _ = self.entries.insert(org_id.to_owned(), next);
    }

    pub(crate) fn clear_org(&mut self, org_id: &str) {
        let _ = self.entries.remove(org_id);
    }

    pub(crate) fn clear_non_revocation_org(&mut self, org_id: &str) {
        if self
            .entries
            .get(org_id)
            .is_some_and(|state| !state.is_revocation())
        {
            let _ = self.entries.remove(org_id);
        }
    }

    /// Clears backoff after a settled read without dropping a newer `Due` hint.
    pub(crate) fn clear_resting(&mut self, org_id: &str) {
        if matches!(
            self.entries.get(org_id),
            Some(OrgReadModelSyncState::Resting { .. })
        ) {
            let _ = self.entries.remove(org_id);
        }
    }

    pub(crate) fn clear(&mut self) {
        self.entries.clear();
    }

    pub(crate) fn has_due(&self, now_ms: u64) -> bool {
        self.entries.values().any(|state| state.is_due(now_ms))
    }

    pub(crate) fn due_org_ids(&self, now_ms: u64) -> Vec<String> {
        self.entries
            .iter()
            .filter(|(_, state)| state.is_due(now_ms))
            .map(|(org_id, _)| org_id.clone())
            .collect()
    }

    pub(crate) fn take_org(&mut self, org_id: &str) -> Option<(Option<String>, u32, bool)> {
        match self.entries.remove(org_id)? {
            OrgReadModelSyncState::Due {
                expected_cursor,
                revocation,
            } => Some((expected_cursor, 0, revocation)),
            OrgReadModelSyncState::Resting {
                attempts,
                revocation,
                ..
            } => Some((None, attempts, revocation)),
        }
    }

    pub(crate) fn next_wakeup_ms(&self, mut is_blocked: impl FnMut(&str) -> bool) -> Option<u64> {
        self.entries
            .iter()
            .filter(|(org_id, _)| !is_blocked(org_id))
            .filter_map(|(_, state)| match state {
                OrgReadModelSyncState::Resting { retry_at_ms, .. } => Some(*retry_at_ms),
                OrgReadModelSyncState::Due { .. } => None,
            })
            .min()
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
                self.org_read_model_syncs
                    .enqueue_hint(org_id, Some(cursor.clone()));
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
                self.org_read_model_syncs.enqueue_urgent(org_id);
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
                    self.org_read_model_syncs.clear_resting(org_id);
                    self.schedule_active_org_policy_warm(org_id);
                } else {
                    self.org_read_model_syncs
                        .enqueue_hint(org_id, ack.read_model_cursor.clone());
                }
            } else if applied.is_some()
                || load_org_read_model_state(&mut org_storage, org_id)
                    .ok()
                    .flatten()
                    .is_some()
            {
                self.org_read_model_syncs.enqueue_urgent(org_id);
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
        if desired != target {
            if let Some(ref old_org) = desired {
                self.org_read_model_syncs.clear_non_revocation_org(old_org);
                self.checks.org_policy_warm.clear_org(old_org);
            }
            self.sync_declared_organization(host, target.as_deref(), effects);
        }
    }

    /// Schedules an exponential-backoff retry (`10s -> 20s -> 40s -> 60s`) for a
    /// failed background read-model sync. Foreign (non-active) organizations are
    /// dropped unless the pass was triggered by an access revocation.
    pub(crate) fn schedule_bg_org_read_model_retry(
        &mut self,
        organization_id: &str,
        prior_attempts: u32,
        revocation: bool,
        now_ms: u64,
    ) {
        if self.engine.is_organization_sync_blocked(organization_id) {
            return;
        }
        if !revocation && self.active_organization_id() != Some(organization_id) {
            return;
        }
        self.org_read_model_syncs
            .rest(organization_id, prior_attempts, revocation, now_ms);
    }

    /// Earliest future retry deadline for a failed background read-model sync.
    pub(crate) fn org_read_model_retry_wakeup_ms(&self) -> Option<u64> {
        self.org_read_model_syncs
            .next_wakeup_ms(|org_id| self.engine.is_organization_sync_blocked(org_id))
    }
}

#[cfg(test)]
#[path = "sync_org_realtime_tests.rs"]
mod tests;
