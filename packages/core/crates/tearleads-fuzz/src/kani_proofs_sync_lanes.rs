//! Direct Kani bounded model-checking proof harnesses for sync lane ownership,
//! request scheduling, and fail-closed organization sync pause reads in
//! `tearleads-client::sync`:
//! - `lane::transition_sync_lane_run`
//! - `lane::transition_sync_lane_request`
//! - `pauses::transition_org_sync_pause_read`

use tearleads_client::sync::catchup::{
    CatchUpPhase, CatchUpPhaseEvent, listed_entry_matches_catch_up_guard, transition_catch_up_phase,
};
use tearleads_client::sync::lane::{
    SyncLaneRequest, SyncLaneRequestEvent, SyncLaneRun, SyncLaneRunEvent, owns_live_run,
    transition_sync_lane_request, transition_sync_lane_run,
};
use tearleads_client::sync::pauses::{
    OrganizationSyncPauseRead, OrganizationSyncPauseReadEvent, organization_sync_pauses_unreadable,
    transition_org_sync_pause_read,
};

/// Proves single-owner token guards, watchdog abandonment ownership retention,
/// and backoff lifecycle invariants for `transition_sync_lane_run`.
///
/// # Panics
/// Panics if a stale token mutates a live run or a non-idle lane is preempted.
pub fn prove_sync_lane_run_transitions(
    run_tag: u8,
    owner_token: u64,
    run_event_tag: u8,
    event_token: u64,
) {
    let run = match run_tag % 4 {
        0 => SyncLaneRun::Idle,
        1 => SyncLaneRun::Running { token: owner_token },
        2 => SyncLaneRun::Abandoned { token: owner_token },
        _ => SyncLaneRun::BackingOff { token: owner_token },
    };
    let run_event = match run_event_tag % 5 {
        0 => SyncLaneRunEvent::Start { token: event_token },
        1 => SyncLaneRunEvent::Settle { token: event_token },
        2 => SyncLaneRunEvent::TimeOut { token: event_token },
        3 => SyncLaneRunEvent::BackOff { token: event_token },
        _ => SyncLaneRunEvent::BackoffExpire { token: event_token },
    };
    let next_run = transition_sync_lane_run(run, run_event);

    match run_event {
        SyncLaneRunEvent::Start { token } => {
            if run == SyncLaneRun::Idle {
                assert_eq!(next_run, SyncLaneRun::Running { token });
            } else {
                assert_eq!(next_run, run);
            }
        }
        SyncLaneRunEvent::Settle { token } => {
            if owns_live_run(run) && token == owner_token {
                assert_eq!(next_run, SyncLaneRun::Idle);
            } else {
                assert_eq!(next_run, run);
            }
        }
        SyncLaneRunEvent::TimeOut { token } => {
            if run == (SyncLaneRun::Running { token }) {
                assert_eq!(next_run, SyncLaneRun::Abandoned { token });
                assert!(owns_live_run(next_run));
            } else {
                assert_eq!(next_run, run);
            }
        }
        SyncLaneRunEvent::BackOff { token } => {
            if run == SyncLaneRun::Idle {
                assert_eq!(next_run, SyncLaneRun::BackingOff { token });
            } else {
                assert_eq!(next_run, run);
            }
        }
        SyncLaneRunEvent::BackoffExpire { token } => {
            if run == (SyncLaneRun::BackingOff { token }) {
                assert_eq!(next_run, SyncLaneRun::Idle);
            } else {
                assert_eq!(next_run, run);
            }
        }
    }
}

/// Proves deadline monotonicity (never delays an already-queued or earlier
/// delayed pass) and exact timer-tag matching for `transition_sync_lane_request`.
///
/// # Panics
/// Panics if a delayed request postpones an earlier deadline or a stale timer
/// wakes a rescheduled delay.
pub fn prove_sync_lane_request_transitions(
    req_tag: u8,
    existing_ms: u32,
    req_event_tag: u8,
    event_ms: u32,
) {
    let existing_f = f64::from(existing_ms);
    let event_f = f64::from(event_ms);
    let req = match req_tag % 3 {
        0 => SyncLaneRequest::None,
        1 => SyncLaneRequest::Queued,
        _ => SyncLaneRequest::Delayed {
            not_before_at_ms: existing_f,
        },
    };
    let req_event = match req_event_tag % 4 {
        0 => SyncLaneRequestEvent::Request,
        1 => SyncLaneRequestEvent::RequestAfter {
            not_before_at_ms: event_f,
        },
        2 => SyncLaneRequestEvent::DelayElapse {
            not_before_at_ms: event_f,
        },
        _ => SyncLaneRequestEvent::Clear,
    };
    let next_req = transition_sync_lane_request(req, req_event);

    match req_event {
        SyncLaneRequestEvent::Request => assert_eq!(next_req, SyncLaneRequest::Queued),
        SyncLaneRequestEvent::Clear => assert_eq!(next_req, SyncLaneRequest::None),
        SyncLaneRequestEvent::RequestAfter { .. } => match req {
            SyncLaneRequest::Queued => assert_eq!(next_req, SyncLaneRequest::Queued),
            SyncLaneRequest::None => {
                assert_eq!(
                    next_req,
                    SyncLaneRequest::Delayed {
                        not_before_at_ms: event_f
                    }
                );
            }
            SyncLaneRequest::Delayed { .. } => {
                let earliest = existing_ms.min(event_ms);
                assert_eq!(
                    next_req,
                    SyncLaneRequest::Delayed {
                        not_before_at_ms: f64::from(earliest)
                    }
                );
            }
        },
        SyncLaneRequestEvent::DelayElapse { .. } => {
            if matches!(req, SyncLaneRequest::Delayed { .. }) && existing_ms == event_ms {
                assert_eq!(next_req, SyncLaneRequest::Queued);
            } else {
                assert_eq!(next_req, req);
            }
        }
    }
}

