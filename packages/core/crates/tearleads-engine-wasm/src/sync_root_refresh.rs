//! Explicit state machine governing `syncRefreshRootLane` settlement (`#3946`).
//!
//! Each `BeginRefresh` carries a strictly increasing `refresh_epoch`, and lane
//! completions admitted before that epoch are ignored so a stale in-flight boot
//! or reconnect crawl can neither prematurely confirm nor abort an active refresh.

use std::collections::BTreeSet;

/// Recorded confirmation of a completed root (and optional root-child) listing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RootListingConfirmation {
    pub(crate) generation: u64,
    pub(crate) confirmed_at: String,
}

/// Closed state machine governing `syncRefreshRootLane` settlement (`#3946`).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub(crate) enum RootListingRefreshState {
    #[default]
    Idle,
    Refreshing {
        refresh_epoch: u64,
        awaiting_root_lane: bool,
        pending_child_root_ids: BTreeSet<String>,
        confirm_child_listing: bool,
        include_child_listing: bool,
        organization_id: Option<String>,
        prior: Option<RootListingConfirmation>,
    },
    Confirmed(RootListingConfirmation),
}

impl RootListingRefreshState {
    #[must_use]
    pub(crate) const fn confirmed(&self) -> Option<&RootListingConfirmation> {
        match self {
            Self::Idle => None,
            Self::Refreshing { prior, .. } => prior.as_ref(),
            Self::Confirmed(c) => Some(c),
        }
    }

    #[must_use]
    pub(crate) const fn is_confirmed(&self) -> bool {
        self.confirmed().is_some()
    }

    #[must_use]
    pub(crate) const fn confirmed_generation(&self) -> u64 {
        match self.confirmed() {
            Some(c) => c.generation,
            None => 0,
        }
    }

    #[must_use]
    pub(crate) fn confirmed_at(&self) -> Option<&str> {
        self.confirmed().map(|c| c.confirmed_at.as_str())
    }

    #[must_use]
    pub(crate) const fn is_refresh_in_progress(&self) -> bool {
        matches!(self, Self::Refreshing { .. })
    }

    #[must_use]
    pub(crate) fn organization_filter(&self) -> Option<&str> {
        match self {
            Self::Refreshing {
                organization_id, ..
            } => organization_id.as_deref(),
            Self::Idle | Self::Confirmed(_) => None,
        }
    }

    #[must_use]
    pub(crate) const fn should_crawl_discovered_roots_for(&self, lane_refresh_epoch: u64) -> bool {
        match self {
            Self::Refreshing {
                refresh_epoch,
                confirm_child_listing,
                include_child_listing,
                ..
            } => {
                lane_refresh_epoch >= *refresh_epoch
                    && (*confirm_child_listing || *include_child_listing)
            }
            Self::Idle | Self::Confirmed(_) => false,
        }
    }

    fn into_prior(self) -> Option<RootListingConfirmation> {
        match self {
            Self::Idle => None,
            Self::Refreshing { prior, .. } => prior,
            Self::Confirmed(c) => Some(c),
        }
    }
}

/// Typed events transitioning [`RootListingRefreshState`].
pub(crate) enum RootListingRefreshEvent {
    BeginRefresh {
        refresh_epoch: u64,
        confirm_child_listing: bool,
        include_child_listing: bool,
        organization_id: Option<String>,
        known_root_ids: BTreeSet<String>,
    },
    ParentLaneSucceeded {
        parent_id: Option<String>,
        lane_refresh_epoch: u64,
        discovered_root_ids: BTreeSet<String>,
        confirmed_at: String,
    },
    ParentLaneFailed {
        parent_id: Option<String>,
        lane_refresh_epoch: u64,
    },
    Reset,
}

