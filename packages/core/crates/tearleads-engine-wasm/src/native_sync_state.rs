//! Native-only [`crate::session_state::WasmEngineState`] sync inspection and
//! teardown helpers used by `tearleads-native`'s in-process sync driver and
//! bounded background sync runner (excluded from `wasm32` builds).

use crate::host_bridge::EngineHostCallbacks;
use crate::session_state::WasmEngineState;
use crate::sync_intent_eligible::{SelectedIntent, select_next_eligible_intent};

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

    /// Returns `true` when the active sync runtime has any runnable local
    /// outbox intent according to the engine's own eligibility selector
    /// (skipping user-held `slot_taken`/`path_too_deep`, sync-paused org,
    /// access-revoked intents, and retry cooldowns expiring after
    /// `remaining_ms`).
    pub fn has_runnable_local_intents<H: EngineHostCallbacks>(
        &self,
        host: &H,
        remaining_ms: u64,
    ) -> bool {
        let Some(rt) = self.sync.as_ref() else {
            return false;
        };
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
    use tearleads_client::repos::intents::{
        LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
        upsert_local_intent,
    };
    use tearleads_engine::sync::coordinator::SyncEngineConfig;

    use crate::host_bridge::{EngineHostCallbacks as _, HostStoragePort};
    use crate::session_state::WasmEngineState;
    use crate::sync_runtime::WasmSyncRuntime;
    use crate::test_host::NativeCallbackHost;

    #[test]
    fn retry_cooldown_beyond_remaining_budget_is_not_runnable() {
        let host = NativeCallbackHost::open_memory().expect("open");
        let mut state = WasmEngineState::new();
        crate::commands::migrate_schema_core(&host, &mut state).expect("migrate");
        let mut rt = WasmSyncRuntime::new(SyncEngineConfig {
            api_origin: "https://api.example.com".to_owned(),
            app_kind: "documents".to_owned(),
            user_id: "u1".to_owned(),
            device_id: "d1".to_owned(),
        });
        let rec = LocalIntentRecord {
            id: "create-cooldown-1".to_owned(),
            lane: LocalIntentLane::ContainerCreate,
            intent_type: "container.create".to_owned(),
            subject_id: "c-create-1".to_owned(),
            local_id: None,
            target_container_id: "root-1".to_owned(),
            source_container_id: None,
            replace_linked_containers: false,
            remote_container_id: None,
            remote_metadata_document_id: None,
            remote_metadata_access_state_hash: None,
            sync_status: LocalIntentSyncStatus::Pending,
            hold: LocalIntentHold::None,
            failure_code: None,
            last_error: None,
            last_attempted_at: None,
            created_at: "2026-04-01T00:00:00.000Z".to_owned(),
            updated_at: "2026-04-01T00:00:00.000Z".to_owned(),
        };
        upsert_local_intent(&mut HostStoragePort::new(&host), &rec).expect("seed");
        // Records a >= 2,000 ms retry cooldown from host.now_ms().
        let retry_at = rt.record_adoption_retry_backoff("c-create-1", host.now_ms());
        assert!(retry_at >= host.now_ms() + 2_000);
        assert!(matches!(
            super::select_next_eligible_intent(&rt, &host),
            Ok(super::SelectedIntent::RetryCooldown { retry_at_ms }) if retry_at_ms == retry_at
        ));
        state.sync = Some(rt);

        // Cooldown past a 500 ms remaining budget is NOT runnable.
        assert!(!state.has_runnable_local_intents(&host, 500));
        // Cooldown within a 10,000 ms remaining budget IS runnable.
        assert!(state.has_runnable_local_intents(&host, 10_000));
    }
}