fn decode_pause_read_state(tag: u8) -> OrganizationSyncPauseRead {
    match tag % 5 {
        0 => OrganizationSyncPauseRead::Unread,
        1 => OrganizationSyncPauseRead::Reading {
            after_failure: false,
        },
        2 => OrganizationSyncPauseRead::Reading {
            after_failure: true,
        },
        3 => OrganizationSyncPauseRead::Failed,
        _ => OrganizationSyncPauseRead::Read,
    }
}

fn decode_pause_read_event(tag: u8) -> OrganizationSyncPauseReadEvent {
    match tag % 3 {
        0 => OrganizationSyncPauseReadEvent::Start,
        1 => OrganizationSyncPauseReadEvent::Succeed,
        _ => OrganizationSyncPauseReadEvent::Fail,
    }
}

/// Proves the fail-closed invariant for `transition_org_sync_pause_read`: once
/// unreadable (`Failed` or retrying after failure), only a successful read
/// clears `organization_sync_pauses_unreadable`, and `Read` stays absorbing.
///
/// # Panics
/// Panics if a retry after failure drops the fail-closed hold or `Read` leaves
/// its absorbing state.
pub fn prove_org_sync_pause_read_fail_closed(state_tag: u8, event1_tag: u8, event2_tag: u8) {
    let s0 = decode_pause_read_state(state_tag);
    let e1 = decode_pause_read_event(event1_tag);
    let e2 = decode_pause_read_event(event2_tag);

    let s1 = transition_org_sync_pause_read(s0, e1);
    if s0 == OrganizationSyncPauseRead::Read {
        assert_eq!(s1, OrganizationSyncPauseRead::Read);
        assert!(!organization_sync_pauses_unreadable(s1));
    }
    if s0 == OrganizationSyncPauseRead::Failed && e1 == OrganizationSyncPauseReadEvent::Start {
        assert_eq!(
            s1,
            OrganizationSyncPauseRead::Reading {
                after_failure: true
            }
        );
        assert!(organization_sync_pauses_unreadable(s1));
    }
    if organization_sync_pauses_unreadable(s0) && !organization_sync_pauses_unreadable(s1) {
        assert_eq!(
            s0,
            OrganizationSyncPauseRead::Reading {
                after_failure: true
            }
        );
        assert_eq!(e1, OrganizationSyncPauseReadEvent::Succeed);
        assert_eq!(s1, OrganizationSyncPauseRead::Read);
    }

    let s2 = transition_org_sync_pause_read(s1, e2);
    if organization_sync_pauses_unreadable(s1) && !organization_sync_pauses_unreadable(s2) {
        assert_eq!(
            s1,
            OrganizationSyncPauseRead::Reading {
                after_failure: true
            }
        );
        assert_eq!(e2, OrganizationSyncPauseReadEvent::Succeed);
        assert_eq!(s2, OrganizationSyncPauseRead::Read);
    }
}

