//! Credential installation, metadata-sync lane admission, and projection
//! prefetch selection for live step-driven sync lanes on [`WasmSyncRuntime`].

use tearleads_client::execution::HostEffect;
use tearleads_client::repos::checkpoints::get_document_purge_checkpoint;
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::documents::list_document_container_links;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;
use tearleads_engine::sync::coordinator::{AdmittedLane, SyncEngineDeps};
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;

use crate::host_bridge::{
    EngineHostCallbacks, FixedClock, HostBlobStore, HostRng, HostStoragePort,
};
use crate::sync::recovery::sync_false_deletions::DoubtfulAdmission;
use crate::sync::sync_effects::{CancelledLiveSync, EffectWebSocketPort, StepHttpPort};
use crate::sync::sync_lanes::LaneStartOutcome;
use crate::sync::sync_runtime::WasmSyncRuntime;
use crate::sync::sync_state::DriverEvent;

#[derive(Default)]
pub(crate) struct DocSyncPrefetches {
    pub(crate) pull_targets: Vec<(String, String, String)>,
    pub(crate) meta_containers: Vec<(String, String)>,
    pub(crate) doc_ids: Vec<String>,
}

impl WasmSyncRuntime {
    /// Asks again for a pass that the driver gave up.
    pub(crate) fn request_again(&mut self, cancelled: CancelledLiveSync) {
        match cancelled {
            CancelledLiveSync::Attachment {
                local_id,
                document_id,
            } => {
                self.engine.request_attachment_sync(local_id, document_id);
            }
            CancelledLiveSync::MetadataDocument {
                container_id,
                document_id,
            } => {
                self.engine
                    .request_metadata_document_sync(container_id, document_id);
            }
            CancelledLiveSync::Document {
                local_id,
                document_id,
            } => {
                self.engine.request_document_sync(local_id, document_id);
            }
            CancelledLiveSync::SignedRead(lane) => self.request_signed_read(lane),
        }
    }

