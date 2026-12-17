//! Runtime driver integration for `RootListingRefreshState` and parent-lane
//! completion/failure followups on [`WasmSyncRuntime`].

use std::collections::BTreeSet;

use crate::sync_root_refresh::{RootListingRefreshEvent, RootListingRefreshState};
use crate::sync_runtime::WasmSyncRuntime;

impl WasmSyncRuntime {
    pub(crate) fn enqueue_hydrated_container_followups<
        H: crate::host_bridge::EngineHostCallbacks,
    >(
        &mut self,
        host: &H,
        hydrated_container_ids: &[String],
        child_crawl_container_ids: &[String],
        metadata_sync_container_ids: &[(String, String)],
    ) {
        let mut storage = crate::host_bridge::HostStoragePort::new(host);
        for cid in child_crawl_container_ids {
            self.engine.request_container_crawl(Some(cid.clone()));
        }
        for (cid, meta_id) in metadata_sync_container_ids {
            self.engine
                .request_metadata_document_sync(cid.clone(), meta_id.clone());
        }
        for cid in hydrated_container_ids {
            self.engine.request_document_lane_crawl(cid.clone());
            if let Ok(Some(ctr)) =
                tearleads_client::repos::containers::get_container(&mut storage, cid)
                && let Some(meta_id) = ctr.metadata_document_id
                && (ctr.display_name.is_none()
                    || tearleads_client::repos::documents::get_document(
                        &mut storage,
                        tearleads_engine::editing::CONTAINER_METADATA_APP_KIND,
                        cid,
                    )
                    .ok()
                    .flatten()
                    .is_none_or(|d| d.committed_version.is_none()))
            {
                self.engine
                    .request_metadata_document_sync(cid.clone(), meta_id);
            }
        }
    }

    pub(crate) fn on_parent_lane_completed<H: crate::host_bridge::EngineHostCallbacks>(
        &mut self,
        host: &H,
        lane: &crate::sync_root_membership::ParentLaneAdmittedEntry,
        now_ms: u64,
    ) {
        if lane.entry.outcome.lane_failure.is_some() {
            self.on_parent_lane_failed(lane.entry.parent_id.as_deref(), lane.started_refresh_epoch);
            return;
        }
        let now_iso = crate::host_bridge::format_epoch_ms_iso(now_ms);
        let crawl_discovered = lane.entry.parent_id.is_none()
            && self
                .root_listing_refresh
                .should_crawl_discovered_roots_for(lane.started_refresh_epoch);
        let already_completed_roots: BTreeSet<String> = match &self.root_listing_refresh {
            RootListingRefreshState::Refreshing {
                completed_child_root_ids,
                ..
            } => completed_child_root_ids.clone(),
            _ => BTreeSet::new(),
        };
        let discovered_root_ids = if crawl_discovered {
            let org_filter = self
                .root_listing_refresh
                .organization_filter()
                .map(str::to_owned);
            let mut storage = crate::host_bridge::HostStoragePort::new(host);
            let mut roots = BTreeSet::new();
            if let Ok(all) = tearleads_client::repos::containers::list_all_containers(&mut storage)
            {
                for ctr in all {
                    if ctr.parent_id.is_none()
                        && ctr.server_created_at.is_some()
                        && !already_completed_roots.contains(&ctr.id)
                        && !self
                            .engine
                            .is_organization_sync_blocked(&ctr.organization_id)
                        && org_filter
                            .as_deref()
                            .is_none_or(|o| ctr.organization_id == o)
                    {
                        roots.insert(ctr.id);
                    }
                }
            }
            roots
        } else {
            BTreeSet::new()
        };
        self.transition_root_refresh(RootListingRefreshEvent::ParentLaneSucceeded {
            parent_id: lane.entry.parent_id.clone(),
            lane_refresh_epoch: lane.started_refresh_epoch,
            discovered_root_ids: discovered_root_ids.clone(),
            confirmed_at: now_iso.clone(),
        });
        if crawl_discovered {
            for root_id in discovered_root_ids {
                self.engine.request_container_crawl(Some(root_id));
            }
        }
        if lane.entry.outcome.woken_create_intents {
            for cid in &lane.entry.outcome.hydrated_container_ids {
                self.clear_adoption_retry_for(cid);
            }
        }
        let mut wake_intents = self.intent_replay_wait
            == crate::sync_state::IntentReplayWaitState::WaitingParentListing
            || lane.entry.outcome.woken_create_intents;
        let mut widened_parents = BTreeSet::new();
        {
            let mut storage = crate::host_bridge::HostStoragePort::new(host);
            if let Some(ref pid) = lane.entry.parent_id {
                if crate::sync_intent_reconcile::reconcile_slot_taken_intents_for_parent(
                    &mut storage,
                    pid,
                    &now_iso,
                ) {
                    wake_intents = true;
                }
                widened_parents =
                    crate::sync_intent_reconcile::collect_widened_org_parents_for_deleted_creates(
                        &mut storage,
                        pid,
                        &mut self.pending_deleted_create_widening,
                    );
            }
        }
        for cid in widened_parents {
            self.engine.request_container_crawl(Some(cid));
        }
        if !wake_intents
            && (lane.entry.parent_id.is_none()
                || !lane.entry.outcome.hydrated_container_ids.is_empty())
            && matches!(
                crate::sync_intent_select::select_next_eligible_intent(self, host),
                Ok(crate::sync_intent_select::SelectedIntent::Run(_))
            )
        {
            wake_intents = true;
        }
        if wake_intents {
            self.intent_replay_wait = crate::sync_state::IntentReplayWaitState::Idle;
            self.engine.request_local_intents_replay();
        }
    }

