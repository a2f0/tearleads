//! Sans-I/O catch-up state machine aligned with
//! `formal/tla/document-sync/CatchUpCoordination.tla`.
//!
//! Deferral & vouching invariants:
//! - Only lanes known at the acknowledgement wait during `awaitingCrawl` /
//!   `awaitingTurn`; lanes discovered after the acknowledgement or opened by
//!   the user (`listed_now`) are never deferred.
//! - `listed_since` records lanes cleanly listed after the latest
//!   acknowledgement with no pending discovery retry so an incomplete crawl
//!   fallback skips them; `pending_generations` prevents an older concurrent
//!   listing from re-adding a lane after `PendingDiscovery`.
//!
//! Transition table:
//! | state          | event                                              | next                                           |
//! | -------------- | -------------------------------------------------- | ---------------------------------------------- |
//! | idle           | acknowledged(w)                                    | awaitingCrawl(w, ack=1, listedSince={})        |
//! | awaitingCrawl  | acknowledged(_)                                    | awaitingCrawl(same w, ack+1, listedSince={})   |
//! | awaitingTurn   | acknowledged(w2)                                   | awaitingCrawl(w2, ack=1, listedSince={})       |
//! | overdue        | acknowledged(w2)                                   | awaitingCrawl(w2, ack=1, listedSince={})       |
//! | awaitingCrawl  | crawlSettled(same w)                               | awaitingTurn(same w)                           |
//! | awaitingTurn   | turnOverdue(same w)                                | overdue(same w)                                |
//! | awaiting*      | opened(c) / alreadyOwed(same w, cs)                | add to listedNow (exempt from deferral)        |
//! | non-idle       | listed(same w, same ack, matching pendingGen)      | add eligible containers to listedSince         |
//! | non-idle       | pendingDiscovery(c)                                | remove c from listedSince, bump pendingGen[c]  |
//! | non-idle       | turnTaken(same w)                                  | idle                                           |
//! | any            | stopped                                            | idle                                           |

use std::collections::{BTreeMap, BTreeSet};

/// Active catch-up tracking state after an acknowledged realtime connection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CatchUpState {
    /// No active catch-up wait.
    Idle,
    /// Waiting for the initial tree crawl owed by an acknowledged connection.
    AwaitingCrawl(CatchUpPending),
    /// Crawl settled; waiting for the catch-up sweep's turn.
    AwaitingTurn(CatchUpPending),
    /// Turn wait exceeded its bound; deferral ended, sweep still tracks vouched lanes.
    Overdue(CatchUpListings),
}

/// Shared listing-vouching bookkeeping for every non-idle catch-up state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatchUpListings {
    /// Identifier of the current catch-up wait.
    pub wait_id: u64,
    /// Number of acknowledgements served by this wait.
    pub acknowledgements: u64,
    /// Containers cleanly listed since the latest acknowledgement.
    pub listed_since_container_ids: BTreeSet<String>,
    /// Per-container invalidation counter incremented on `PendingDiscovery`.
    pub pending_generations: BTreeMap<String, u64>,
}

/// Pending catch-up state before turn overdue.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatchUpPending {
    /// Shared listing-vouching bookkeeping.
    pub listings: CatchUpListings,
    /// Containers exempted from deferral (opened by user or already owed).
    pub listed_now_container_ids: BTreeSet<String>,
}

/// Event driving [`transition_catch_up`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CatchUpEvent {
    /// Realtime interest declaration acknowledged with `wait_id`.
    Acknowledged {
        /// Fresh wait handle identifier.
        wait_id: u64,
    },
    /// Tree crawl settled for `wait_id`.
    CrawlSettled {
        /// Wait identifier that settled.
        wait_id: u64,
    },
    /// Turn wait exceeded its bound for `wait_id`.
    TurnOverdue {
        /// Wait identifier that became overdue.
        wait_id: u64,
    },
    /// User opened `container_id`; exempt it from deferral.
    Opened {
        /// Container opened by the user.
        container_id: String,
    },
    /// Lanes already owed a listing when `wait_id` arrived.
    AlreadyOwed {
        /// Wait identifier.
        wait_id: u64,
        /// Container IDs exempted from deferral.
        container_ids: Vec<String>,
    },
    /// Clean listing completed for `container_ids`.
    Listed {
        /// Wait identifier captured before the listing request.
        wait_id: u64,
        /// Acknowledgement count captured before the listing request.
        acknowledgements: u64,
        /// Containers cleanly listed.
        container_ids: Vec<String>,
        /// Per-container pending generations captured before the listing request.
        pending_generations: BTreeMap<String, u64>,
    },
    /// Listing left a candidate pending or its retry timer fired.
    PendingDiscovery {
        /// Container whose vouched status must be invalidated.
        container_id: String,
    },
    /// Catch-up sweep took its turn for `wait_id`.
    TurnTaken {
        /// Wait identifier whose sweep ran.
        wait_id: u64,
    },
    /// Reconciliation service stopped.
    Stopped,
}

