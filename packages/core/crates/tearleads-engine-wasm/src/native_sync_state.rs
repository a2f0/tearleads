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
    /// (skipping user-held `slot_taken`/`path_too_deep`, sync-paused org, and
    /// access-revoked intents that cannot make progress autonomously).
    pub fn has_runnable_local_intents<H: EngineHostCallbacks>(&self, host: &H) -> bool {
        let Some(rt) = self.sync.as_ref() else {
            return false;
        };
        !matches!(
            select_next_eligible_intent(rt, host),
            Ok(SelectedIntent::None)
        )
    }
}
