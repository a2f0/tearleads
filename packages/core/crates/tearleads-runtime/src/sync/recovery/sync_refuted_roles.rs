//! Runtime followups for refuted folder roles: parent re-crawl scheduling,
//! owed document-lane wakeups, and releasing held unsent documents once a
//! confirmed system folder is present.

use tearleads_client::execution::HostEffect;
use tearleads_client::repos::container_roles::{
    is_container_identity_proven, list_container_role_claims,
};
use tearleads_client::repos::containers::ContainerRecord;
use tearleads_client::repos::refuted_container_roles::{
    has_believed_refuted_roles, list_confirmed_system_folders_with_held_documents,
    list_parents_seeking_refuted_roles,
};
use tearleads_client::repos::waiting_moves::wake_blocked_cancelled_container_moves_in_tx;
use tearleads_engine::editing::{SystemFolder, release_held_documents};
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;

use crate::host_bridge::{EngineHostCallbacks, HostRng, HostStoragePort, format_epoch_ms_iso};
use crate::slice_dirty::DOCUMENT_ACCESS_SLICES;
use crate::sync::intents::sync_intent_reconcile::reconcile_slot_taken_intents_for_parent;
use crate::sync::sync_runtime::WasmSyncRuntime;
use crate::sync::sync_state::IntentReplayWaitState;
use crate::sync::sync_step_lanes::live_sync_invalidation_effect;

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
    /// Remembers the folders with an unproven role, so that settling one of them
    /// later continues what waited for it. Called after each stored page, and at
    /// the start for what the last session left open.
    pub(crate) fn note_claimed_roles<H: EngineHostCallbacks>(&mut self, host: &H) {
        let mut storage = HostStoragePort::new(host);
        let claims = list_container_role_claims(&mut storage).unwrap_or_default();
        self.claimed_role_ids
            .extend(claims.into_iter().map(|(container_id, _)| container_id));
    }

    pub(crate) fn release_work_for_synced_folder<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        storage: &mut HostStoragePort<'_, H>,
        folder: &ContainerRecord,
        role_settled: bool,
        was_claim_settled: bool,
        now_iso: &str,
    ) -> bool {
        let is_proven_owner = role_settled
            && (folder.server_created_at.is_none()
                || is_container_identity_proven(storage, folder).unwrap_or(false));
        let Some(parent_id) = folder
            .parent_id
            .as_deref()
            .filter(|_| was_claim_settled || (is_proven_owner && folder.system_slot.is_some()))
        else {
            return false;
        };
        let is_released = reconcile_slot_taken_intents_for_parent(storage, parent_id, now_iso);
        let is_any_document_released = if is_proven_owner {
            folder.system_slot.as_deref().is_some_and(|slot| {
                release_held_for_folder(
                    host,
                    storage,
                    &folder.id,
                    &folder.organization_id,
                    slot,
                    now_iso,
                )
            })
        } else {
            false
        };
        if is_released || is_any_document_released || self.has_runnable_intent(host) {
            self.intent_replay_wait = IntentReplayWaitState::Idle;
            self.engine.request_local_intents_replay();
        }
        is_any_document_released
    }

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

    /// Continues what waited for a verified signed head, whatever that was read for:
    /// verified access changes and woken refused folder moves, a cancelled move whose
    /// way the head has freed, and the work of refuted roles.
    pub(crate) fn settle_refuted_role_followups<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) {
        if let Some(sa) = self
            .executor
            .as_mut()
            .map(DefaultSyncLaneExecutor::take_signed_access_side_effects)
            && !sa.is_empty()
        {
            if sa.woken_folder_moves {
                self.resume_writes_after_moves(host);
                self.intent_replay_wait = IntentReplayWaitState::Idle;
                self.engine.request_local_intents_replay();
            }
            for cid in sa.roster_profile_admin_promoted_ids {
                self.engine.request_document_lane_crawl(cid);
            }
            if sa.access_changed {
                if let Some(exec) = self.executor.as_mut() {
                    exec.clear_prefetched_doc_caches();
                }
                let mut storage = HostStoragePort::new(host);
                let mut rng = HostRng::new(host);
                self.enqueue_durable_outbound_syncs(&mut storage, &mut rng, false);
                let mut slice_keys = vec!["containers".to_owned(), "explorer".to_owned()];
                slice_keys.extend(DOCUMENT_ACCESS_SLICES.map(str::to_owned));
                if sa.woken_folder_moves {
                    slice_keys.push("sync-queues".to_owned());
                }
                effects.push(HostEffect::InvalidateSlices { slice_keys });
            }
        }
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
