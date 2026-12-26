//! Runtime driver integration for `RootListingRefreshState` and parent-lane
//! completion/failure followups on [`WasmSyncRuntime`].

use tearleads_client::execution::HostEffect;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::container_roles::{
    ClaimedContainerRole, find_container_role_claim, is_container_identity_proven,
    list_claimed_child_roles, list_container_role_claims,
};
use tearleads_client::repos::containers::{get_container, list_all_containers};
use tearleads_client::repos::principal_history::clear_principal_policy_caches;
use tearleads_core::canonical::StringSet;
use tearleads_core::keying::container::derive_organization_metadata_container_system_slot;
use tearleads_engine::sync::coordinator::claimed_roles_failure_key;

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort, format_epoch_ms_iso};
use crate::sync_intent_reconcile::reconcile_slot_taken_intents_for_parent;
use crate::sync_intent_select::{SelectedIntent, select_next_eligible_intent};
use crate::sync_refuted_roles::release_held_for_folder;
use crate::sync_root_membership::{ParentLaneAdmittedEntry, ParentLaneSlotKind};
use crate::sync_root_refresh::{RootListingRefreshEvent, RootListingRefreshState};
use crate::sync_runtime::WasmSyncRuntime;
use crate::sync_state::IntentReplayWaitState;

/// Whether `claim` gives a root the role that it has by design: an organization
/// keeps its group names in a root. Nothing is created in place of that folder,
/// and a device that cannot read it must still get its own system folders.
pub(crate) fn is_group_names_folder(claim: &ClaimedContainerRole) -> bool {
    is_group_names_slot(&claim.organization_id, &claim.system_slot)
}

pub(crate) fn is_group_names_slot(organization_id: &str, system_slot: &str) -> bool {
    derive_organization_metadata_container_system_slot(organization_id)
        .is_ok_and(|slot| slot == system_slot)
}

