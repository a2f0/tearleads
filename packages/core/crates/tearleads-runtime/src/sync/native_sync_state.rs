//! Native-only [`crate::session_state::WasmEngineState`] sync inspection and
//! teardown helpers used by `tearleads-native`'s in-process sync driver and
//! bounded background sync runner (excluded from `wasm32` builds).

use crate::host_bridge::EngineHostCallbacks;
use crate::session_state::WasmEngineState;
use crate::sync::intents::sync_intent_eligible::{SelectedIntent, select_next_eligible_intent};

impl WasmEngineState {
    /// Drops only the in-memory sync runtime (zeroizing session tokens,
    /// credentials, and ephemeral sync caches) without running logout-only
    /// persistent SQLite cleanup such as `forget_names_on_logout`. Used when a
    /// headless background sync pass exits while the user remains signed in.
    pub fn clear_sync_runtime(&mut self) {
        self.sync = None;
    }

    /// Returns `true` when an in-memory sync runtime has been initialized on
    /// this engine instance.
    #[must_use]
    pub const fn has_sync_runtime(&self) -> bool {
        self.sync.is_some()
    }

    /// Returns `true` when the sync runtime is online (or uninitialized).
    #[must_use]
    pub fn is_sync_online(&self) -> bool {
        self.sync.as_ref().is_none_or(|rt| rt.online)
    }

    /// Returns `true` when the active sync runtime still has runnable
    /// background work: either deferred discovery recovery waiting on the
    /// WebSocket ack/close (`pending_ack_discovery_recovery`), or a runnable
    /// local outbox intent under the engine's eligibility selector (skipping
    /// user-held `slot_taken`/`path_too_deep`, sync-paused org, access-revoked
    /// intents, retry cooldowns expiring after `remaining_ms`, and — when
    /// `require_credentials` is true — intents when no executor is installed).
    pub fn has_runnable_local_intents<H: EngineHostCallbacks>(
        &self,
        host: &H,
        remaining_ms: u64,
        require_credentials: bool,
    ) -> bool {
        let Some(rt) = self.sync.as_ref() else {
            return false;
        };
        if rt.pending_ack_discovery_recovery {
            return true;
        }
        if require_credentials && rt.executor.is_none() {
            return false;
        }
        let deadline_ms = host.now_ms().saturating_add(remaining_ms);
        match select_next_eligible_intent(rt, host) {
            Ok(SelectedIntent::None) => false,
            Ok(SelectedIntent::RetryCooldown { retry_at_ms }) => retry_at_ms <= deadline_ms,
            _ => true,
        }
    }
}

#[cfg(test)]
mod tests {
    use tearleads_client::ports::{SqlQuery, StoragePort as _};
    use tearleads_engine::sync::coordinator::SyncEngineConfig;

    use crate::host_bridge::{EngineHostCallbacks as _, HostStoragePort};
    use crate::session_state::WasmEngineState;
    use crate::sync::sync_runtime::WasmSyncRuntime;
    use crate::test_host::NativeCallbackHost;

    #[test]
    fn retry_cooldown_beyond_remaining_budget_is_not_runnable() {
        let host = NativeCallbackHost::open_memory().expect("open");
        let mut state = WasmEngineState::new();
        crate::proto_system::migrate_schema_core(&host, &mut state).expect("migrate");
        let mut rt = WasmSyncRuntime::new(SyncEngineConfig {
            api_origin: "https://api.example.com".to_owned(),
            app_kind: "documents".to_owned(),
            user_id: "u1".to_owned(),
            device_id: "d1".to_owned(),
        });
        HostStoragePort::new(&host)
            .exec(&SqlQuery {
                sql: concat!(
                    "INSERT INTO local_intents ",
                    "(id, lane, intent_type, subject_id, target_container_id, sync_status, created_at, updated_at) ",
                    "VALUES ('create-cooldown-1', 'container.create', 'container.create', 'c-create-1', 'root-1', 'pending', '2026-04-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z')"
                )
                .to_owned(),
                bindings: Vec::new(),
            })
            .expect("seed");
        let retry_at = rt.record_adoption_retry_backoff("c-create-1", host.now_ms());
        assert!(retry_at >= host.now_ms() + 2_000);
        assert!(matches!(
            super::select_next_eligible_intent(&rt, &host),
            Ok(super::SelectedIntent::RetryCooldown { retry_at_ms }) if retry_at_ms == retry_at
        ));
        state.sync = Some(rt);

        assert!(!state.has_runnable_local_intents(&host, 500, false));
        assert!(state.has_runnable_local_intents(&host, 10_000, false));
        assert!(!state.has_runnable_local_intents(&host, 10_000, true));
    }
}
