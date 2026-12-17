//! Direct Kani bounded model-checking proof harnesses for HTTP slot admission
//! and the exclusive drain lease in `tearleads-client::sync::http_slots`.

use tearleads_client::sync::http_slots::{
    BackgroundPass, EXCLUSIVE_DRAIN_LEASE_MS, ExclusiveDrainEvent, ExclusiveDrainState,
    HttpSlotClass, HttpSlotContext, HttpSlotOccupancy, HttpSlotRefusal,
    MAX_FOREGROUND_CONCURRENT_HTTP, SessionGate, admit_http_slot, drain_after_request,
    transition_exclusive_drain,
};
use tearleads_client::sync::workflow_policy::{WorkflowExecutionPolicy, admit_workflow};

/// Raw inputs of one admission decision.
#[derive(Debug, Clone, Copy)]
pub struct AdmissionInputs {
    /// Active replays, crawls, other background passes, reads, and operations
    /// that run alone.
    pub counts: [u8; 5],
    /// Whether the candidate's organization is already being reconciled.
    pub read_model_busy: bool,
    /// Drain deadline, if a lease is held.
    pub deadline_ms: Option<u64>,
    /// Selects the session standing.
    pub session_tag: u8,
    /// Clock reading.
    pub now_ms: u64,
    /// Selects the candidate's class.
    pub class_tag: u8,
    /// Whether the candidate sends the session.
    pub authenticated: bool,
}

const fn decode_class(tag: u8) -> HttpSlotClass {
    match tag % 7 {
        0 => HttpSlotClass::Background(BackgroundPass::IntentReplay),
        1 => HttpSlotClass::Background(BackgroundPass::Discovery),
        2 => HttpSlotClass::Background(BackgroundPass::Other),
        3 => HttpSlotClass::ForegroundConcurrent,
        4 => HttpSlotClass::ForegroundExclusive,
        5 => HttpSlotClass::SessionRenewal,
        _ => HttpSlotClass::Logout,
    }
}

fn decode_context(inputs: &AdmissionInputs) -> HttpSlotContext {
    let [replays, crawls, other, reads, exclusive] = inputs.counts;
    HttpSlotContext {
        occupancy: HttpSlotOccupancy {
            intent_replays: usize::from(replays),
            discoveries: usize::from(crawls),
            other_background: usize::from(other),
            foreground_concurrent: usize::from(reads),
            exclusive: usize::from(exclusive),
            read_model_busy: inputs.read_model_busy,
        },
        drain: inputs
            .deadline_ms
            .map_or(ExclusiveDrainState::Inactive, |deadline_ms| {
                ExclusiveDrainState::Draining { deadline_ms }
            }),
        session: match inputs.session_tag % 3 {
            0 => SessionGate::Usable,
            1 => SessionGate::RenewalPending,
            _ => SessionGate::SignInRequired,
        },
        now_ms: inputs.now_ms,
    }
}

/// Proves what each admitted class may run beside, and that only a sign-out
/// ignores the session, the drain, and the work in flight.
///
/// # Panics
/// Panics if an admission breaks a concurrency rule.
pub fn prove_http_slot_admission(inputs: &AdmissionInputs) {
    let context = decode_context(inputs);
    let class = decode_class(inputs.class_tag);
    let occupancy = context.occupancy;
    let [replays, crawls, other, reads, exclusive] = inputs.counts;
    let in_flight = replays | crawls | other | reads | exclusive;
    let admission = admit_http_slot(&context, class, inputs.authenticated);
    if admission.is_err() {
        assert_ne!(class, HttpSlotClass::Logout);
        return;
    }
    match class {
        HttpSlotClass::Logout => {}
        HttpSlotClass::ForegroundExclusive => assert_eq!(in_flight, 0),
        HttpSlotClass::SessionRenewal => {
            assert_eq!(in_flight, 0);
            assert_eq!(context.session, SessionGate::RenewalPending);
        }
        HttpSlotClass::Background(pass) => {
            assert_eq!(context.session, SessionGate::Usable);
            let beside_replay = pass == BackgroundPass::Discovery
                && occupancy.intent_replays == 1
                && occupancy.discoveries == 0
                && occupancy.other_background == 0;
            assert!(!occupancy.has_background() || beside_replay);
        }
        HttpSlotClass::ForegroundConcurrent => {
            assert!(occupancy.foreground_concurrent < MAX_FOREGROUND_CONCURRENT_HTTP);
        }
    }
    if matches!(
        class,
        HttpSlotClass::Background(_) | HttpSlotClass::ForegroundConcurrent
    ) {
        assert_eq!(occupancy.exclusive, 0);
        assert!(!occupancy.read_model_busy);
        assert!(!context.drain.holds(context.now_ms));
    }
    if inputs.authenticated && context.session == SessionGate::RenewalPending {
        assert!(matches!(
            class,
            HttpSlotClass::SessionRenewal | HttpSlotClass::Logout
        ));
    }
}