impl WasmSyncRuntime {
    pub(crate) fn enqueue_hydrated_container_followups<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        hydrated_container_ids: &[String],
        child_crawl_container_ids: &[String],
        metadata_sync_container_ids: &[(String, String)],
    ) {
        let mut storage = HostStoragePort::new(host);
        for cid in child_crawl_container_ids {
            self.engine.request_container_crawl(Some(cid.clone()));
        }
        for (cid, meta_id) in metadata_sync_container_ids {
            self.engine
                .request_metadata_document_sync(cid.clone(), meta_id.clone());
        }
        for cid in hydrated_container_ids {
            self.engine.request_document_lane_crawl(cid.clone());
            if let Ok(Some(ctr)) = get_container(&mut storage, cid)
                && let Some(meta_id) = ctr.metadata_document_id
                && tearleads_client::repos::documents::get_document(
                    &mut storage,
                    tearleads_engine::editing::CONTAINER_METADATA_APP_KIND,
                    cid,
                )
                .ok()
                .flatten()
                .is_none_or(|d| d.snapshot_end_version.is_empty())
            {
                self.engine
                    .request_metadata_document_sync(cid.clone(), meta_id);
            }
        }
    }

    /// Remembers the folders with an unproven role, so that settling one of them
    /// later continues what waited for it. Called after each stored page, and at
    /// the start for what the last session left open.
    pub(crate) fn note_claimed_roles<H: EngineHostCallbacks>(&mut self, host: &H) {
        let mut storage = HostStoragePort::new(host);
        let claims = list_container_role_claims(&mut storage).unwrap_or_default();
        self.claimed_role_ids
            .extend(claims.into_iter().map(|(container_id, _)| container_id));
    }

    pub(crate) fn on_parent_lane_completed<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        lane: &ParentLaneAdmittedEntry,
        now_ms: u64,
    ) {
        if lane.entry.outcome.lane_failure.is_some() {
            self.on_parent_lane_failed(lane.entry.parent_id.as_deref(), lane.started_refresh_epoch);
            return;
        }
        let now_iso = format_epoch_ms_iso(now_ms);
        let crawl_discovered = lane.entry.parent_id.is_none()
            && self
                .root_listing_refresh
                .should_crawl_discovered_roots_for(lane.started_refresh_epoch);
        let root_ids = if crawl_discovered {
            self.list_refreshed_roots(host)
        } else {
            StringSet::new()
        };
        let uncrawled_root_ids: Vec<String> = root_ids
            .iter()
            .filter(|id| !self.root_listing_refresh.has_listed_root(id))
            .cloned()
            .collect();
        let parent_id = lane.entry.parent_id.as_deref();
        match self.request_unproven_roles(host, parent_id, &root_ids) {
            Ok(unproven_role_ids) => {
                self.engine
                    .clear_lane_failure(&claimed_roles_failure_key(parent_id));
                self.transition_root_refresh(RootListingRefreshEvent::ParentLaneSucceeded {
                    parent_id: lane.entry.parent_id.clone(),
                    lane_refresh_epoch: lane.started_refresh_epoch,
                    root_ids,
                    unproven_role_ids,
                    confirmed_at: now_iso.clone(),
                });
            }
            Err(err) => {
                self.engine
                    .record_lane_failure(&claimed_roles_failure_key(parent_id), &err.into());
                self.on_parent_lane_failed(parent_id, lane.started_refresh_epoch);
            }
        }
        for root_id in uncrawled_root_ids {
            self.engine.request_container_crawl(Some(root_id));
        }
        if lane.entry.outcome.woken_create_intents {
            for cid in &lane.entry.outcome.hydrated_container_ids {
                self.clear_adoption_retry_for(cid);
            }
        }
        let mut wake_intents = self.intent_replay_wait
            == IntentReplayWaitState::WaitingParentListing
            || lane.entry.outcome.woken_create_intents;
        let mut widened_parents = StringSet::new();
        {
            let mut storage = HostStoragePort::new(host);
            if let Some(ref pid) = lane.entry.parent_id {
                if reconcile_slot_taken_intents_for_parent(&mut storage, pid, &now_iso) {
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
            && self.has_runnable_intent(host)
        {
            wake_intents = true;
        }
        if wake_intents {
            self.intent_replay_wait = IntentReplayWaitState::Idle;
            self.engine.request_local_intents_replay();
        }
    }

    /// Lists the roots of the organization that the running refresh is about.
    fn list_refreshed_roots<H: EngineHostCallbacks>(&self, host: &H) -> StringSet {
        let org_filter = self.root_listing_refresh.organization_filter();
        let mut storage = HostStoragePort::new(host);
        let containers = list_all_containers(&mut storage).unwrap_or_default();
        let roots = containers.into_iter().filter(|ctr| {
            ctr.parent_id.is_none()
                && ctr.server_created_at.is_some()
                && !self
                    .engine
                    .is_organization_sync_blocked(&ctr.organization_id)
                && org_filter.is_none_or(|org| ctr.organization_id == org)
        });
        tearleads_core::canonical::StringSet::from_iter(roots.map(|ctr| ctr.id))
    }

    /// Asks for the name of each folder under `parent_id`, or among `root_ids`,
    /// whose listed role is still unproven: the answer carries the signed head
    /// that settles it.
    ///
    /// The roots' listing also holds folders that were shared by themselves. One of
    /// them can arrive there after the listing of the root that it is in.
    ///
    /// Roles that cannot be read are an error, since the listing must not count
    /// as confirmed while one of them may be open.
    fn request_unproven_roles<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        parent_id: Option<&str>,
        root_ids: &StringSet,
    ) -> Result<StringSet, RepoError> {
        let mut storage = HostStoragePort::new(host);
        let mut claims = list_claimed_child_roles(&mut storage, parent_id)?;
        if parent_id.is_none() {
            claims.retain(|c| root_ids.contains(&c.container_id) && !is_group_names_folder(c));
            let refresh = &self.root_listing_refresh;
            for root_id in root_ids.iter().filter(|id| refresh.has_listed_root(id)) {
                let held = list_claimed_child_roles(&mut storage, Some(root_id))?;
                claims.extend(held.into_iter().filter(|claim| {
                    let mut awaited = refresh.unproven_role_ids();
                    awaited.all(|id| *id != claim.container_id)
                }));
            }
        }
        let mut ids = StringSet::new();
        for claim in claims {
            self.engine.request_metadata_document_sync(
                claim.container_id.clone(),
                claim.metadata_document_id,
            );
            ids.insert(claim.container_id);
        }
        Ok(ids)
    }

    /// Stops waiting for roles that nothing will look into any more, such as the
    /// role of a folder that was deleted here before its name was read.
    pub(crate) fn settle_abandoned_roles<H: EngineHostCallbacks>(&mut self, host: &H, now_ms: u64) {
        let scheduler = self.engine.scheduler();
        let abandoned: Vec<String> = self
            .root_listing_refresh
            .unproven_role_ids()
            .filter(|id| !scheduler.will_read_container_name(id))
            .cloned()
            .collect();
        for container_id in abandoned {
            let mut storage = HostStoragePort::new(host);
            let claim = find_container_role_claim(&mut storage, &container_id);
            self.transition_root_refresh(RootListingRefreshEvent::RoleChecked {
                container_id,
                is_settled: matches!(claim, Ok(None)),
                confirmed_at: format_epoch_ms_iso(now_ms),
            });
        }
    }

    /// Continues what waited for a folder's role once a sync of its name ended
    /// or cannot run: a root listing, and a local copy of the same system folder.
    pub(crate) fn on_container_name_synced<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        container_id: &str,
        document_id: &str,
        now_ms: u64,
    ) -> bool {
        let now_iso = format_epoch_ms_iso(now_ms);
        let mut storage = HostStoragePort::new(host);
        let is_settled = matches!(
            find_container_role_claim(&mut storage, container_id),
            Ok(None)
        );
        let was_claim_settled = is_settled && self.claimed_role_ids.remove(container_id);
        let folder = get_container(&mut storage, container_id).ok().flatten();
        let next_name = folder
            .as_ref()
            .and_then(|folder| folder.metadata_document_id.clone())
            .filter(|id| id != document_id);
        // The folder has another name document by now, and reading that one is
        // what tells whether the role can be proven.
        if is_settled || next_name.is_none() {
            self.transition_root_refresh(RootListingRefreshEvent::RoleChecked {
                container_id: container_id.to_owned(),
                is_settled,
                confirmed_at: now_iso.clone(),
            });
        }
        if let Some(next_name) = next_name {
            self.engine
                .request_metadata_document_sync(container_id.to_owned(), next_name);
        }
        let Some(folder) = folder else {
            return false;
        };
        let is_proven_owner = is_settled
            && (folder.server_created_at.is_none()
                || is_container_identity_proven(&mut storage, &folder).unwrap_or(false));
        let Some(parent_id) = folder
            .parent_id
            .filter(|_| was_claim_settled || (is_proven_owner && folder.system_slot.is_some()))
        else {
            return false;
        };
        let is_released =
            reconcile_slot_taken_intents_for_parent(&mut storage, &parent_id, &now_iso);
        let is_any_document_released = if is_proven_owner {
            folder.system_slot.as_deref().is_some_and(|slot| {
                release_held_for_folder(
                    host,
                    &mut storage,
                    container_id,
                    &folder.organization_id,
                    slot,
                    &now_iso,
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

    fn has_runnable_intent<H: EngineHostCallbacks>(&self, host: &H) -> bool {
        matches!(
            select_next_eligible_intent(self, host),
            Ok(SelectedIntent::Run(_) | SelectedIntent::RunAgain { .. })
        )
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
        lane: &ParentLaneAdmittedEntry,
        now_ms: u64,
        err: &tearleads_engine::sync::SyncError,
    ) {
        let ParentLaneSlotKind::Admitted {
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
        lanes: &[ParentLaneAdmittedEntry],
        now_ms: u64,
        err: &tearleads_engine::sync::SyncError,
    ) {
        for lane in lanes {
            self.fail_single_parent_lane(lane, now_ms, err);
        }
    }

    pub(crate) fn refresh_root_lane<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        sync_deps: &mut crate::session_state::SyncHostDeps<'_>,
        confirm_root_child_listing: bool,
        include_active_root_child_lane: bool,
        organization_id: Option<&str>,
        clear_policy_caches: bool,
    ) -> Result<Vec<HostEffect>, (&'static str, String)> {
        self.engine
            .ensure_active()
            .map_err(crate::cmd_errors::sync_err)?;
        if self.engine.session().is_none() {
            return Err((
                "sync_not_authenticated",
                "syncRefreshRootLane requires an authenticated sync session".to_owned(),
            ));
        }
        if clear_policy_caches {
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
        let mut known_root_ids = StringSet::new();
        if effective_confirm || effective_include {
            let mut storage = HostStoragePort::new(host);
            let containers =
                list_all_containers(&mut storage).map_err(crate::cmd_errors::repo_err)?;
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
        Ok(self.step(host, sync_deps))
    }
}
