//! Explicit deferral state and atomic execution for Rebuild Sync State's
//! principal policy and history cache clear on [`WasmSyncRuntime`].

use tearleads_client::repos::principal_history::clear_principal_policy_caches;
use tearleads_core::canonical::StringSet;
use tearleads_engine::sync::SyncError;

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::sync_effects::PendingHttpOp;
use crate::sync_runtime::WasmSyncRuntime;
use crate::sync_state::WasmSyncDriverState;

impl WasmSyncDriverState {
    /// Whether any in-flight tape/intent replay or remote workflow may read
    /// live SQLite principal policy rows or `executor.group_policies()` on its
    /// next turn, so a Rebuild policy-cache clear must wait for it to settle.
    pub(crate) fn has_open_policy_consumer(&self) -> bool {
        self.has_open_replay()
            || self
                .ops()
                .any(|op| matches!(op, PendingHttpOp::RemoteWorkflow(_)))
    }
}

/// Explicit state for a Rebuild policy-cache clear waiting for an in-flight
/// tape/intent replay or remote workflow to settle before wiping cached policy
/// rows and live executor maps.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) enum PendingPolicyCacheClear {
    #[default]
    Idle,
    /// Clear derived policy/history caches across all organizations.
    All,
    /// Clear derived policy/history caches for these specific organizations.
    Organizations(StringSet),
}

impl PendingPolicyCacheClear {
    pub(crate) fn is_idle(&self) -> bool {
        matches!(self, Self::Idle)
    }

    pub(crate) fn request(&mut self, organization_id: Option<&str>) {
        match (self, organization_id) {
            (slot, None) => *slot = Self::All,
            (Self::All, Some(_)) => {}
            (slot @ Self::Idle, Some(org_id)) => {
                let mut orgs = StringSet::new();
                let _ = orgs.insert(org_id.to_owned());
                *slot = Self::Organizations(orgs);
            }
            (Self::Organizations(orgs), Some(org_id)) => {
                let _ = orgs.insert(org_id.to_owned());
            }
        }
    }

    pub(crate) fn take(&mut self) -> Self {
        std::mem::take(self)
    }
}

impl WasmSyncRuntime {
    pub(crate) fn clear_or_defer_policy_caches<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        organization_id: Option<&str>,
    ) -> Result<(), (&'static str, String)> {
        if !self.online {
            return Err((
                "sync_offline",
                "syncRefreshRootLane cannot clear principal policy caches while offline".to_owned(),
            ));
        }
        if self.driver.has_open_policy_consumer() {
            self.pending_policy_cache_clear.request(organization_id);
            return Ok(());
        }
        self.apply_policy_cache_clear(host, organization_id)
    }

    /// Flushes a deferred policy-cache clear once no tape/intent replay or
    /// remote workflow is in flight. Returns `true` when a clear is still
    /// waiting on an in-flight operation so `pump_effects` holds new background
    /// passes until the clear has run.
    pub(crate) fn flush_pending_policy_cache_clear<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
    ) -> bool {
        if self.pending_policy_cache_clear.is_idle() {
            return false;
        }
        if !self.online || self.driver.has_open_policy_consumer() {
            return true;
        }
        let result = match self.pending_policy_cache_clear.take() {
            PendingPolicyCacheClear::Idle => Ok(()),
            PendingPolicyCacheClear::All => self.apply_policy_cache_clear(host, None),
            PendingPolicyCacheClear::Organizations(orgs) => {
                let mut res = Ok(());
                for org in orgs {
                    if let Err(err) = self.apply_policy_cache_clear(host, Some(&org)) {
                        res = Err(err);
                        break;
                    }
                }
                res
            }
        };
        if let Err((_code, message)) = result {
            self.engine
                .record_lane_failure("policy_cache_clear", &SyncError::Protocol(message));
        } else {
            self.engine.clear_lane_failure("policy_cache_clear");
        }
        false
    }

    fn apply_policy_cache_clear<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        organization_id: Option<&str>,
    ) -> Result<(), (&'static str, String)> {
        let mut storage = HostStoragePort::new(host);
        let cleared_groups = clear_principal_policy_caches(&mut storage, organization_id)
            .map_err(crate::cmd_errors::repo_err)?;
        self.engine.held_citations_mut().directories.clear();
        if let Some(executor) = self.executor.as_mut() {
            executor.clear_prefetched_doc_caches();
            match cleared_groups {
                None => executor.clear_group_policies(),
                Some(group_ids) => executor.remove_group_policies(&group_ids),
            }
        }
        while let Some(cancelled) = self.driver.cancel_inflight_live_sync() {
            self.request_again(cancelled);
        }
        Ok(())
    }
}