    pub(crate) fn install_credentials<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        mut executor: DefaultSyncLaneExecutor,
        effects: &mut Vec<HostEffect>,
    ) {
        let cold_start = self.executor.is_none();
        // Cancel any mid-pass live sync op so it restarts cleanly under the new
        // executor instead of mixing cached KEKs/rejected bindings across swaps.
        if let Some(cancelled) = self.driver.cancel_inflight_live_sync() {
            self.request_again(cancelled);
        }
        if let Some(prev) = self.executor.as_ref() {
            executor.carry_over_caches_from(prev);
        }
        executor.merge_transparency_coords(&self.verified_transparency_coords);
        if executor.transparency_manifest().is_none() {
            executor.set_transparency_manifest(self.transparency_manifest().cloned());
        }
        for (uid, &epoch) in &self.hinted_user_key_epochs {
            executor.note_hinted_user_key_epoch(uid, epoch);
        }
        if let Some((uid, primed)) = self.primed_bootstrap.take()
            && uid == executor.author().signer_user_id
        {
            primed.apply_to_executor(&mut executor);
            primed.apply_to_held_citations(self.engine.held_citations_mut());
        }
        let prev_org = self.active_organization_id().map(str::to_owned);
        let org_id = executor.author().organization_id.clone();
        self.forget_refusals_on_switch(&org_id);
        self.executor = Some(executor);
        let mut storage = HostStoragePort::new(host);
        let mut rng = HostRng::new(host);
        if !self.engine.is_tree_ready() {
            let mut ws = EffectWebSocketPort::new(self.driver.ws_state());
            let mut http = StepHttpPort::capture();
            let mut blobs = HostBlobStore::new(host);
            let clock = FixedClock(host.now_ms());
            let mut deps = SyncEngineDeps {
                storage: &mut storage,
                http: &mut http,
                ws: &mut ws,
                blob_store: &mut blobs,
                crypto: &PureRustBulkCrypto,
                clock: &clock,
                rng: &mut rng,
            };
            let _ = self.engine.on_local_tree_hydrated(&mut deps);
            let (ws_state, ws_effects) = ws.into_parts();
            self.driver
                .transition(DriverEvent::WsStateChanged(ws_state), effects);
            effects.extend(ws_effects);
        }
        // Without credentials, the lanes were parked.
        self.engine.request_container_restorations();
        self.engine.request_held_placements(&mut storage);
        self.sync_active_org_interest_on_credentials(
            host,
            &mut storage,
            prev_org.as_deref(),
            &org_id,
            effects,
        );
        // Before any request: a name that waits to be sent is synced before the
        // connection is confirmed, and settles a role as well.
        self.note_claimed_roles(host);
        for (local_id, document_id) in
            std::mem::take(&mut self.pending_document_syncs).into_values_vec()
        {
            self.engine.request_document_sync(local_id, document_id);
        }
        for (container_id, document_id) in
            std::mem::take(&mut self.pending_metadata_syncs).into_values_vec()
        {
            self.engine
                .request_metadata_document_sync(container_id, document_id);
        }
        for (local_id, document_id) in
            std::mem::take(&mut self.pending_attachment_syncs).into_values_vec()
        {
            self.engine.request_attachment_sync(local_id, document_id);
        }
        if cold_start {
            let now_iso = crate::host_bridge::format_epoch_ms_iso(host.now_ms());
            if let Err(err) =
                tearleads_client::repos::intent_ops::wake_hydrated_parked_container_creates_on_startup(
                    &mut storage,
                    &now_iso,
                )
            {
                self.engine.record_lane_failure(
                    "local_intents:startup_wake",
                    &tearleads_engine::sync::SyncError::from(err),
                );
            }
        }
        self.release_held_documents_for_confirmed_folders(host, host.now_ms(), effects);
        self.enqueue_durable_outbound_syncs(&mut storage, &mut rng, cold_start);
        if self.online
            && !self.engine.realtime().is_acknowledged()
            && self.session_renewal.allows_sync()
        {
            self.pending_ack_discovery_recovery = true;
        } else {
            self.pending_ack_discovery_recovery = false;
            self.enqueue_durable_discovery_syncs(&mut storage);
        }
        self.intent_replay_wait = crate::sync::sync_state::IntentReplayWaitState::Idle;
        self.engine.request_local_intents_replay();
    }

    fn sync_active_org_interest_on_credentials<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        storage: &mut HostStoragePort<'_, H>,
        prev_org: Option<&str>,
        org_id: &str,
        effects: &mut Vec<HostEffect>,
    ) {
        if let Some(old_org) = prev_org.filter(|old| *old != org_id) {
            self.org_read_model_syncs.clear_non_revocation_org(old_org);
            self.checks.org_policy_warm.clear_org(old_org);
        }
        // Ensure sync pauses are loaded before declaring organization interest.
        if !matches!(
            self.engine.pause_read_state(),
            tearleads_client::sync::pauses::OrganizationSyncPauseRead::Read
        ) {
            crate::sync::sync_memberships::load_org_pauses_from_storage(storage, &mut self.engine);
        }
        self.reconcile_declared_organization(host, effects);
        if !org_id.is_empty() {
            self.schedule_active_org_policy_warm(org_id);
        }
    }

    fn settle_skipped_name_sync<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        admitted: &AdmittedLane,
        container_id: &str,
        document_id: &str,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) -> LaneStartOutcome {
        self.engine.settle_lane(&admitted.key, admitted.token);
        if self.on_container_name_synced(host, container_id, document_id, false, now_ms) {
            effects.push(crate::sync::sync_step_lanes::live_sync_invalidation_effect());
        }
        LaneStartOutcome::Settled
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn admit_metadata_document_sync<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        sync_deps: &mut crate::session_state::SyncHostDeps<'_>,
        now_ms: u64,
        admitted: &AdmittedLane,
        container_id: &str,
        document_id: &str,
        effects: &mut Vec<HostEffect>,
    ) -> Result<LaneStartOutcome, (&'static str, String)> {
        let mut storage = HostStoragePort::new(host);
        if self
            .engine
            .is_container_org_blocked(&mut storage, container_id)
            .map_err(crate::cmd_errors::sync_err)?
        {
            self.engine
                .park_lane(admitted.key.clone(), admitted.kind.clone());
            return Ok(self.settle_skipped_name_sync(
                host,
                admitted,
                container_id,
                document_id,
                now_ms,
                effects,
            ));
        }
        if crate::sync::intents::sync_intent_eligible::has_unsynced_container_create_intent(
            &mut storage,
            container_id,
        )
        .map_err(crate::cmd_errors::sync_err)?
        {
            return Ok(self.settle_skipped_name_sync(
                host,
                admitted,
                container_id,
                document_id,
                now_ms,
                effects,
            ));
        }
        // A listing may have named a document that the signed head then refuted.
        let held = get_container(&mut storage, container_id)
            .ok()
            .flatten()
            .and_then(|folder| folder.metadata_document_id);
        if held.is_some_and(|held| held != document_id) {
            return Ok(self.settle_skipped_name_sync(
                host,
                admitted,
                container_id,
                document_id,
                now_ms,
                effects,
            ));
        }
        let doubtful_orgs = if get_document_purge_checkpoint(&mut storage, document_id)
            .map_err(crate::cmd_errors::repo_err)?
            .is_some()
        {
            match self.resolve_doubtful_deletion_orgs(&mut storage, document_id, false)? {
                DoubtfulAdmission::NotDoubtful => {
                    return Ok(self.settle_skipped_name_sync(
                        host,
                        admitted,
                        container_id,
                        document_id,
                        now_ms,
                        effects,
                    ));
                }
                DoubtfulAdmission::AllPaused => {
                    self.engine
                        .park_lane(admitted.key.clone(), admitted.kind.clone());
                    return Ok(self.settle_skipped_name_sync(
                        host,
                        admitted,
                        container_id,
                        document_id,
                        now_ms,
                        effects,
                    ));
                }
                DoubtfulAdmission::Check(orgs) => Some(orgs),
            }
        } else {
            None
        };
        if self.executor.is_some() {
            return Ok(self.start_live_document_sync(
                host,
                sync_deps,
                now_ms,
                admitted,
                tearleads_engine::editing::CONTAINER_METADATA_APP_KIND.to_owned(),
                container_id,
                document_id,
                doubtful_orgs,
                effects,
            ));
        }
        self.pending_metadata_syncs.insert(
            format!("{container_id}\0{document_id}"),
            (container_id.to_owned(), document_id.to_owned()),
        );
        effects.push(HostEffect::InvalidateSlices {
            slice_keys: vec!["sync-queues".to_owned()],
        });
        self.engine.settle_lane(&admitted.key, admitted.token);
        Ok(LaneStartOutcome::Settled)
    }

    fn warm_container_ids(&mut self) -> tearleads_core::canonical::StringSet {
        tearleads_core::canonical::StringSet::from_iter(
            self.engine
                .held_citations_mut()
                .kek_levels
                .values()
                .filter_map(|lvl| lvl.get("containerId").and_then(serde_json::Value::as_str))
                .map(str::to_owned),
        )
    }

    fn has_warm_ancestor<H: EngineHostCallbacks>(
        storage: &mut HostStoragePort<'_, H>,
        warm_cids: &tearleads_core::canonical::StringSet,
        start: Option<&str>,
    ) -> bool {
        let mut cur = start.map(str::to_owned);
        for _ in 0..16 {
            let Some(cid) = cur else {
                break;
            };
            if warm_cids.contains(&cid) {
                return true;
            }
            cur = get_container(storage, &cid)
                .ok()
                .flatten()
                .and_then(|c| c.parent_id);
        }
        false
    }

    pub(crate) fn select_doc_prefetch_ids<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        app_kind: &str,
        local_id: &str,
        document_id: &str,
        ready_lanes: &[(bool, String, String)],
    ) -> Vec<String> {
        if app_kind == CONTAINER_METADATA_APP_KIND
            || self
                .executor
                .as_ref()
                .is_some_and(|exec| exec.has_prefetched_doc_projection(document_id))
        {
            return Vec::new();
        }
        let warm_cids = self.warm_container_ids();
        if warm_cids.is_empty() {
            return Vec::new();
        }
        let mut storage = HostStoragePort::new(host);
        let resolve_cid = |st: &mut HostStoragePort<'_, H>, is_meta: bool, lid: &str, did: &str| {
            if is_meta {
                Some(lid.to_owned())
            } else {
                list_document_container_links(st, did)
                    .ok()
                    .and_then(|links| links.into_iter().next())
            }
        };
        let primary_cid = resolve_cid(&mut storage, false, local_id, document_id);
        if !Self::has_warm_ancestor(&mut storage, &warm_cids, primary_cid.as_deref()) {
            return Vec::new();
        }
        let mut out = Vec::new();
        for (is_meta, lid, did) in ready_lanes {
            if self
                .executor
                .as_ref()
                .is_some_and(|exec| exec.has_prefetched_doc_projection(did))
            {
                continue;
            }
            let cand_cid = resolve_cid(&mut storage, *is_meta, lid, did);
            if !Self::has_warm_ancestor(&mut storage, &warm_cids, cand_cid.as_deref()) {
                continue;
            }
            out.push(did.clone());
        }
        out
    }

    /// Whether the folder's record names `document_id`. A folder whose name document
    /// changed can wait for two of them, and one request may name it only once.
    fn is_name_held<H: EngineHostCallbacks>(
        storage: &mut HostStoragePort<'_, H>,
        container_id: &str,
        document_id: &str,
    ) -> bool {
        get_container(storage, container_id)
            .ok()
            .flatten()
            .and_then(|folder| folder.metadata_document_id)
            .is_some_and(|held| held == document_id)
    }

    pub(crate) fn select_meta_prefetch_targets<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        app_kind: &str,
        local_id: &str,
        document_id: &str,
        ready_lanes: &[(bool, String, String)],
    ) -> Vec<(String, String)> {
        if app_kind != CONTAINER_METADATA_APP_KIND
            || self
                .executor
                .as_ref()
                .is_some_and(|exec| exec.has_prefetched_doc_projection(document_id))
        {
            return Vec::new();
        }
        let warm_cids = self.warm_container_ids();
        if warm_cids.is_empty() {
            return Vec::new();
        }
        let mut storage = HostStoragePort::new(host);
        if !Self::has_warm_ancestor(&mut storage, &warm_cids, Some(local_id)) {
            return Vec::new();
        }
        ready_lanes
            .iter()
            .filter(|(is_meta, lid, did)| {
                *is_meta
                    && lid != local_id
                    && !self
                        .executor
                        .as_ref()
                        .is_some_and(|exec| exec.has_prefetched_doc_projection(did))
                    && Self::has_warm_ancestor(&mut storage, &warm_cids, Some(lid.as_str()))
                    && Self::is_name_held(&mut storage, lid, did)
            })
            .map(|(_, lid, did)| (lid.clone(), did.clone()))
            .collect()
    }

    pub(crate) fn select_doc_sync_prefetches<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        app_kind: &str,
        local_id: &str,
        document_id: &str,
    ) -> DocSyncPrefetches {
        let ready_lanes = self
            .engine
            .scheduler()
            .peek_ready_doc_lanes(now_ms, document_id, 31);
        let default_app_kind = self.engine.config().app_kind.clone();
        let pull_targets: Vec<(String, String, String)> = ready_lanes
            .iter()
            .map(|(is_meta, lid, did)| {
                let ak = if *is_meta {
                    CONTAINER_METADATA_APP_KIND.to_owned()
                } else {
                    default_app_kind.clone()
                };
                (ak, lid.clone(), did.clone())
            })
            .collect();
        let meta_containers =
            self.select_meta_prefetch_targets(host, app_kind, local_id, document_id, &ready_lanes);
        let doc_ids =
            self.select_doc_prefetch_ids(host, app_kind, local_id, document_id, &ready_lanes);
        DocSyncPrefetches {
            pull_targets,
            meta_containers,
            doc_ids,
        }
    }
}