fn on_root_parent_succeeded(
    state: RootListingRefreshState,
    parent_id: Option<String>,
    lane_refresh_epoch: u64,
    discovered_root_ids: BTreeSet<String>,
    confirmed_at: String,
) -> RootListingRefreshState {
    match state {
        RootListingRefreshState::Refreshing { refresh_epoch, .. }
            if lane_refresh_epoch < refresh_epoch =>
        {
            state
        }
        RootListingRefreshState::Refreshing {
            refresh_epoch,
            mut awaiting_root_lane,
            mut pending_child_root_ids,
            confirm_child_listing,
            include_child_listing,
            organization_id,
            prior,
        } => {
            if let Some(pid) = parent_id {
                let _ = pending_child_root_ids.remove(&pid);
            } else {
                awaiting_root_lane = false;
                if confirm_child_listing {
                    pending_child_root_ids.extend(discovered_root_ids);
                }
            }
            if !awaiting_root_lane && pending_child_root_ids.is_empty() {
                let generation = prior.map_or(1, |c| c.generation.saturating_add(1));
                RootListingRefreshState::Confirmed(RootListingConfirmation {
                    generation,
                    confirmed_at,
                })
            } else {
                RootListingRefreshState::Refreshing {
                    refresh_epoch,
                    awaiting_root_lane,
                    pending_child_root_ids,
                    confirm_child_listing,
                    include_child_listing,
                    organization_id,
                    prior,
                }
            }
        }
        RootListingRefreshState::Idle if parent_id.is_none() => {
            RootListingRefreshState::Confirmed(RootListingConfirmation {
                generation: 1,
                confirmed_at,
            })
        }
        RootListingRefreshState::Confirmed(prev) if parent_id.is_none() => {
            RootListingRefreshState::Confirmed(RootListingConfirmation {
                generation: prev.generation.saturating_add(1),
                confirmed_at,
            })
        }
        other => other,
    }
}

/// Pure transition function for [`RootListingRefreshState`].
///
/// Unrequested top-level root crawls (such as initial boot or WebSocket reconnect
/// refreshes while `Idle` or `Confirmed`) advance top-level root confirmation
/// without waiting on child listings. Callers that require confirmed root-child
/// listings before promoting local system slots (`#3946`) issue
/// `BeginRefresh { confirm_child_listing: true, .. }` via `syncRefreshRootLane`,
/// and lane completions admitted before that `refresh_epoch` are ignored.
#[must_use]
pub(crate) fn transition_root_listing_refresh(
    state: RootListingRefreshState,
    event: RootListingRefreshEvent,
) -> RootListingRefreshState {
    match event {
        RootListingRefreshEvent::Reset => RootListingRefreshState::Idle,
        RootListingRefreshEvent::BeginRefresh {
            refresh_epoch,
            confirm_child_listing,
            include_child_listing,
            organization_id,
            known_root_ids,
        } => {
            let prior = state.into_prior();
            RootListingRefreshState::Refreshing {
                refresh_epoch,
                awaiting_root_lane: true,
                pending_child_root_ids: if confirm_child_listing {
                    known_root_ids
                } else {
                    BTreeSet::new()
                },
                confirm_child_listing,
                include_child_listing,
                organization_id,
                prior,
            }
        }
        RootListingRefreshEvent::ParentLaneSucceeded {
            parent_id,
            lane_refresh_epoch,
            discovered_root_ids,
            confirmed_at,
        } => on_root_parent_succeeded(
            state,
            parent_id,
            lane_refresh_epoch,
            discovered_root_ids,
            confirmed_at,
        ),
        RootListingRefreshEvent::ParentLaneFailed {
            parent_id,
            lane_refresh_epoch,
        } => match state {
            RootListingRefreshState::Refreshing {
                refresh_epoch,
                awaiting_root_lane,
                ref pending_child_root_ids,
                ref prior,
                ..
            } if lane_refresh_epoch >= refresh_epoch
                && parent_id.as_deref().map_or(awaiting_root_lane, |pid| {
                    pending_child_root_ids.contains(pid)
                }) =>
            {
                prior.clone().map_or(
                    RootListingRefreshState::Idle,
                    RootListingRefreshState::Confirmed,
                )
            }
            other => other,
        },
    }
}

