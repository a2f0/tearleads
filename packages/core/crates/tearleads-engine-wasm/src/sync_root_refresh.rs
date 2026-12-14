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
        completed_child_root_ids: BTreeSet<String>,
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

fn on_begin_refresh(
    state: RootListingRefreshState,
    refresh_epoch: u64,
    confirm_child_listing: bool,
    include_child_listing: bool,
    organization_id: Option<String>,
    known_root_ids: BTreeSet<String>,
) -> RootListingRefreshState {
    let (effective_confirm, effective_include, effective_org, pending_child_root_ids, prior) =
        match state {
            RootListingRefreshState::Refreshing {
                confirm_child_listing: prev_confirm,
                include_child_listing: prev_include,
                organization_id: prev_org,
                pending_child_root_ids: prev_pending,
                prior,
                ..
            } => {
                let eff_confirm = prev_confirm || confirm_child_listing;
                let eff_include = prev_include || include_child_listing;
                let eff_org = if prev_org == organization_id {
                    organization_id
                } else {
                    None
                };
                let mut pending = if eff_confirm {
                    prev_pending
                } else {
                    BTreeSet::new()
                };
                if eff_confirm {
                    pending.extend(known_root_ids);
                }
                (eff_confirm, eff_include, eff_org, pending, prior)
            }
            other => {
                let pending = if confirm_child_listing {
                    known_root_ids
                } else {
                    BTreeSet::new()
                };
                (
                    confirm_child_listing,
                    include_child_listing,
                    organization_id,
                    pending,
                    other.into_prior(),
                )
            }
        };
    RootListingRefreshState::Refreshing {
        refresh_epoch,
        awaiting_root_lane: true,
        pending_child_root_ids,
        completed_child_root_ids: BTreeSet::new(),
        confirm_child_listing: effective_confirm,
        include_child_listing: effective_include,
        organization_id: effective_org,
        prior,
    }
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
            mut completed_child_root_ids,
            confirm_child_listing,
            include_child_listing,
            organization_id,
            prior,
        } => {
            if let Some(pid) = parent_id {
                let _ = pending_child_root_ids.remove(&pid);
                completed_child_root_ids.insert(pid);
            } else {
                awaiting_root_lane = false;
                if confirm_child_listing {
                    for rid in discovered_root_ids {
                        if !completed_child_root_ids.contains(&rid) {
                            pending_child_root_ids.insert(rid);
                        }
                    }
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
                    completed_child_root_ids,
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
        } => on_begin_refresh(
            state,
            refresh_epoch,
            confirm_child_listing,
            include_child_listing,
            organization_id,
            known_root_ids,
        ),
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
