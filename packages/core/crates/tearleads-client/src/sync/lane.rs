//! Sync lane run/request state machines and coordinator admission rules.
//!
//! Aligned with `formal/tla/document-sync/SyncLaneConcurrency.tla` and
//! `formal/tla/document-sync/DocumentLanePolling.tla`.

use std::cmp::Ordering;

/// Maximum concurrent non-structural document/blob sync lanes.
pub const DOCUMENT_LANE_CONCURRENCY: usize = 4;

/// Ownership state of a pump-driven sync lane's callback.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SyncLaneRun {
    /// No callback currently owns the lane.
    Idle,
    /// Callback tagged with `token` is actively executing.
    Running {
        /// Unique tag for the active run.
        token: u64,
    },
    /// Watchdog stopped waiting, but the callback still owns the lane until it settles.
    Abandoned {
        /// Unique tag of the abandoned run.
        token: u64,
    },
    /// Settled failure with a trailing request cooling down before rerun.
    BackingOff {
        /// Unique tag of the active backoff timer.
        token: u64,
    },
}

/// Event driving [`transition_sync_lane_run`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SyncLaneRunEvent {
    /// Pump starts a callback tagged with `token`.
    Start {
        /// Unique tag for the starting run.
        token: u64,
    },
    /// Active or abandoned callback settles.
    Settle {
        /// Tag of the settling run.
        token: u64,
    },
    /// Watchdog marks an active run abandoned.
    TimeOut {
        /// Tag of the timed-out run.
        token: u64,
    },
    /// Failed settled run enters local backoff cooldown.
    BackOff {
        /// Tag of the backoff timer.
        token: u64,
    },
    /// Backoff cooldown expires.
    BackoffExpire {
        /// Tag of the expiring backoff timer.
        token: u64,
    },
}

/// Pending work state for a pump-driven sync lane.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum SyncLaneRequest {
    /// No follow-up pass is owed.
    None,
    /// Immediate pass is queued.
    Queued,
    /// Pass is scheduled no earlier than `not_before_at_ms` (IEEE-754 ms timestamp).
    Delayed {
        /// Earliest Unix timestamp in milliseconds when the request becomes due.
        not_before_at_ms: f64,
    },
}

/// Event driving [`transition_sync_lane_request`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum SyncLaneRequestEvent {
    /// Request an immediate pass (overrides any delayed request).
    Request,
    /// Request a pass no earlier than `not_before_at_ms` (never delays a queued request).
    RequestAfter {
        /// Earliest Unix timestamp in milliseconds.
        not_before_at_ms: f64,
    },
    /// Delayed timer elapsed for `not_before_at_ms`.
    DelayElapse {
        /// Timestamp tag of the timer that fired.
        not_before_at_ms: f64,
    },
    /// Clear the pending request (taken by a starting run or on dispose).
    Clear,
}

/// Phase rank for coordinator scheduling barriers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum SyncLanePhase {
    /// Structural lanes run exclusively before document and blob lanes.
    Structural = 0,
    /// Document sync lanes share the bounded worker pool.
    Document = 1,
    /// Blob lanes run after structural work alongside or after document lanes.
    Blob = 2,
}

/// Snapshot of one registered lane considered by the coordinator pump.
#[derive(Debug, Clone, PartialEq)]
pub struct CoordinatorLaneInput {
    /// Stable lane key.
    pub key: String,
    /// Lane phase.
    pub phase: SyncLanePhase,
    /// Whether the coordinator pump drives this lane (false for observational upload rows).
    pub pump_driven: bool,
    /// Current run state.
    pub run: SyncLaneRun,
    /// Current request state.
    pub request: SyncLaneRequest,
    /// Priority hint (any finite IEEE-754 value; lower runs first).
    pub priority: f64,
    /// Monotonic run-order counter of this lane's last start (fairness tie-breaker).
    pub last_run_order: u64,
    /// Stable registration index.
    pub registration_index: u64,
    /// Whether this lane currently occupies an active pump worker slot.
    pub is_active_worker: bool,
}

/// Outcome of evaluating the coordinator pump admission rules.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CoordinatorSelection {
    /// Whether any lane can start now respecting the structural phase barrier.
    pub has_runnable_work: bool,
    /// Whether a structural lane holds the phase barrier.
    pub structural_pending: bool,
    /// Key of the single admitted lane to start next, if any.
    pub admitted_lane_key: Option<String>,
}

