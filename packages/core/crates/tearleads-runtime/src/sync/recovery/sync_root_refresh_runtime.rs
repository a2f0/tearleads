//! Runtime driver integration for `RootListingRefreshState` and parent-lane
//! completion/failure followups on [`WasmSyncRuntime`].

use tearleads_client::execution::HostEffect;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::container_roles::{
    ClaimedContainerRole, find_container_role_claim, list_claimed_child_roles,
};
use tearleads_client::repos::containers::{get_container, list_all_containers};
use tearleads_client::repos::documents::get_document;
use tearleads_client::repos::listed_places::{
    find_listed_access, list_containers_with_listed_access,
};
use tearleads_client::subsystems::containers::ReconnectRefreshOutcome;
use tearleads_core::canonical::StringSet;
use tearleads_core::keying::container::{
    derive_organization_metadata_container_system_slot,
    derive_organization_roster_profile_container_system_slot,
};
use tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::coordinator::{
    SyncEngineLifecycle, SyncLaneKind, claimed_roles_failure_key,
};
use tearleads_engine::sync::coordinator_lanes::metadata_sync_priority;

use crate::cmd_errors::{repo_err, sync_err};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort, format_epoch_ms_iso};
use crate::session_state::SyncHostDeps;
use crate::sync::intents::sync_intent_reconcile::{
    collect_widened_org_parents_for_deleted_creates, reconcile_slot_taken_intents_for_parent,
};
use crate::sync::intents::sync_intent_select::{SelectedIntent, select_next_eligible_intent};
use crate::sync::recovery::sync_root_membership::{ParentLaneAdmittedEntry, ParentLaneSlotKind};
use crate::sync::recovery::sync_root_refresh::{RootListingRefreshEvent, RootListingRefreshState};
use crate::sync::sync_runtime::WasmSyncRuntime;
use crate::sync::sync_state::IntentReplayWaitState;

#[path = "sync_policy_cache_clear.rs"]
pub(crate) mod policy_cache_clear;

/// Whether `claim` names a reserved organization independent root
/// (`Organization Metadata` or `Roster Profiles`). Nothing is created in place
/// of these roots, neither is the organization's data root, and a device that
/// has not proved them yet must still get its own system folders.
pub(crate) fn is_reserved_org_root_folder(claim: &ClaimedContainerRole) -> bool {
    is_reserved_org_root_slot(&claim.organization_id, &claim.system_slot)
}

pub(crate) fn is_reserved_org_root_slot(organization_id: &str, system_slot: &str) -> bool {
    is_group_names_slot(organization_id, system_slot)
        || derive_organization_roster_profile_container_system_slot(organization_id)
            .is_ok_and(|slot| slot == system_slot)
}

pub(crate) fn is_group_names_slot(organization_id: &str, system_slot: &str) -> bool {
    derive_organization_metadata_container_system_slot(organization_id)
        .is_ok_and(|slot| slot == system_slot)
}

