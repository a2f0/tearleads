//! Direct Kani bounded model-checking proof harnesses for Sans-I/O settlement
//! and reconciliation state machines in `tearleads-client::sync`:
//! - `settlement::settle_outgoing_pass_and_decide_rearm`
//! - `reconciliation::transition_shared_refresh`
//! - `reconciliation::transition_unacknowledged_catch_up`
//! - `reconciliation::transition_owed_discovery_resume`

use tearleads_client::sync::reconciliation::{
    OwedDiscoveryResumeEvent, OwedDiscoveryResumeState, SharedRefreshEvent, SharedRefreshState,
    UnacknowledgedCatchUpEffect, UnacknowledgedCatchUpEvent, UnacknowledgedCatchUpState,
    transition_owed_discovery_resume, transition_shared_refresh,
    transition_unacknowledged_catch_up,
};
use tearleads_client::sync::settlement::{
    MAX_CONSECUTIVE_REKEY_ONLY_PASSES, OutgoingSettlementPass,
    settle_outgoing_pass_and_decide_rearm,
};

/// Proves bounded re-arm termination, exhaustion halt, zero-progress anti-spin,
/// and counter saturation for `settle_outgoing_pass_and_decide_rearm`.
///
/// # Panics
/// Panics if bounded re-arm or counter invariants are violated.
pub fn prove_settlement_bounded_rearm_and_exhaustion(
    rekey_only_pass_count: u32,
    exhausted_pending_update_count: u32,
    outgoing_update_count: u32,
    rekeyed_update_count: u32,
    settled_update_count: u32,
) {
    let pass = OutgoingSettlementPass {
        exhausted_pending_update_count,
        outgoing_update_count,
        rekeyed_update_count,
        settled_update_count,
    };
    let decision = settle_outgoing_pass_and_decide_rearm(rekey_only_pass_count, pass);

    if exhausted_pending_update_count > 0 {
        assert!(!decision.should_rearm);
        assert_eq!(decision.next_rekey_only_pass_count, 0);
        return;
    }

    let rekey_only = rekeyed_update_count > 0 && settled_update_count == 0;
    if rekey_only {
        assert_eq!(
            decision.next_rekey_only_pass_count,
            rekey_only_pass_count.saturating_add(1)
        );
        assert_eq!(
            decision.should_rearm,
            rekey_only_pass_count < MAX_CONSECUTIVE_REKEY_ONLY_PASSES
        );
    } else {
        assert_eq!(decision.next_rekey_only_pass_count, 0);
        assert_eq!(
            decision.should_rearm,
            settled_update_count > 0 && outgoing_update_count > settled_update_count
        );
    }
}

fn decode_shared_refresh_state(tag: u8, waiters: u32) -> SharedRefreshState {
    match tag % 4 {
        0 => SharedRefreshState::Queued { waiters },
        1 => SharedRefreshState::Running { waiters },
        2 => SharedRefreshState::Stopping,
        _ => SharedRefreshState::Settled,
    }
}

fn decode_shared_refresh_event(tag: u8) -> SharedRefreshEvent {
    match tag % 4 {
        0 => SharedRefreshEvent::Joined,
        1 => SharedRefreshEvent::Withdrew,
        2 => SharedRefreshEvent::Started,
        _ => SharedRefreshEvent::Settled,
    }
}

/// Proves absorbing `Settled`, non-restarting `Stopping`, and underflow/overflow
/// safety for `transition_shared_refresh`.
///
/// # Panics
/// Panics if `transition_shared_refresh` violates its transition table.
pub fn prove_shared_refresh_transitions(state_tag: u8, waiters: u32, event_tag: u8) {
    let state = decode_shared_refresh_state(state_tag, waiters);
    let event = decode_shared_refresh_event(event_tag);
    let next = transition_shared_refresh(state, event);

    if state == SharedRefreshState::Settled {
        assert_eq!(next, SharedRefreshState::Settled);
    }
    if state == SharedRefreshState::Stopping {
        assert!(matches!(
            next,
            SharedRefreshState::Stopping | SharedRefreshState::Settled
        ));
    }
    if event == SharedRefreshEvent::Settled {
        assert_eq!(next, SharedRefreshState::Settled);
    }
    if let (SharedRefreshState::Queued { waiters: w }, SharedRefreshEvent::Started) = (state, event)
    {
        assert_eq!(next, SharedRefreshState::Running { waiters: w });
    }
    if event == SharedRefreshEvent::Withdrew {
        match state {
            SharedRefreshState::Queued { waiters: w } if w <= 1 => {
                assert_eq!(next, SharedRefreshState::Stopping);
            }
            SharedRefreshState::Queued { waiters: w } => {
                assert_eq!(next, SharedRefreshState::Queued { waiters: w - 1 });
            }
            SharedRefreshState::Running { waiters: w } if w <= 1 => {
                assert_eq!(next, SharedRefreshState::Stopping);
            }
            SharedRefreshState::Running { waiters: w } => {
                assert_eq!(next, SharedRefreshState::Running { waiters: w - 1 });
            }
            SharedRefreshState::Stopping | SharedRefreshState::Settled => {
                assert_eq!(next, state);
            }
        }
    }
}

