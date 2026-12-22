//! Runtime followups for refuted folder roles: parent re-crawl scheduling,
//! owed document-lane wakeups, and releasing held unsent documents once a
//! confirmed system folder is present.

use tearleads_client::execution::HostEffect;
use tearleads_client::repos::refuted_container_roles::{
    has_believed_refuted_roles, list_confirmed_system_folders_with_held_documents,
    list_parents_seeking_refuted_roles,
};
use tearleads_client::repos::waiting_moves::wake_blocked_cancelled_container_moves_in_tx;
use tearleads_engine::editing::{SystemFolder, release_held_documents};

use crate::host_bridge::{EngineHostCallbacks, HostRng, HostStoragePort, format_epoch_ms_iso};
use crate::sync_runtime::WasmSyncRuntime;
use crate::sync_state::IntentReplayWaitState;
use crate::sync_step_lanes::live_sync_invalidation_effect;

pub(crate) fn release_held_for_folder<H: EngineHostCallbacks>(
    host: &H,
    storage: &mut HostStoragePort<'_, H>,
    container_id: &str,
    organization_id: &str,
    system_slot: &str,
    now_iso: &str,
) -> bool {
    let mut rng = HostRng::new(host);
    let folder = SystemFolder {
        container_id,
        organization_id,
        system_slot,
    };
    matches!(
        release_held_documents(storage, &mut rng, &folder, now_iso),
        Ok(true)
    )
}

impl WasmSyncRuntime {
    /// Releases held documents once any confirmed system folder matches a
    /// refuted role (even if confirmed outside metadata sync or across restarts).
    pub(crate) fn release_held_documents_for_confirmed_folders<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) {
        let mut storage = HostStoragePort::new(host);
        let app_kind = self.engine.config().app_kind.clone();
        let owners = list_confirmed_system_folders_with_held_documents(&mut storage, &app_kind)
            .unwrap_or_default();
        if owners.is_empty() {
            return;
        }
        let now_iso = format_epoch_ms_iso(now_ms);
        let mut released_any = false;
        for (cid, org_id, slot) in &owners {
            released_any |=
                release_held_for_folder(host, &mut storage, cid, org_id, slot, &now_iso);
        }
        if released_any {
            self.intent_replay_wait = IntentReplayWaitState::Idle;
            self.engine.request_local_intents_replay();
            effects.push(live_sync_invalidation_effect());
        }
    }

    /// Continues what waited for a verified signed head, whatever that was read for: a
    /// cancelled move whose way the head has freed, and the work of refuted roles. For
    /// those it schedules parent-lane crawls while they seek a signed owner, enqueues owed
    /// document lanes, and releases held documents once any confirmed system folder
    /// matches.
    pub(crate) fn settle_refuted_role_followups<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) {
        let mut storage = HostStoragePort::new(host);
        if wake_blocked_cancelled_container_moves_in_tx(&mut storage, &format_epoch_ms_iso(now_ms))
            .is_ok_and(|woken| woken > 0)
        {
            self.intent_replay_wait = IntentReplayWaitState::Idle;
            self.engine.request_local_intents_replay();
        }
        if !has_believed_refuted_roles(&mut storage).unwrap_or(false) {
            return;
        }
        for parent_id in list_parents_seeking_refuted_roles(&mut storage).unwrap_or_default() {
            self.engine.request_container_crawl(Some(parent_id));
        }
        self.enqueue_owed_document_lanes(host);
        self.release_held_documents_for_confirmed_folders(host, now_ms, effects);
    }
}
