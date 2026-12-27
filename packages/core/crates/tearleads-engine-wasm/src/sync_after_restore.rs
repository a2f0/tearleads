//! What a running sync does once a restore has replaced the rows of the local database.

use tearleads_client::sync::http_slots::HttpSlotClass;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;

use crate::host_bridge::{EngineHostCallbacks, HostRng, HostStoragePort};
use crate::session_state::WasmEngineState;
use crate::sync_effects::PendingHttpOp;
use crate::sync_runtime::WasmSyncRuntime;

impl WasmSyncRuntime {
    /// A restore has replaced the rows. What sync knew about the old ones is forgotten, and
    /// the server is asked for everything again: a restore keeps no mark of what was read,
    /// and the pauses of the organizations are as old as the file. What waits in the file to
    /// be sent goes out as soon as those are read. Without a session, the next one does that.
    fn note_restore<H: EngineHostCallbacks>(&mut self, host: &H) {
        self.first_request_since_restore = self.driver.next_request_id();
        self.attempted_root_proof_backfills.get_mut().clear();
        *self.engine.held_citations_mut() = HeldProjectionCitations::default();
        self.engine.forget_organization_pauses();
        self.memberships.refresh_pending = true;
        self.engine.request_container_crawl(None);
        if let Some(executor) = self.executor.as_mut() {
            executor.clear_prefetched_doc_caches();
            let mut storage = HostStoragePort::new(host);
            self.enqueue_durable_pending_syncs(&mut storage, &mut HostRng::new(host), false);
            self.engine.request_local_intents_replay();
        }
    }

    /// Whether `op` was sent before a restore, for rows that are gone. Its answer would say
    /// of the restored ones that they are up to date. A sign-out ends the session whatever
    /// the rows are.
    pub(crate) fn is_outdated_by_restore(&self, op: &PendingHttpOp) -> bool {
        op.request_id() < self.first_request_since_restore
            && !matches!(op, PendingHttpOp::MintWsTicket { .. })
            && op.slot_use().class != HttpSlotClass::Logout
    }
}

impl WasmEngineState {
    /// Forgets what the engine keeps in memory about the rows that a restore has replaced.
    pub(crate) fn note_restore<H: EngineHostCallbacks>(&mut self, host: &H) {
        self.editing_sessions.clear();
        self.primary_doc_cache.clear();
        self.slice_badge_counts.clear();
        if let Some(sync) = self.sync.as_mut() {
            sync.note_restore(host);
        }
    }
}