impl WasmSyncRuntime {
    pub(crate) fn request_prioritized_metadata_sync<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        container_id: String,
        document_id: String,
    ) {
        let priority = metadata_sync_priority(storage, &container_id);
        self.engine.scheduler_mut().request_immediate(
            SyncLaneKind::MetadataDocumentSync {
                container_id,
                document_id,
            },
            Some(priority),
        );
    }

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
            self.request_prioritized_metadata_sync(&mut storage, cid.clone(), meta_id.clone());
        }
        for cid in hydrated_container_ids {
            self.engine.request_document_lane_crawl(cid.clone());
            if let Ok(Some(ctr)) = get_container(&mut storage, cid)
                && let Some(meta_id) = ctr.metadata_document_id
                && get_document(&mut storage, CONTAINER_METADATA_APP_KIND, cid)
                    .ok()
                    .flatten()
                    .is_none_or(|d| d.snapshot_end_version.is_empty())
            {
                self.request_prioritized_metadata_sync(&mut storage, cid.clone(), meta_id);
            }
        }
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
                widened_parents = collect_widened_org_parents_for_deleted_creates(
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

    /// Lists the roots of `org_filter` (or all unblocked orgs when `None`).
    fn list_org_roots<H: EngineHostCallbacks>(
        &self,
        host: &H,
        org_filter: Option<&str>,
    ) -> Result<StringSet, RepoError> {
        let mut storage = HostStoragePort::new(host);
        let containers = list_all_containers(&mut storage)?;
        Ok(StringSet::from_iter(
            containers
                .into_iter()
                .filter(|ctr| {
                    ctr.parent_id.is_none()
                        && ctr.server_created_at.is_some()
                        && !self
                            .engine
                            .is_organization_sync_blocked(&ctr.organization_id)
                        && org_filter.is_none_or(|org| ctr.organization_id == org)
                })
                .map(|ctr| ctr.id),
        ))
    }

    fn list_refreshed_roots<H: EngineHostCallbacks>(&self, host: &H) -> StringSet {
        self.list_org_roots(host, self.root_listing_refresh.organization_filter())
            .unwrap_or_default()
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
            claims
                .retain(|c| root_ids.contains(&c.container_id) && !is_reserved_org_root_folder(c));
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
            self.request_prioritized_metadata_sync(
                &mut storage,
                claim.container_id.clone(),
                claim.metadata_document_id,
            );
            ids.insert(claim.container_id);
        }
        let org_filter = self.root_listing_refresh.organization_filter();
        for (cid, meta_id, org_id) in
            list_containers_with_listed_access(&mut storage, parent_id, org_filter)?
        {
            if !self.engine.is_organization_sync_blocked(&org_id) {
                self.request_prioritized_metadata_sync(&mut storage, cid.clone(), meta_id);
                ids.insert(cid);
            }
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
            let access = find_listed_access(&mut storage, &container_id);
            self.transition_root_refresh(RootListingRefreshEvent::RoleChecked {
                container_id,
                is_settled: matches!(claim, Ok(None)) && matches!(access, Ok(None)),
                confirmed_at: format_epoch_ms_iso(now_ms),
            });
        }
    }

    /// Continues what waited for a folder's role or listed access once a sync of
    /// its name ended or cannot run.
    pub(crate) fn on_container_name_synced<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        container_id: &str,
        document_id: &str,
        sync_succeeded: bool,
        now_ms: u64,
    ) -> bool {
        let now_iso = format_epoch_ms_iso(now_ms);
        let mut storage = HostStoragePort::new(host);
        let role_settled = matches!(
            find_container_role_claim(&mut storage, container_id),
            Ok(None)
        );
        let has_listed_access = !matches!(find_listed_access(&mut storage, container_id), Ok(None));
        let access_requeued = sync_succeeded
            && has_listed_access
            && self
                .engine
                .scheduler()
                .will_read_container_name(container_id);
        let is_settled =
            role_settled && (!has_listed_access || (sync_succeeded && !access_requeued));
        let was_claim_settled = role_settled && self.claimed_role_ids.remove(container_id);
        let folder = get_container(&mut storage, container_id).ok().flatten();
        let next_name = folder
            .as_ref()
            .and_then(|folder| folder.metadata_document_id.clone())
            .filter(|id| id != document_id);
        // The folder has another name document or a queued re-read by now, and
        // reading that one is what settles its role or listed access.
        if is_settled || (next_name.is_none() && !access_requeued) {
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
        self.release_work_for_synced_folder(
            host,
            &mut storage,
            &folder,
            role_settled,
            was_claim_settled,
            &now_iso,
        )
    }

    pub(crate) fn has_runnable_intent<H: EngineHostCallbacks>(&self, host: &H) -> bool {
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
        err: &SyncError,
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
                ReconnectRefreshOutcome::Retry,
                false,
                now_ms,
            );
            self.note_root_crawl_settled(crawl_id, now_ms);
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
        err: &SyncError,
    ) {
        for lane in lanes {
            self.fail_single_parent_lane(lane, now_ms, err);
        }
    }

    pub(crate) fn refresh_root_lane<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        sync_deps: &mut SyncHostDeps<'_>,
        confirm_root_child_listing: bool,
        include_active_root_child_lane: bool,
        organization_id: Option<&str>,
        clear_policy_caches: bool,
    ) -> Result<Vec<HostEffect>, (&'static str, String)> {
        if self.engine.lifecycle() == SyncEngineLifecycle::LoggedOut {
            return Err((
                "sync_logged_out",
                "syncRefreshRootLane cannot run after logout".to_owned(),
            ));
        }
        self.engine.ensure_active().map_err(sync_err)?;
        if self.engine.session().is_none() {
            return Err((
                "sync_not_authenticated",
                "syncRefreshRootLane requires an authenticated sync session".to_owned(),
            ));
        }
        self.engine.clear_lane_failure("policy_cache_clear");
        if clear_policy_caches {
            self.clear_or_defer_policy_caches(host, organization_id)?;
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
        let known_root_ids = if effective_confirm || effective_include {
            let roots = self
                .list_org_roots(host, effective_org.as_deref())
                .map_err(repo_err)?;
            for id in &roots {
                self.engine.request_container_crawl(Some(id.clone()));
            }
            roots
        } else {
            StringSet::new()
        };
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