/// Proves a foreground read's admission ignores background occupancy.
///
/// # Panics
/// Panics if removing the background passes changes the decision.
pub fn prove_foreground_ignores_background(inputs: &AdmissionInputs) {
    let context = decode_context(inputs);
    let mut without_background = context;
    without_background.occupancy.intent_replays = 0;
    without_background.occupancy.discoveries = 0;
    without_background.occupancy.other_background = 0;
    let class = HttpSlotClass::ForegroundConcurrent;
    assert_eq!(
        admit_http_slot(&context, class, inputs.authenticated),
        admit_http_slot(&without_background, class, inputs.authenticated)
    );
}

/// Proves what a workflow policy promises: local work and a sign-out never wait, a
/// read waits only for its request, a replay runs alone, and work before sign-in
/// never waits for a session.
///
/// # Panics
/// Panics if an admission breaks a policy.
pub fn prove_workflow_policy(inputs: &AdmissionInputs, sends_request: bool) {
    let context = decode_context(inputs);
    let requires_session = inputs.authenticated;
    let idle = context.occupancy.is_idle();
    let local = WorkflowExecutionPolicy::LocalOnly;
    let sign_out = WorkflowExecutionPolicy::PreemptAll;
    assert_eq!(admit_workflow(&context, local, sends_request), Ok(()));
    assert_eq!(admit_workflow(&context, sign_out, sends_request), Ok(()));

    let read = WorkflowExecutionPolicy::ForegroundConcurrent {
        requires_session,
        stores_rows: inputs.read_model_busy,
    };
    assert_eq!(admit_workflow(&context, read, false), Ok(()));
    assert_eq!(
        admit_workflow(&context, read, true),
        admit_http_slot(
            &context,
            HttpSlotClass::ForegroundConcurrent,
            requires_session
        )
    );

    let exclusive = WorkflowExecutionPolicy::ForegroundExclusive { requires_session };
    if admit_workflow(&context, exclusive, sends_request).is_ok() {
        assert!(idle);
    }
    if !requires_session {
        for policy in [read, exclusive] {
            assert_ne!(
                admit_workflow(&context, policy, sends_request),
                Err(HttpSlotRefusal::Session)
            );
        }
    }
}