const fn owns_token(run: SyncLaneRun, token: u64) -> bool {
    match run {
        SyncLaneRun::Idle => false,
        SyncLaneRun::Running { token: current }
        | SyncLaneRun::Abandoned { token: current }
        | SyncLaneRun::BackingOff { token: current } => current == token,
    }
}

/// Pure transition for [`SyncLaneRun`].
#[must_use]
pub const fn transition_sync_lane_run(run: SyncLaneRun, event: SyncLaneRunEvent) -> SyncLaneRun {
    match event {
        SyncLaneRunEvent::Start { token } => match run {
            SyncLaneRun::Idle => SyncLaneRun::Running { token },
            _ => run,
        },
        SyncLaneRunEvent::Settle { token } => match run {
            SyncLaneRun::Running { .. } | SyncLaneRun::Abandoned { .. }
                if owns_token(run, token) =>
            {
                SyncLaneRun::Idle
            }
            _ => run,
        },
        SyncLaneRunEvent::TimeOut { token } => match run {
            SyncLaneRun::Running { .. } if owns_token(run, token) => {
                SyncLaneRun::Abandoned { token }
            }
            _ => run,
        },
        SyncLaneRunEvent::BackOff { token } => match run {
            SyncLaneRun::Idle => SyncLaneRun::BackingOff { token },
            _ => run,
        },
        SyncLaneRunEvent::BackoffExpire { token } => match run {
            SyncLaneRun::BackingOff { .. } if owns_token(run, token) => SyncLaneRun::Idle,
            _ => run,
        },
    }
}

/// Pure transition for [`SyncLaneRequest`].
#[must_use]
#[allow(
    clippy::float_cmp,
    reason = "matches exact IEEE-754 timestamp tag equality in JS syncLaneMachine"
)]
pub fn transition_sync_lane_request(
    request: SyncLaneRequest,
    event: SyncLaneRequestEvent,
) -> SyncLaneRequest {
    match event {
        SyncLaneRequestEvent::Request => SyncLaneRequest::Queued,
        SyncLaneRequestEvent::RequestAfter { not_before_at_ms } => match request {
            SyncLaneRequest::Queued => SyncLaneRequest::Queued,
            SyncLaneRequest::Delayed {
                not_before_at_ms: existing,
            } if existing <= not_before_at_ms => request,
            SyncLaneRequest::None | SyncLaneRequest::Delayed { .. } => {
                SyncLaneRequest::Delayed { not_before_at_ms }
            }
        },
        SyncLaneRequestEvent::DelayElapse { not_before_at_ms } => match request {
            SyncLaneRequest::Delayed {
                not_before_at_ms: existing,
            } if existing == not_before_at_ms => SyncLaneRequest::Queued,
            _ => request,
        },
        SyncLaneRequestEvent::Clear => SyncLaneRequest::None,
    }
}

/// Returns `true` when an active or watchdog-abandoned callback owns the lane.
#[must_use]
pub const fn owns_live_run(run: SyncLaneRun) -> bool {
    matches!(
        run,
        SyncLaneRun::Running { .. } | SyncLaneRun::Abandoned { .. }
    )
}

/// Returns `true` when any request (immediate or delayed) is pending.
#[must_use]
pub const fn has_pending_request(request: SyncLaneRequest) -> bool {
    !matches!(request, SyncLaneRequest::None)
}

/// Returns `true` when `request` is immediately runnable at `now_ms`.
#[must_use]
pub fn is_request_due(request: SyncLaneRequest, now_ms: f64) -> bool {
    match request {
        SyncLaneRequest::None => false,
        SyncLaneRequest::Queued => true,
        SyncLaneRequest::Delayed { not_before_at_ms } => not_before_at_ms <= now_ms,
    }
}

fn can_start_requested_lane(lane: &CoordinatorLaneInput, now_ms: f64) -> bool {
    lane.pump_driven
        && matches!(lane.run, SyncLaneRun::Idle)
        && is_request_due(lane.request, now_ms)
}

/// Ordering key shared by lane admission and read-only prefetch peeking.
#[derive(Debug, Clone, Copy)]
pub struct LaneOrderKey {
    /// Scheduling phase (`Structural` before `Document`).
    pub phase: SyncLanePhase,
    /// Lower finite priority runs first (`-0.0` and non-finite normalize to `0.0`).
    pub priority: f64,
    /// Monotonic last-run order for round-robin fairness within a priority tier.
    pub last_run_order: u64,
    /// Stable registration tie-breaker.
    pub registration_index: u64,
}

