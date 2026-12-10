//! Allocation-free wait-phase transitions and container-vouching guards for
//! `CatchUpCoordination.tla`, re-exported through [`super::catchup`].

/// Allocation-free wait phase summary of [`super::catchup::CatchUpState`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CatchUpPhase {
    /// No active catch-up wait.
    Idle,
    /// Waiting for initial crawl under `(wait_id, acknowledgements)`.
    AwaitingCrawl {
        /// Identifier of the active catch-up wait.
        wait_id: u64,
        /// Number of acknowledgements served by this wait.
        acknowledgements: u64,
    },
    /// Crawl settled; waiting for catch-up sweep turn under `(wait_id, acknowledgements)`.
    AwaitingTurn {
        /// Identifier of the active catch-up wait.
        wait_id: u64,
        /// Number of acknowledgements served by this wait.
        acknowledgements: u64,
    },
    /// Turn wait exceeded bound; deferral ended while tracking `(wait_id, acknowledgements)`.
    Overdue {
        /// Identifier of the active catch-up wait.
        wait_id: u64,
        /// Number of acknowledgements served by this wait.
        acknowledgements: u64,
    },
}

/// Allocation-free phase event driving [`transition_catch_up_phase`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CatchUpPhaseEvent {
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
    /// Catch-up sweep took its turn for `wait_id`.
    TurnTaken {
        /// Wait identifier whose sweep ran.
        wait_id: u64,
    },
    /// Reconciliation service stopped.
    Stopped,
}

/// Pure, zero-allocation wait-phase transition shared with
/// [`super::catchup::transition_catch_up`], returning `(next_phase, changed)`.
#[must_use]
pub const fn transition_catch_up_phase(
    phase: CatchUpPhase,
    event: CatchUpPhaseEvent,
) -> (CatchUpPhase, bool) {
    match event {
        CatchUpPhaseEvent::Stopped => {
            let changed = !matches!(phase, CatchUpPhase::Idle);
            (CatchUpPhase::Idle, changed)
        }
        CatchUpPhaseEvent::Acknowledged { wait_id } => match phase {
            CatchUpPhase::AwaitingCrawl {
                wait_id: active_wait_id,
                acknowledgements,
            } => (
                CatchUpPhase::AwaitingCrawl {
                    wait_id: active_wait_id,
                    acknowledgements: acknowledgements.saturating_add(1),
                },
                true,
            ),
            CatchUpPhase::Idle
            | CatchUpPhase::AwaitingTurn { .. }
            | CatchUpPhase::Overdue { .. } => (
                CatchUpPhase::AwaitingCrawl {
                    wait_id,
                    acknowledgements: 1,
                },
                true,
            ),
        },
        CatchUpPhaseEvent::CrawlSettled { wait_id } => match phase {
            CatchUpPhase::AwaitingCrawl {
                wait_id: active_wait_id,
                acknowledgements,
            } if active_wait_id == wait_id => (
                CatchUpPhase::AwaitingTurn {
                    wait_id: active_wait_id,
                    acknowledgements,
                },
                true,
            ),
            _ => (phase, false),
        },
        CatchUpPhaseEvent::TurnOverdue { wait_id } => match phase {
            CatchUpPhase::AwaitingTurn {
                wait_id: active_wait_id,
                acknowledgements,
            } if active_wait_id == wait_id => (
                CatchUpPhase::Overdue {
                    wait_id: active_wait_id,
                    acknowledgements,
                },
                true,
            ),
            _ => (phase, false),
        },
        CatchUpPhaseEvent::TurnTaken { wait_id } => match phase {
            CatchUpPhase::AwaitingCrawl {
                wait_id: active_wait_id,
                ..
            }
            | CatchUpPhase::AwaitingTurn {
                wait_id: active_wait_id,
                ..
            }
            | CatchUpPhase::Overdue {
                wait_id: active_wait_id,
                ..
            } if active_wait_id == wait_id => (CatchUpPhase::Idle, true),
            _ => (phase, false),
        },
    }
}

/// Pure, zero-allocation vouching guard for `CatchUpCoordination.tla`:
/// a `Listed` response may vouch a container only when its captured `wait_id`,
/// `acknowledgements`, and per-container `pending_generation` all match the
/// active catch-up state.
#[must_use]
pub const fn listed_entry_matches_catch_up_guard(
    active_wait_id: u64,
    active_acknowledgements: u64,
    current_pending_generation: u64,
    listed_wait_id: u64,
    listed_acknowledgements: u64,
    listed_pending_generation: u64,
) -> bool {
    active_wait_id == listed_wait_id
        && active_acknowledgements == listed_acknowledgements
        && current_pending_generation == listed_pending_generation
}
