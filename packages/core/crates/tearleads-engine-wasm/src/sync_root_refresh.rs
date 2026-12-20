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

/// What a refresh knows of the roots' own listing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RootAnswer {
    /// It is still on its way. A child that failed meanwhile ends the refresh
    /// once it arrives: ending it earlier would turn the roots' listing into one
    /// that nobody asked for, and confirm a child that could not be read.
    Awaited {
        has_failed_child: bool,
    },
    Listed,
}

/// Closed state machine governing `syncRefreshRootLane` settlement (`#3946`).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub(crate) enum RootListingRefreshState {
    #[default]
    Idle,
    Refreshing {
        refresh_epoch: u64,
        root_answer: RootAnswer,
        pending_child_root_ids: BTreeSet<String>,
        completed_child_root_ids: BTreeSet<String>,
        /// Listed folders whose role no signed head has confirmed or refuted yet.
        unproven_role_ids: BTreeSet<String>,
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

    /// Listed folders whose role the running refresh waits for.
    pub(crate) fn unproven_role_ids(&self) -> impl Iterator<Item = &String> {
        match self {
            Self::Refreshing {
                unproven_role_ids, ..
            } => Some(unproven_role_ids),
            Self::Idle | Self::Confirmed(_) => None,
        }
        .into_iter()
        .flatten()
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
        unproven_role_ids: BTreeSet<String>,
        confirmed_at: String,
    },
    /// A sync read the signed head of a listed folder, or failed to.
    RoleChecked {
        container_id: String,
        is_settled: bool,
        confirmed_at: String,
    },
    /// A failed listing holds back the requests that would prove a role.
    RolesOutOfReach,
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
        root_answer: RootAnswer::Awaited {
            has_failed_child: false,
        },
        pending_child_root_ids,
        completed_child_root_ids: BTreeSet::new(),
        unproven_role_ids: BTreeSet::new(),
        confirm_child_listing: effective_confirm,
        include_child_listing: effective_include,
        organization_id: effective_org,
        prior,
    }
}

/// Ends a refresh once every lane it waits for was listed and every listed role
/// under the roots was checked. Until then the account may hold a system folder
/// that this device cannot tell from an ordinary one.
fn confirm_if_complete(
    state: RootListingRefreshState,
    confirmed_at: String,
) -> RootListingRefreshState {
    match state {
        RootListingRefreshState::Refreshing {
            root_answer: RootAnswer::Listed,
            ref pending_child_root_ids,
            ref unproven_role_ids,
            ref prior,
            ..
        } if pending_child_root_ids.is_empty() && unproven_role_ids.is_empty() => {
            RootListingRefreshState::Confirmed(RootListingConfirmation {
                generation: prior.as_ref().map_or(1, |c| c.generation.saturating_add(1)),
                confirmed_at,
            })
        }
        other => other,
    }
}

/// Ends a refresh that could not read a child or its role, at once or when the
/// roots' listing arrives.
fn fail_child(mut state: RootListingRefreshState) -> RootListingRefreshState {
    if let RootListingRefreshState::Refreshing {
        root_answer: RootAnswer::Awaited {
            ref mut has_failed_child,
        },
        ..
    } = state
    {
        *has_failed_child = true;
        return state;
    }
    abandon_refresh(state)
}

/// Leaves a refresh that cannot be confirmed, keeping the confirmation before it.
fn abandon_refresh(state: RootListingRefreshState) -> RootListingRefreshState {
    state.into_prior().map_or(
        RootListingRefreshState::Idle,
        RootListingRefreshState::Confirmed,
    )
}

fn on_role_checked(
    mut state: RootListingRefreshState,
    container_id: &str,
    is_settled: bool,
    confirmed_at: String,
) -> RootListingRefreshState {
    let RootListingRefreshState::Refreshing {
        ref mut unproven_role_ids,
        ..
    } = state
    else {
        return state;
    };
    if !unproven_role_ids.remove(container_id) {
        return state;
    }
    if is_settled {
        confirm_if_complete(state, confirmed_at)
    } else {
        fail_child(state)
    }
}

/// Ends a refresh whose roles cannot be proven for now. Its caller can ask again,
/// and the open roles stay recorded.
fn on_roles_out_of_reach(state: RootListingRefreshState) -> RootListingRefreshState {
    match state {
        RootListingRefreshState::Refreshing {
            ref unproven_role_ids,
            ..
        } if !unproven_role_ids.is_empty() => fail_child(state),
        other => other,
    }
}

fn on_root_parent_succeeded(
    state: RootListingRefreshState,
    parent_id: Option<String>,
    lane_refresh_epoch: u64,
    discovered_root_ids: BTreeSet<String>,
    listed_role_ids: BTreeSet<String>,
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
            mut root_answer,
            mut pending_child_root_ids,
            mut completed_child_root_ids,
            mut unproven_role_ids,
            confirm_child_listing,
            include_child_listing,
            organization_id,
            prior,
        } => {
            let is_abandoned = parent_id.is_none()
                && root_answer
                    == RootAnswer::Awaited {
                        has_failed_child: true,
                    };
            if let Some(pid) = parent_id {
                let was_pending = pending_child_root_ids.remove(&pid);
                // Until the root lane answers, this may still turn out a root.
                if confirm_child_listing && (was_pending || root_answer != RootAnswer::Listed) {
                    unproven_role_ids.extend(listed_role_ids);
                }
                completed_child_root_ids.insert(pid);
            } else {
                root_answer = RootAnswer::Listed;
                if confirm_child_listing {
                    for rid in discovered_root_ids {
                        if !completed_child_root_ids.contains(&rid) {
                            pending_child_root_ids.insert(rid);
                        }
                    }
                }
            }
            let state = RootListingRefreshState::Refreshing {
                refresh_epoch,
                root_answer,
                pending_child_root_ids,
                completed_child_root_ids,
                unproven_role_ids,
                confirm_child_listing,
                include_child_listing,
                organization_id,
                prior,
            };
            if is_abandoned {
                abandon_refresh(state)
            } else {
                confirm_if_complete(state, confirmed_at)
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
            unproven_role_ids,
            confirmed_at,
        } => on_root_parent_succeeded(
            state,
            parent_id,
            lane_refresh_epoch,
            discovered_root_ids,
            unproven_role_ids,
            confirmed_at,
        ),
        RootListingRefreshEvent::RoleChecked {
            container_id,
            is_settled,
            confirmed_at,
        } => on_role_checked(state, &container_id, is_settled, confirmed_at),
        RootListingRefreshEvent::RolesOutOfReach => on_roles_out_of_reach(state),
        RootListingRefreshEvent::ParentLaneFailed {
            parent_id,
            lane_refresh_epoch,
        } => match state {
            RootListingRefreshState::Refreshing {
                refresh_epoch,
                root_answer,
                ref pending_child_root_ids,
                ..
            } if lane_refresh_epoch >= refresh_epoch => match parent_id {
                Some(pid) if pending_child_root_ids.contains(&pid) => fail_child(state),
                None if root_answer != RootAnswer::Listed => abandon_refresh(state),
                _ => state,
            },
            other => other,
        },
    }
}