impl crate::sync_runtime::WasmSyncRuntime {
    pub(crate) fn on_parent_lane_completed<H: crate::host_bridge::EngineHostCallbacks>(
        &mut self,
        host: &H,
        page: &crate::sync_effects::ParentLanePageState,
        now_ms: u64,
    ) {
        if page.outcome.lane_failure.is_some() {
            self.on_parent_lane_failed(page.parent_id.as_deref(), page.started_refresh_epoch);
            return;
        }
        let now_iso = crate::host_bridge::format_epoch_ms_iso(now_ms);
        let crawl_discovered = page.parent_id.is_none()
            && self
                .root_listing_refresh
                .should_crawl_discovered_roots_for(page.started_refresh_epoch);
        let discovered_root_ids =
            if page.parent_id.is_none() && !page.outcome.hydrated_container_ids.is_empty() {
                let org_filter = self
                    .root_listing_refresh
                    .organization_filter()
                    .map(str::to_owned);
                let mut storage = crate::host_bridge::HostStoragePort::new(host);
                let mut roots = BTreeSet::new();
                for cid in &page.outcome.hydrated_container_ids {
                    if let Ok(Some(ctr)) =
                        tearleads_client::repos::containers::get_container(&mut storage, cid)
                        && ctr.parent_id.is_none()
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
                roots
            } else {
                BTreeSet::new()
            };
        self.transition_root_refresh(RootListingRefreshEvent::ParentLaneSucceeded {
            parent_id: page.parent_id.clone(),
            lane_refresh_epoch: page.started_refresh_epoch,
            discovered_root_ids: discovered_root_ids.clone(),
            confirmed_at: now_iso.clone(),
        });
        if crawl_discovered {
            for root_id in discovered_root_ids {
                self.engine.request_container_crawl(Some(root_id));
            }
        }
        let mut wake_intents = self.intent_replay_wait
            == crate::sync_state::IntentReplayWaitState::WaitingParentListing;
        if let Some(ref pid) = page.parent_id {
            let mut storage = crate::host_bridge::HostStoragePort::new(host);
            if crate::sync_intent_select::reconcile_slot_taken_intents_for_parent(
                &mut storage,
                pid,
                &now_iso,
            ) {
                wake_intents = true;
            }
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

    pub(crate) fn fail_parent_lane(
        &mut self,
        page: &crate::sync_effects::ParentLanePageState,
        now_ms: u64,
        err: &tearleads_engine::sync::SyncError,
    ) {
        if let Some(crawl_id) = page.root_crawl_id {
            self.engine.realtime_mut().record_reconnect_crawl_finished(
                crawl_id,
                tearleads_client::subsystems::containers::ReconnectRefreshOutcome::Retry,
                false,
                now_ms,
            );
        }
        self.on_parent_lane_failed(page.parent_id.as_deref(), page.started_refresh_epoch);
        if page.started_refresh_epoch < self.root_refresh_epoch
            && self.root_listing_refresh.is_refresh_in_progress()
        {
            // Superseded pre-refresh crawl failed: release the token without
            // imposing failure backoff on the fresh refresh epoch's crawl.
            self.engine
                .scheduler_mut()
                .settle_success(&page.admitted_key, page.admitted_token);
            self.engine.request_container_crawl(page.parent_id.clone());
            return;
        }
        self.fail_live_lane(&page.admitted_key, page.admitted_token, now_ms, err);
    }

    pub(crate) fn refresh_root_lane<H: crate::host_bridge::EngineHostCallbacks>(
        &mut self,
        host: &H,
        blob_encryption: Option<&crate::session_state::InstalledBlobEncryption>,
        confirm_root_child_listing: bool,
        include_active_root_child_lane: bool,
        organization_id: Option<&str>,
    ) -> Result<serde_json::Value, (&'static str, String)> {
        self.engine
            .ensure_active()
            .map_err(|e| ("sync_error", e.to_string()))?;
        self.engine.request_container_crawl(None);
        let mut known_root_ids = BTreeSet::new();
        if confirm_root_child_listing || include_active_root_child_lane {
            let mut storage = crate::host_bridge::HostStoragePort::new(host);
            let containers = tearleads_client::repos::containers::list_all_containers(&mut storage)
                .map_err(|e| ("repo_error", e.to_string()))?;
            for ctr in containers {
                if ctr.parent_id.is_none()
                    && ctr.server_created_at.is_some()
                    && !self
                        .engine
                        .is_organization_sync_blocked(&ctr.organization_id)
                    && organization_id.is_none_or(|org| ctr.organization_id == org)
                {
                    known_root_ids.insert(ctr.id.clone());
                    self.engine.request_container_crawl(Some(ctr.id));
                }
            }
        }
        self.root_refresh_epoch = self.root_refresh_epoch.saturating_add(1);
        self.transition_root_refresh(RootListingRefreshEvent::BeginRefresh {
            refresh_epoch: self.root_refresh_epoch,
            confirm_child_listing: confirm_root_child_listing,
            include_child_listing: confirm_root_child_listing || include_active_root_child_lane,
            organization_id: organization_id.map(str::to_owned),
            known_root_ids,
        });
        Ok(self.step(host, blob_encryption))
    }
}