/// Proves catch-up wait-phase transitions (`transition_catch_up_phase`) and
/// container vouching guards (`listed_entry_matches_catch_up_guard`) enforce
/// exact `(wait_id, acknowledgements, pending_generation)` matching.
///
/// # Panics
/// Panics if a mismatched wait/ack/generation tuple is accepted or a valid
/// lifecycle transition fails.
pub fn prove_catchup_phase_and_vouching_guards(
    wait_id: u64,
    next_wait_id: u64,
    probe_wait: u64,
    probe_ack: u64,
    probe_gen: u64,
) {
    let (p1, c1) = transition_catch_up_phase(
        CatchUpPhase::Idle,
        CatchUpPhaseEvent::Acknowledged { wait_id },
    );
    assert!(c1);
    assert_eq!(
        p1,
        CatchUpPhase::AwaitingCrawl {
            wait_id,
            acknowledgements: 1,
        }
    );

    let (p2, c2) = transition_catch_up_phase(
        p1,
        CatchUpPhaseEvent::Acknowledged {
            wait_id: next_wait_id,
        },
    );
    assert!(c2);
    assert_eq!(
        p2,
        CatchUpPhase::AwaitingCrawl {
            wait_id,
            acknowledgements: 2,
        }
    );

    let allowed =
        listed_entry_matches_catch_up_guard(wait_id, 2, 1, probe_wait, probe_ack, probe_gen);
    assert_eq!(
        allowed,
        probe_wait == wait_id && probe_ack == 2 && probe_gen == 1
    );

    let (p3, settled) = transition_catch_up_phase(
        p2,
        CatchUpPhaseEvent::CrawlSettled {
            wait_id: probe_wait,
        },
    );
    assert_eq!(settled, probe_wait == wait_id);
    if probe_wait == wait_id {
        assert_eq!(
            p3,
            CatchUpPhase::AwaitingTurn {
                wait_id,
                acknowledgements: 2,
            }
        );
        let (p4, overdue) =
            transition_catch_up_phase(p3, CatchUpPhaseEvent::TurnOverdue { wait_id });
        assert!(overdue);
        assert_eq!(
            p4,
            CatchUpPhase::Overdue {
                wait_id,
                acknowledgements: 2,
            }
        );
        let (p5, taken) =
            transition_catch_up_phase(p4, CatchUpPhaseEvent::TurnTaken { wait_id: probe_ack });
        assert_eq!(taken, probe_ack == wait_id);
        assert_eq!(p5 == CatchUpPhase::Idle, probe_ack == wait_id);
    }
}

#[cfg(kani)]
mod kani_harnesses {
    use super::*;

    #[kani::proof]
    #[kani::unwind(4)]
    fn kani_catchup_phase_and_vouching_guards() {
        prove_catchup_phase_and_vouching_guards(
            kani::any(),
            kani::any(),
            kani::any(),
            kani::any(),
            kani::any(),
        );
    }

    #[kani::proof]
    #[kani::unwind(4)]
    fn kani_sync_lane_run_transitions() {
        prove_sync_lane_run_transitions(kani::any(), kani::any(), kani::any(), kani::any());
    }

    #[kani::proof]
    #[kani::unwind(4)]
    fn kani_sync_lane_request_transitions() {
        prove_sync_lane_request_transitions(kani::any(), kani::any(), kani::any(), kani::any());
    }

    #[kani::proof]
    #[kani::unwind(4)]
    fn kani_org_sync_pause_read_fail_closed() {
        prove_org_sync_pause_read_fail_closed(kani::any(), kani::any(), kani::any());
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use tearleads_client::sync::catchup::{CatchUpEvent, CatchUpState, transition_catch_up};

    use super::*;

    #[test]
    fn kani_predicate_catchup_phase_and_vouching_guards() {
        bolero::check!()
            .with_type::<(u64, u64, u64, u64, u64)>()
            .for_each(|(w, nw, pw, pa, pg)| {
                prove_catchup_phase_and_vouching_guards(*w, *nw, *pw, *pa, *pg);

                let (s1, c1) = transition_catch_up(
                    &CatchUpState::Idle,
                    &CatchUpEvent::Acknowledged { wait_id: *w },
                );
                assert!(c1);
                let (s2, c2) = transition_catch_up(
                    &s1,
                    &CatchUpEvent::PendingDiscovery {
                        container_id: "c1".to_owned(),
                    },
                );
                assert!(c2);
                let mut gens = BTreeMap::new();
                if *pg > 0 {
                    gens.insert("c1".to_owned(), *pg);
                }
                let (s3, changed3) = transition_catch_up(
                    &s2,
                    &CatchUpEvent::Listed {
                        wait_id: *pw,
                        acknowledgements: *pa,
                        container_ids: vec!["c1".to_owned()],
                        pending_generations: gens,
                    },
                );
                let exact = *pw == *w && *pa == 1 && *pg == 1;
                assert_eq!(changed3, exact);
                assert!(matches!(
                    s3,
                    CatchUpState::AwaitingCrawl(p)
                        if p.listings.listed_since_container_ids.contains("c1") == exact
                ));
            });
    }

    #[test]
    fn kani_predicate_sync_lane_run_transitions() {
        bolero::check!()
            .with_type::<(u8, u64, u8, u64)>()
            .for_each(|(rt, ot, ret, et)| {
                prove_sync_lane_run_transitions(*rt, *ot, *ret, *et);
            });
    }

    #[test]
    fn kani_predicate_sync_lane_request_transitions() {
        bolero::check!()
            .with_type::<(u8, u32, u8, u32)>()
            .for_each(|(qt, em, qet, evm)| {
                prove_sync_lane_request_transitions(*qt, *em, *qet, *evm);
            });
    }

    #[test]
    fn kani_predicate_org_sync_pause_read_fail_closed() {
        for s in 0..5 {
            for e1 in 0..3 {
                for e2 in 0..3 {
                    prove_org_sync_pause_read_fail_closed(s, e1, e2);
                }
            }
        }
        bolero::check!()
            .with_type::<(u8, u8, u8)>()
            .for_each(|(s, e1, e2)| prove_org_sync_pause_read_fail_closed(*s, *e1, *e2));
    }
}