fn decode_unack_state(tag: u8, run_id: u64) -> UnacknowledgedCatchUpState {
    match tag % 4 {
        0 => UnacknowledgedCatchUpState::Stopped,
        1 => UnacknowledgedCatchUpState::Idle,
        2 => UnacknowledgedCatchUpState::Scheduled,
        _ => UnacknowledgedCatchUpState::Running { run_id },
    }
}

fn decode_unack_event(tag: u8, eligible: bool, run_id: u64) -> UnacknowledgedCatchUpEvent {
    match tag % 6 {
        0 => UnacknowledgedCatchUpEvent::Start { eligible },
        1 => UnacknowledgedCatchUpEvent::Evaluate { eligible },
        2 => UnacknowledgedCatchUpEvent::SweepStarted { run_id },
        3 => UnacknowledgedCatchUpEvent::TimerFired { eligible, run_id },
        4 => UnacknowledgedCatchUpEvent::SweepSettled { eligible, run_id },
        _ => UnacknowledgedCatchUpEvent::Stop,
    }
}

/// Proves timer cancellation safety, stopped isolation, and stale `run_id`
/// rejection for `transition_unacknowledged_catch_up`.
///
/// # Panics
/// Panics if timer effects, stopped isolation, or `run_id` guards are violated.
pub fn prove_unacknowledged_catch_up_transitions(
    state_tag: u8,
    active_run_id: u64,
    event_tag: u8,
    eligible: bool,
    event_run_id: u64,
) {
    let state = decode_unack_state(state_tag, active_run_id);
    let event = decode_unack_event(event_tag, eligible, event_run_id);
    let (next, effect) = transition_unacknowledged_catch_up(state, event);

    if event == UnacknowledgedCatchUpEvent::Stop {
        assert_eq!(next, UnacknowledgedCatchUpState::Stopped);
        let expected_effect = if state == UnacknowledgedCatchUpState::Scheduled {
            UnacknowledgedCatchUpEffect::Cancel
        } else {
            UnacknowledgedCatchUpEffect::None
        };
        assert_eq!(effect, expected_effect);
        return;
    }

    if state == UnacknowledgedCatchUpState::Stopped
        && !matches!(event, UnacknowledgedCatchUpEvent::Start { .. })
    {
        assert_eq!(next, UnacknowledgedCatchUpState::Stopped);
        assert_eq!(effect, UnacknowledgedCatchUpEffect::None);
    }

    if effect == UnacknowledgedCatchUpEffect::Schedule {
        assert_eq!(next, UnacknowledgedCatchUpState::Scheduled);
    }
    if effect == UnacknowledgedCatchUpEffect::Run {
        assert_eq!(state, UnacknowledgedCatchUpState::Scheduled);
        assert_eq!(
            next,
            UnacknowledgedCatchUpState::Running {
                run_id: event_run_id
            }
        );
        assert!(eligible);
    }
    if state == UnacknowledgedCatchUpState::Scheduled
        && next != UnacknowledgedCatchUpState::Scheduled
        && !matches!(event, UnacknowledgedCatchUpEvent::TimerFired { .. })
    {
        assert_eq!(effect, UnacknowledgedCatchUpEffect::Cancel);
    }
    if let (
        UnacknowledgedCatchUpState::Running { run_id: active },
        UnacknowledgedCatchUpEvent::SweepSettled { run_id, .. },
    ) = (state, event)
        && active != run_id
    {
        assert_eq!(next, state);
        assert_eq!(effect, UnacknowledgedCatchUpEffect::None);
    }
}