    pub(crate) fn on_parent_lane_failed(
        &mut self,
        parent_id: Option<&str>,
        lane_refresh_epoch: u64,
    ) {
        self.transition_root_refresh(RootListingRefreshEvent::ParentLaneFailed {
            parent_id: parent_id.map(str::to_owned),
            lane_refresh_epoch,
        });
    }

    pub(crate) fn fail_single_parent_lane(
        &mut self,
        lane: &crate::sync_root_membership::ParentLaneAdmittedEntry,
        now_ms: u64,
        err: &tearleads_engine::sync::SyncError,
    ) {
        let crate::sync_root_membership::ParentLaneSlotKind::Admitted {
            admitted_key,
            admitted_token,
            root_crawl_id,
        } = &lane.kind
        else {
            return;
        };
        let citations = self.engine.held_citations_mut();
        citations.bundles.clear();
        citations.kek_levels.clear();
        if let Some(crawl_id) = *root_crawl_id {
            self.engine.realtime_mut().record_reconnect_crawl_finished(
                crawl_id,
                tearleads_client::subsystems::containers::ReconnectRefreshOutcome::Retry,
                false,
                now_ms,
            );
        }
        self.on_parent_lane_failed(lane.entry.parent_id.as_deref(), lane.started_refresh_epoch);
        if lane.started_refresh_epoch < self.root_refresh_epoch
            && self.root_listing_refresh.is_refresh_in_progress()
        {
            // Superseded pre-refresh crawl failed: release the token without
            // imposing failure backoff on the fresh refresh epoch's crawl.
            self.engine
                .scheduler_mut()
                .settle_success(admitted_key, *admitted_token);
            self.engine
                .request_container_crawl(lane.entry.parent_id.clone());
            return;
        }
        self.fail_live_lane(admitted_key, *admitted_token, now_ms, err);
    }

    pub(crate) fn fail_parent_lanes(
        &mut self,
        lanes: &[crate::sync_root_membership::ParentLaneAdmittedEntry],
        now_ms: u64,
        err: &tearleads_engine::sync::SyncError,
    ) {
        for lane in lanes {
            self.fail_single_parent_lane(lane, now_ms, err);
        }
    }

    pub(crate) fn refresh_root_lane<H: crate::host_bridge::EngineHostCallbacks>(
        &mut self,
        host: &H,
        blob_encryption: Option<&crate::session_state::InstalledBlobEncryption>,
        confirm_root_child_listing: bool,
        include_active_root_child_lane: bool,
        organization_id: Option<&str>,
    ) -> Result<Vec<tearleads_client::execution::HostEffect>, (&'static str, String)> {
        self.engine
            .ensure_active()
            .map_err(crate::cmd_errors::sync_err)?;
        if self.engine.session().is_none() {
            return Err((
                "sync_not_authenticated",
                "syncRefreshRootLane requires an authenticated sync session".to_owned(),
            ));
        }
        self.engine.request_container_crawl(None);
        let (effective_confirm, effective_include, effective_org) = match &self.root_listing_refresh
        {
            RootListingRefreshState::Refreshing {
                confirm_child_listing: prev_confirm,
                include_child_listing: prev_include,
                organization_id: prev_org,
                ..
            } => (
                *prev_confirm || confirm_root_child_listing,
                *prev_include || confirm_root_child_listing || include_active_root_child_lane,
                if prev_org.as_deref() == organization_id {
                    organization_id.map(str::to_owned)
                } else {
                    None
                },
            ),
            RootListingRefreshState::Idle | RootListingRefreshState::Confirmed(_) => (
                confirm_root_child_listing,
                confirm_root_child_listing || include_active_root_child_lane,
                organization_id.map(str::to_owned),
            ),
        };
        let mut known_root_ids = BTreeSet::new();
        if effective_confirm || effective_include {
            let mut storage = crate::host_bridge::HostStoragePort::new(host);
            let containers = tearleads_client::repos::containers::list_all_containers(&mut storage)
                .map_err(crate::cmd_errors::repo_err)?;
            for ctr in containers {
                if ctr.parent_id.is_none()
                    && ctr.server_created_at.is_some()
                    && !self
                        .engine
                        .is_organization_sync_blocked(&ctr.organization_id)
                    && effective_org
                        .as_deref()
                        .is_none_or(|org| ctr.organization_id == org)
                {
                    known_root_ids.insert(ctr.id.clone());
                    self.engine.request_container_crawl(Some(ctr.id));
                }
            }
        }
        self.root_refresh_epoch = self.root_refresh_epoch.saturating_add(1);
        self.transition_root_refresh(RootListingRefreshEvent::BeginRefresh {
            refresh_epoch: self.root_refresh_epoch,
            confirm_child_listing: effective_confirm,
            include_child_listing: effective_include,
            organization_id: effective_org,
            known_root_ids,
        });
        Ok(self.step(host, blob_encryption))
    }
}