/// Pure transition for [`CatchUpState`], returning `(next_state, changed)`.
#[must_use]
pub fn transition_catch_up(state: &CatchUpState, event: &CatchUpEvent) -> (CatchUpState, bool) {
    match event {
        CatchUpEvent::Stopped => {
            let changed = !matches!(state, CatchUpState::Idle);
            (CatchUpState::Idle, changed)
        }
        CatchUpEvent::Acknowledged { wait_id } => match state {
            CatchUpState::AwaitingCrawl(pending) => {
                let mut next = pending.clone();
                next.listings.acknowledgements = next.listings.acknowledgements.saturating_add(1);
                next.listings.listed_since_container_ids.clear();
                next.listings.pending_generations.clear();
                (CatchUpState::AwaitingCrawl(next), true)
            }
            CatchUpState::Idle | CatchUpState::AwaitingTurn(_) | CatchUpState::Overdue(_) => (
                CatchUpState::AwaitingCrawl(CatchUpPending {
                    listings: CatchUpListings {
                        wait_id: *wait_id,
                        acknowledgements: 1,
                        listed_since_container_ids: BTreeSet::new(),
                        pending_generations: BTreeMap::new(),
                    },
                    listed_now_container_ids: BTreeSet::new(),
                }),
                true,
            ),
        },
        CatchUpEvent::TurnTaken { wait_id } => match state {
            CatchUpState::AwaitingCrawl(p) | CatchUpState::AwaitingTurn(p)
                if p.listings.wait_id == *wait_id =>
            {
                (CatchUpState::Idle, true)
            }
            CatchUpState::Overdue(l) if l.wait_id == *wait_id => (CatchUpState::Idle, true),
            _ => (state.clone(), false),
        },
        CatchUpEvent::Listed {
            wait_id,
            acknowledgements,
            container_ids,
            pending_generations,
        } => transition_catch_up_listed(
            state,
            *wait_id,
            *acknowledgements,
            container_ids,
            pending_generations,
        ),
        CatchUpEvent::PendingDiscovery { container_id } => {
            transition_catch_up_pending_discovery(state, container_id)
        }
        CatchUpEvent::CrawlSettled { wait_id } => match state {
            CatchUpState::AwaitingCrawl(p) if p.listings.wait_id == *wait_id => {
                (CatchUpState::AwaitingTurn(p.clone()), true)
            }
            _ => (state.clone(), false),
        },
        CatchUpEvent::TurnOverdue { wait_id } => match state {
            CatchUpState::AwaitingTurn(p) if p.listings.wait_id == *wait_id => {
                (CatchUpState::Overdue(p.listings.clone()), true)
            }
            _ => (state.clone(), false),
        },
        CatchUpEvent::Opened { container_id } => {
            transition_catch_up_list_now(state, None, std::slice::from_ref(container_id))
        }
        CatchUpEvent::AlreadyOwed {
            wait_id,
            container_ids,
        } => transition_catch_up_list_now(state, Some(*wait_id), container_ids),
    }
}

fn transition_catch_up_listed(
    state: &CatchUpState,
    wait_id: u64,
    acknowledgements: u64,
    container_ids: &[String],
    at_request: &BTreeMap<String, u64>,
) -> (CatchUpState, bool) {
    let mut next = state.clone();
    let listings = match &mut next {
        CatchUpState::Idle => return (state.clone(), false),
        CatchUpState::AwaitingCrawl(p) | CatchUpState::AwaitingTurn(p) => &mut p.listings,
        CatchUpState::Overdue(l) => l,
    };
    if listings.wait_id != wait_id || listings.acknowledgements != acknowledgements {
        return (state.clone(), false);
    }
    let mut inserted = false;
    for id in container_ids {
        let current_gen = listings.pending_generations.get(id).copied().unwrap_or(0);
        let req_gen = at_request.get(id).copied().unwrap_or(0);
        if current_gen == req_gen && listings.listed_since_container_ids.insert(id.clone()) {
            inserted = true;
        }
    }
    if inserted {
        (next, true)
    } else {
        (state.clone(), false)
    }
}