/// Proves the drain lease starts only when work in flight refuses an exclusive
/// workflow, never outlasts one lease length, and ends when it should.
///
/// # Panics
/// Panics if another request starts or extends a lease, or one fails to end.
pub fn prove_exclusive_drain_lease(inputs: &AdmissionInputs, later_ms: u64) {
    let context = decode_context(inputs);
    let class = decode_class(inputs.class_tag);
    let admission = admit_http_slot(&context, class, inputs.authenticated);
    let next = drain_after_request(&context, class, admission);

    let refused_by_work = class == HttpSlotClass::ForegroundExclusive
        && admission == Err(HttpSlotRefusal::WorkInFlight);
    if refused_by_work {
        let deadline = context.now_ms.saturating_add(EXCLUSIVE_DRAIN_LEASE_MS);
        assert_eq!(next.deadline_ms(), Some(deadline));
    } else if next != ExclusiveDrainState::Inactive {
        assert_eq!(next, context.drain);
        assert!(next.holds(context.now_ms));
    }
    if class == HttpSlotClass::Logout
        || (class == HttpSlotClass::ForegroundExclusive && admission.is_ok())
    {
        assert_eq!(next, ExclusiveDrainState::Inactive);
    }

    if next.holds(later_ms) {
        let deadline = next.deadline_ms().unwrap_or(0);
        assert!(later_ms < deadline);
        assert!(deadline - later_ms <= EXCLUSIVE_DRAIN_LEASE_MS);
    } else {
        assert_eq!(
            transition_exclusive_drain(next, ExclusiveDrainEvent::Elapsed { now_ms: later_ms }),
            ExclusiveDrainState::Inactive
        );
    }
    assert_eq!(
        transition_exclusive_drain(next, ExclusiveDrainEvent::Ended),
        ExclusiveDrainState::Inactive
    );
}

#[cfg(kani)]
mod kani_harnesses {
    use super::*;

    fn any_inputs() -> AdmissionInputs {
        AdmissionInputs {
            counts: kani::any(),
            read_model_busy: kani::any(),
            deadline_ms: kani::any(),
            session_tag: kani::any(),
            now_ms: kani::any(),
            class_tag: kani::any(),
            authenticated: kani::any(),
        }
    }

    #[kani::proof]
    #[kani::unwind(4)]
    fn kani_http_slot_admission() {
        prove_http_slot_admission(&any_inputs());
    }

    #[kani::proof]
    #[kani::unwind(4)]
    fn kani_foreground_ignores_background() {
        prove_foreground_ignores_background(&any_inputs());
    }

    #[kani::proof]
    #[kani::unwind(4)]
    fn kani_workflow_policy() {
        prove_workflow_policy(&any_inputs(), kani::any());
    }

    #[kani::proof]
    #[kani::unwind(4)]
    fn kani_exclusive_drain_lease() {
        prove_exclusive_drain_lease(&any_inputs(), kani::any());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    type RawInputs = ([u8; 5], bool, Option<u64>, u8, u64, u8, bool);

    /// Keeps the counts and clock readings close enough together for random
    /// inputs to reach every rule.
    const fn narrow(raw: &RawInputs) -> AdmissionInputs {
        let (counts, read_model_busy, deadline_ms, session_tag, now_ms, class_tag, authenticated) =
            *raw;
        AdmissionInputs {
            counts: [
                counts[0] % 3,
                counts[1] % 3,
                counts[2] % 2,
                counts[3] % 6,
                counts[4] % 2,
            ],
            read_model_busy,
            deadline_ms: match deadline_ms {
                Some(deadline_ms) => Some(deadline_ms % 8_000),
                None => None,
            },
            session_tag,
            now_ms: now_ms % 8_000,
            class_tag,
            authenticated,
        }
    }

    #[test]
    fn kani_predicate_http_slot_admission() {
        bolero::check!()
            .with_type::<RawInputs>()
            .for_each(|raw| prove_http_slot_admission(&narrow(raw)));
    }

    #[test]
    fn kani_predicate_foreground_ignores_background() {
        bolero::check!()
            .with_type::<RawInputs>()
            .for_each(|raw| prove_foreground_ignores_background(&narrow(raw)));
    }

    #[test]
    fn kani_predicate_workflow_policy() {
        bolero::check!()
            .with_type::<(RawInputs, bool)>()
            .for_each(|(raw, sends_request)| prove_workflow_policy(&narrow(raw), *sends_request));
    }

    #[test]
    fn kani_predicate_exclusive_drain_lease() {
        bolero::check!()
            .with_type::<(RawInputs, u64)>()
            .for_each(|(raw, later)| prove_exclusive_drain_lease(&narrow(raw), later % 16_000));
    }
}