/// Proves single-fire resume, same-attempt wait latching, and reset safety for
/// `transition_owed_discovery_resume`.
///
/// # Panics
/// Panics if resume fires twice, ignores a pending attempt match, or fails to
/// reset cleanly.
pub fn prove_owed_discovery_resume_transitions(
    state_tag: u8,
    awaited_attempt: u64,
    event_tag: u8,
    acknowledged: bool,
    has_pending: bool,
    pending_attempt: u64,
) {
    let state = match state_tag % 3 {
        0 => OwedDiscoveryResumeState::AwaitingHydration,
        1 => OwedDiscoveryResumeState::AwaitingAcknowledgement {
            attempt: awaited_attempt,
        },
        _ => OwedDiscoveryResumeState::Done,
    };
    let pending = has_pending.then_some(pending_attempt);
    let event = match event_tag % 3 {
        0 => OwedDiscoveryResumeEvent::Hydrated {
            acknowledged,
            pending_connect_attempt: pending,
        },
        1 => OwedDiscoveryResumeEvent::Runtime {
            acknowledged,
            pending_connect_attempt: pending,
        },
        _ => OwedDiscoveryResumeEvent::Reset,
    };

    let (next, resume) = transition_owed_discovery_resume(state, event);

    if event == OwedDiscoveryResumeEvent::Reset {
        assert_eq!(next, OwedDiscoveryResumeState::AwaitingHydration);
        assert!(!resume);
        return;
    }
    if state == OwedDiscoveryResumeState::Done {
        assert_eq!(next, OwedDiscoveryResumeState::Done);
        assert!(!resume);
    }
    if resume {
        assert_eq!(next, OwedDiscoveryResumeState::Done);
        assert!(!acknowledged);
    }
    if let (
        OwedDiscoveryResumeState::AwaitingAcknowledgement { attempt },
        OwedDiscoveryResumeEvent::Runtime {
            pending_connect_attempt: Some(pending_id),
            ..
        },
    ) = (state, event)
        && pending_id == attempt
    {
        assert_eq!(next, state);
        assert!(!resume);
    }
}

#[cfg(kani)]
mod kani_harnesses {
    use super::*;

    #[kani::proof]
    #[kani::unwind(4)]
    fn kani_settlement_bounded_rearm_and_exhaustion() {
        prove_settlement_bounded_rearm_and_exhaustion(
            kani::any(),
            kani::any(),
            kani::any(),
            kani::any(),
            kani::any(),
        );
    }

    #[kani::proof]
    #[kani::unwind(4)]
    fn kani_shared_refresh_transitions() {
        prove_shared_refresh_transitions(kani::any(), kani::any(), kani::any());
    }

    #[kani::proof]
    #[kani::unwind(4)]
    fn kani_unacknowledged_catch_up_transitions() {
        prove_unacknowledged_catch_up_transitions(
            kani::any(),
            kani::any(),
            kani::any(),
            kani::any(),
            kani::any(),
        );
    }

    #[kani::proof]
    #[kani::unwind(4)]
    fn kani_owed_discovery_resume_transitions() {
        prove_owed_discovery_resume_transitions(
            kani::any(),
            kani::any(),
            kani::any(),
            kani::any(),
            kani::any(),
            kani::any(),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kani_predicate_settlement_bounded_rearm_and_exhaustion() {
        bolero::check!()
            .with_type::<(u32, u32, u32, u32, u32)>()
            .for_each(|(c, ex, out, rk, st)| {
                prove_settlement_bounded_rearm_and_exhaustion(*c, *ex, *out, *rk, *st);
            });
    }

    #[test]
    fn kani_predicate_shared_refresh_transitions() {
        bolero::check!()
            .with_type::<(u8, u32, u8)>()
            .for_each(|(s, w, e)| prove_shared_refresh_transitions(*s, *w, *e));
    }

    #[test]
    fn kani_predicate_unacknowledged_catch_up_transitions() {
        bolero::check!()
            .with_type::<(u8, u64, u8, bool, u64)>()
            .for_each(|(s, a, e, elig, r)| {
                prove_unacknowledged_catch_up_transitions(*s, *a, *e, *elig, *r);
            });
    }

    #[test]
    fn kani_predicate_owed_discovery_resume_transitions() {
        bolero::check!()
            .with_type::<(u8, u64, u8, bool, bool, u64)>()
            .for_each(|(s, aw, e, ack, hp, pa)| {
                prove_owed_discovery_resume_transitions(*s, *aw, *e, *ack, *hp, *pa);
            });
    }
}