/// Shared scheduling comparator for lane admission and read-only prefetch peeking.
#[must_use]
pub fn compare_lane_order(left: LaneOrderKey, right: LaneOrderKey) -> Ordering {
    // Normalize -0.0 to +0.0 so total_cmp treats both zeros as equal, matching JS.
    let norm = |p: f64| if p.is_finite() && p != 0.0 { p } else { 0.0 };
    left.phase
        .cmp(&right.phase)
        .then_with(|| norm(left.priority).total_cmp(&norm(right.priority)))
        .then_with(|| left.last_run_order.cmp(&right.last_run_order))
        .then_with(|| left.registration_index.cmp(&right.registration_index))
}

/// Selects and admits the next lane to start under `SyncLaneConcurrency.tla`:
/// bounded concurrency (`DOCUMENT_LANE_CONCURRENCY`), exclusive structural
/// phase barrier, watchdog-abandoned barrier exemption, and priority/fairness ordering.
/// A structural lane that waits after a failure holds no barrier until it may start.
#[must_use]
pub fn select_coordinator_lane(
    lanes: &[CoordinatorLaneInput],
    now_ms: f64,
    disposed: bool,
) -> CoordinatorSelection {
    let structural_available = lanes.iter().any(|lane| {
        lane.phase == SyncLanePhase::Structural && can_start_requested_lane(lane, now_ms)
    });

    let has_runnable_work = !disposed
        && lanes.iter().any(|lane| {
            (!structural_available || lane.phase == SyncLanePhase::Structural)
                && can_start_requested_lane(lane, now_ms)
        });

    let structural_pending = lanes.iter().any(|lane| {
        lane.phase == SyncLanePhase::Structural
            && ((lane.pump_driven && matches!(lane.run, SyncLaneRun::Running { .. }))
                || can_start_requested_lane(lane, now_ms))
    });

    if disposed {
        return CoordinatorSelection {
            has_runnable_work,
            structural_pending,
            admitted_lane_key: None,
        };
    }

    let key = |l: &CoordinatorLaneInput| LaneOrderKey {
        phase: l.phase,
        priority: l.priority,
        last_run_order: l.last_run_order,
        registration_index: l.registration_index,
    };
    let selected = lanes
        .iter()
        .filter(|lane| can_start_requested_lane(lane, now_ms))
        .min_by(|a, b| compare_lane_order(key(a), key(b)));

    let active_workers = lanes.iter().filter(|lane| lane.is_active_worker).count();
    let structural_running = lanes
        .iter()
        .any(|lane| lane.is_active_worker && lane.phase == SyncLanePhase::Structural);

    let admitted_lane_key = selected.and_then(|candidate| {
        let blocked = active_workers >= DOCUMENT_LANE_CONCURRENCY
            || structural_running
            || if candidate.phase == SyncLanePhase::Structural {
                active_workers > 0
            } else {
                structural_pending
            };
        if blocked {
            None
        } else {
            Some(candidate.key.clone())
        }
    });

    CoordinatorSelection {
        has_runnable_work,
        structural_pending,
        admitted_lane_key,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lane(key: &str, phase: SyncLanePhase, registration_index: u64) -> CoordinatorLaneInput {
        CoordinatorLaneInput {
            key: key.to_owned(),
            phase,
            pump_driven: true,
            run: SyncLaneRun::Idle,
            request: SyncLaneRequest::Queued,
            priority: 0.0,
            last_run_order: 0,
            registration_index,
            is_active_worker: false,
        }
    }

    #[test]
    fn lane_run_and_request_machines_enforce_token_and_delay_invariants() {
        let running =
            transition_sync_lane_run(SyncLaneRun::Idle, SyncLaneRunEvent::Start { token: 1 });
        assert_eq!(running, SyncLaneRun::Running { token: 1 });
        assert_eq!(
            transition_sync_lane_run(running, SyncLaneRunEvent::Settle { token: 2 }),
            running
        );
        let abandoned = transition_sync_lane_run(running, SyncLaneRunEvent::TimeOut { token: 1 });
        assert_eq!(abandoned, SyncLaneRun::Abandoned { token: 1 });
        assert!(owns_live_run(abandoned));
        let settled = transition_sync_lane_run(abandoned, SyncLaneRunEvent::Settle { token: 1 });
        assert_eq!(settled, SyncLaneRun::Idle);

        let backing_off = transition_sync_lane_run(settled, SyncLaneRunEvent::BackOff { token: 9 });
        assert_eq!(backing_off, SyncLaneRun::BackingOff { token: 9 });
        assert_eq!(
            transition_sync_lane_run(backing_off, SyncLaneRunEvent::BackoffExpire { token: 9 }),
            SyncLaneRun::Idle
        );

        let delayed = transition_sync_lane_request(
            SyncLaneRequest::None,
            SyncLaneRequestEvent::RequestAfter {
                not_before_at_ms: 500.0,
            },
        );
        assert_eq!(
            transition_sync_lane_request(
                delayed,
                SyncLaneRequestEvent::RequestAfter {
                    not_before_at_ms: 700.0
                }
            ),
            delayed
        );
        assert_eq!(
            transition_sync_lane_request(
                delayed,
                SyncLaneRequestEvent::RequestAfter {
                    not_before_at_ms: f64::INFINITY
                }
            ),
            delayed
        );
        let earlier = transition_sync_lane_request(
            delayed,
            SyncLaneRequestEvent::RequestAfter {
                not_before_at_ms: 300.0,
            },
        );
        assert_eq!(
            earlier,
            SyncLaneRequest::Delayed {
                not_before_at_ms: 300.0
            }
        );
        assert!(!is_request_due(earlier, 299.0));
        assert!(is_request_due(earlier, 300.0));
        assert_eq!(
            transition_sync_lane_request(
                earlier,
                SyncLaneRequestEvent::DelayElapse {
                    not_before_at_ms: 300.0
                }
            ),
            SyncLaneRequest::Queued
        );
    }

    #[test]
    fn coordinator_enforces_structural_barrier_concurrency_and_float_priorities() {
        let mut structural = lane("struct", SyncLanePhase::Structural, 1);
        let mut doc_a = lane("doc-a", SyncLanePhase::Document, 0);
        doc_a.is_active_worker = true;
        doc_a.run = SyncLaneRun::Running { token: 1 };
        doc_a.request = SyncLaneRequest::None;
        let doc_b = lane("doc-b", SyncLanePhase::Document, 2);

        let sel = select_coordinator_lane(
            &[structural.clone(), doc_a.clone(), doc_b.clone()],
            100.0,
            false,
        );
        assert!(sel.structural_pending);
        assert_eq!(sel.admitted_lane_key, None);

        doc_a.is_active_worker = false;
        doc_a.run = SyncLaneRun::Idle;
        let sel2 =
            select_coordinator_lane(&[structural.clone(), doc_a, doc_b.clone()], 100.0, false);
        assert_eq!(sel2.admitted_lane_key.as_deref(), Some("struct"));

        structural.run = SyncLaneRun::Abandoned { token: 7 };
        let sel3 = select_coordinator_lane(&[structural, doc_b], 100.0, false);
        assert!(!sel3.structural_pending);
        assert_eq!(sel3.admitted_lane_key.as_deref(), Some("doc-b"));

        let mut p_half = lane("p-half", SyncLanePhase::Document, 0);
        p_half.priority = 0.5;
        let mut p_zero = lane("p-zero", SyncLanePhase::Document, 1);
        p_zero.priority = 0.0;
        let mut p_huge = lane("p-huge", SyncLanePhase::Document, 2);
        p_huge.priority = 1e10;
        let sel4 = select_coordinator_lane(&[p_half, p_zero, p_huge], 100.0, false);
        assert_eq!(sel4.admitted_lane_key.as_deref(), Some("p-zero"));
    }

    #[test]
    fn structural_lane_blocks_document_lanes_only_when_it_may_start() {
        let mut structural = lane("struct:local_intents", SyncLanePhase::Structural, 0);
        structural.request = SyncLaneRequest::Delayed {
            not_before_at_ms: 500.0,
        };
        let doc = lane("doc:d1", SyncLanePhase::Document, 1);

        let before = select_coordinator_lane(&[structural.clone(), doc.clone()], 200.0, false);
        assert!(!before.structural_pending);
        assert!(before.has_runnable_work);
        assert_eq!(before.admitted_lane_key.as_deref(), Some("doc:d1"));

        let mut failed = structural.clone();
        failed.run = SyncLaneRun::BackingOff { token: 3 };
        failed.request = SyncLaneRequest::Queued;
        let waiting = select_coordinator_lane(&[failed, doc.clone()], 500.0, false);
        assert!(!waiting.structural_pending && waiting.has_runnable_work);
        assert_eq!(waiting.admitted_lane_key.as_deref(), Some("doc:d1"));

        let at_due = select_coordinator_lane(&[structural, doc], 500.0, false);
        assert!(at_due.structural_pending);
        assert!(at_due.has_runnable_work);
        assert_eq!(
            at_due.admitted_lane_key.as_deref(),
            Some("struct:local_intents")
        );
    }
}