fn transition_catch_up_pending_discovery(
    state: &CatchUpState,
    container_id: &str,
) -> (CatchUpState, bool) {
    let mut next = state.clone();
    let listings = match &mut next {
        CatchUpState::Idle => return (state.clone(), false),
        CatchUpState::AwaitingCrawl(p) | CatchUpState::AwaitingTurn(p) => &mut p.listings,
        CatchUpState::Overdue(l) => l,
    };
    listings.listed_since_container_ids.remove(container_id);
    let next_gen = listings
        .pending_generations
        .get(container_id)
        .copied()
        .unwrap_or(0)
        .saturating_add(1);
    listings
        .pending_generations
        .insert(container_id.to_owned(), next_gen);
    (next, true)
}

fn transition_catch_up_list_now(
    state: &CatchUpState,
    expected_wait_id: Option<u64>,
    container_ids: &[String],
) -> (CatchUpState, bool) {
    let mut next = state.clone();
    let pending = match &mut next {
        CatchUpState::AwaitingCrawl(p) | CatchUpState::AwaitingTurn(p) => p,
        CatchUpState::Idle | CatchUpState::Overdue(_) => return (state.clone(), false),
    };
    if let Some(wait_id) = expected_wait_id
        && pending.listings.wait_id != wait_id
    {
        return (state.clone(), false);
    }
    let mut inserted = false;
    for id in container_ids {
        if pending.listed_now_container_ids.insert(id.clone()) {
            inserted = true;
        }
    }
    if inserted {
        (next, true)
    } else {
        (state.clone(), false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catch_up_enforces_ack_generation_pending_generation_and_overdue_guards() {
        let (s1, changed) = transition_catch_up(
            &CatchUpState::Idle,
            &CatchUpEvent::Acknowledged { wait_id: 1 },
        );
        assert!(changed);

        let (s2, _) = transition_catch_up(&s1, &CatchUpEvent::Acknowledged { wait_id: 2 });
        let (s3, listed_old_ack) = transition_catch_up(
            &s2,
            &CatchUpEvent::Listed {
                wait_id: 1,
                acknowledgements: 1,
                container_ids: vec!["c1".to_owned()],
                pending_generations: BTreeMap::new(),
            },
        );
        assert!(!listed_old_ack);

        let (s4, listed_fresh) = transition_catch_up(
            &s3,
            &CatchUpEvent::Listed {
                wait_id: 1,
                acknowledgements: 2,
                container_ids: vec!["c1".to_owned()],
                pending_generations: BTreeMap::new(),
            },
        );
        assert!(listed_fresh);

        let (s5, _) = transition_catch_up(
            &s4,
            &CatchUpEvent::PendingDiscovery {
                container_id: "c1".to_owned(),
            },
        );
        let (_, readded_stale) = transition_catch_up(
            &s5,
            &CatchUpEvent::Listed {
                wait_id: 1,
                acknowledgements: 2,
                container_ids: vec!["c1".to_owned()],
                pending_generations: BTreeMap::new(),
            },
        );
        assert!(!readded_stale);

        let (s6, _) = transition_catch_up(&s5, &CatchUpEvent::CrawlSettled { wait_id: 1 });
        let (s7, _) = transition_catch_up(&s6, &CatchUpEvent::TurnOverdue { wait_id: 1 });
        assert!(matches!(s7, CatchUpState::Overdue(_)));
        let (s8, stale_turn) = transition_catch_up(&s7, &CatchUpEvent::TurnTaken { wait_id: 99 });
        assert!(!stale_turn);
        let (s9, valid_turn) = transition_catch_up(&s8, &CatchUpEvent::TurnTaken { wait_id: 1 });
        assert!(valid_turn);
        assert_eq!(s9, CatchUpState::Idle);
    }
}
