//! HTTP slot admission and the exclusive drain lease.
//!
//! Decides which sync HTTP operations may be in flight together: one
//! background pass (or a local-intent replay beside one discovery crawl), a
//! bounded pool of foreground reads that runs beside it, and foreground
//! workflows and session renewals that run alone. An exclusive workflow that
//! finds work in flight takes a short drain lease, which holds new work back
//! until the workflow gets its turn or its caller stops asking.
//!
//! Aligned with `formal/tla/document-sync/SyncHttpSlotConcurrency.tla` and
//! `formal/lean/Tearleads/Sync/HttpSlotAdmission.lean`.

/// Most foreground reads in flight at once.
pub const MAX_FOREGROUND_CONCURRENT_HTTP: usize = 4;

/// How long one refused exclusive attempt holds new work back. Callers try
/// again many times per lease, and each refusal renews it.
pub const EXCLUSIVE_DRAIN_LEASE_MS: u64 = 2_000;

/// Background passes, told apart by what may overlap.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BackgroundPass {
    /// Local-intent replay, which one discovery crawl may overlap.
    IntentReplay,
    /// Container or document listing crawl.
    Discovery,
    /// Any other background pass.
    Other,
}

/// Concurrency class of one HTTP operation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HttpSlotClass {
    /// Background sync.
    Background(BackgroundPass),
    /// Foreground read that tolerates other work between its steps.
    ForegroundConcurrent,
    /// Foreground workflow that must run alone.
    ForegroundExclusive,
    /// The engine's own sign-in after the server refused its session.
    SessionRenewal,
    /// Sign-out, which cancels whatever else is in flight.
    Logout,
}

/// One HTTP operation as slot admission sees it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HttpSlotUse<'a> {
    /// Concurrency class.
    pub class: HttpSlotClass,
    /// Key of the read model the operation reconciles, if any: its organization,
    /// or the host's key for a list that is read the same way.
    pub read_model_organization: Option<&'a str>,
}

/// Operations in flight, counted for one admission decision.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct HttpSlotOccupancy {
    /// Local-intent replays.
    pub intent_replays: usize,
    /// Discovery crawls.
    pub discoveries: usize,
    /// Other background passes.
    pub other_background: usize,
    /// Foreground reads.
    pub foreground_concurrent: usize,
    /// Operations that run alone: exclusive workflows, renewals, and sign-outs.
    pub exclusive: usize,
    /// Whether an operation already reconciles the candidate's organization.
    pub read_model_busy: bool,
}

/// Whether the installed session can carry new requests.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionGate {
    /// Sync may use the session.
    Usable,
    /// The server refused the session, and its renewal is due or in flight.
    RenewalPending,
    /// The engine cannot renew the session, so background sync stays stopped.
    SignInRequired,
}

/// Why an operation may not start now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HttpSlotRefusal {
    /// The session cannot carry the operation, or needs no renewal.
    Session,
    /// An operation that runs alone is in flight.
    ExclusiveInFlight,
    /// The candidate runs alone, and other work is in flight.
    WorkInFlight,
    /// New work is held back for a waiting exclusive workflow.
    Draining,
    /// The background slot is taken.
    BackgroundBusy,
    /// The foreground pool is full.
    ForegroundPoolFull,
    /// The organization's read model is already being reconciled.
    ReadModelBusy,
}

/// Lease held for an exclusive workflow that found work in flight.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ExclusiveDrainState {
    /// Nothing is held back.
    #[default]
    Inactive,
    /// New background passes and foreground reads wait until `deadline_ms`.
    Draining {
        /// Unix timestamp in milliseconds at which the lease runs out.
        deadline_ms: u64,
    },
}

/// Event driving [`transition_exclusive_drain`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExclusiveDrainEvent {
    /// Work in flight refused an exclusive workflow.
    Refused {
        /// Current Unix timestamp in milliseconds.
        now_ms: u64,
    },
    /// Time passed.
    Elapsed {
        /// Current Unix timestamp in milliseconds.
        now_ms: u64,
    },
    /// The exclusive workflow started, or its work was cancelled.
    Ended,
}

/// Everything besides the candidate that decides admission.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HttpSlotContext {
    /// Operations in flight.
    pub occupancy: HttpSlotOccupancy,
    /// Current drain lease.
    pub drain: ExclusiveDrainState,
    /// Session standing.
    pub session: SessionGate,
    /// Current Unix timestamp in milliseconds.
    pub now_ms: u64,
}

impl HttpSlotOccupancy {
    /// Counts `active` for a candidate that reconciles `organization`.
    #[must_use]
    pub fn count<'a>(
        active: impl IntoIterator<Item = HttpSlotUse<'a>>,
        organization: Option<&str>,
    ) -> Self {
        let mut counts = Self::default();
        for slot in active {
            match slot.class {
                HttpSlotClass::Background(BackgroundPass::IntentReplay) => {
                    counts.intent_replays += 1;
                }
                HttpSlotClass::Background(BackgroundPass::Discovery) => counts.discoveries += 1,
                HttpSlotClass::Background(BackgroundPass::Other) => counts.other_background += 1,
                HttpSlotClass::ForegroundConcurrent => counts.foreground_concurrent += 1,
                HttpSlotClass::ForegroundExclusive
                | HttpSlotClass::SessionRenewal
                | HttpSlotClass::Logout => counts.exclusive += 1,
            }
            counts.read_model_busy |=
                organization.is_some() && slot.read_model_organization == organization;
        }
        counts
    }

    /// Whether a background pass is in flight.
    #[must_use]
    pub const fn has_background(&self) -> bool {
        self.intent_replays > 0 || self.discoveries > 0 || self.other_background > 0
    }

    /// Whether nothing is in flight.
    #[must_use]
    pub const fn is_idle(&self) -> bool {
        !self.has_background() && self.foreground_concurrent == 0 && self.exclusive == 0
    }

    const fn admits_background(&self, pass: BackgroundPass) -> bool {
        !self.has_background()
            || (matches!(pass, BackgroundPass::Discovery)
                && self.intent_replays == 1
                && self.discoveries == 0
                && self.other_background == 0)
    }
}

impl ExclusiveDrainState {
    /// Whether the lease holds new work back at `now_ms`. A deadline further
    /// away than one lease means the clock moved back, and counts as run out.
    #[must_use]
    pub const fn holds(self, now_ms: u64) -> bool {
        match self {
            Self::Inactive => false,
            Self::Draining { deadline_ms } => {
                now_ms < deadline_ms && deadline_ms - now_ms <= EXCLUSIVE_DRAIN_LEASE_MS
            }
        }
    }

    /// When the lease runs out.
    #[must_use]
    pub const fn deadline_ms(self) -> Option<u64> {
        match self {
            Self::Inactive => None,
            Self::Draining { deadline_ms } => Some(deadline_ms),
        }
    }
}

/// Pure transition for [`ExclusiveDrainState`].
#[must_use]
pub const fn transition_exclusive_drain(
    state: ExclusiveDrainState,
    event: ExclusiveDrainEvent,
) -> ExclusiveDrainState {
    match event {
        ExclusiveDrainEvent::Refused { now_ms } => ExclusiveDrainState::Draining {
            deadline_ms: now_ms.saturating_add(EXCLUSIVE_DRAIN_LEASE_MS),
        },
        ExclusiveDrainEvent::Elapsed { now_ms } if state.holds(now_ms) => state,
        ExclusiveDrainEvent::Elapsed { .. } | ExclusiveDrainEvent::Ended => {
            ExclusiveDrainState::Inactive
        }
    }
}

/// Decides whether an operation of `class` may start. `authenticated` is
/// whether it sends the installed session.
///
/// # Errors
/// Returns the first rule that refuses the operation.
pub const fn admit_http_slot(
    context: &HttpSlotContext,
    class: HttpSlotClass,
    authenticated: bool,
) -> Result<(), HttpSlotRefusal> {
    let occupancy = &context.occupancy;
    let session_allows = match class {
        HttpSlotClass::Logout => return Ok(()),
        HttpSlotClass::Background(_) => matches!(context.session, SessionGate::Usable),
        HttpSlotClass::SessionRenewal => matches!(context.session, SessionGate::RenewalPending),
        HttpSlotClass::ForegroundConcurrent | HttpSlotClass::ForegroundExclusive => {
            !authenticated || !matches!(context.session, SessionGate::RenewalPending)
        }
    };
    if !session_allows {
        return Err(HttpSlotRefusal::Session);
    }
    if occupancy.exclusive > 0 {
        return Err(HttpSlotRefusal::ExclusiveInFlight);
    }
    let shared = match class {
        HttpSlotClass::Background(pass) => {
            if occupancy.admits_background(pass) {
                Ok(())
            } else {
                Err(HttpSlotRefusal::BackgroundBusy)
            }
        }
        HttpSlotClass::ForegroundConcurrent => {
            if occupancy.foreground_concurrent < MAX_FOREGROUND_CONCURRENT_HTTP {
                Ok(())
            } else {
                Err(HttpSlotRefusal::ForegroundPoolFull)
            }
        }
        HttpSlotClass::ForegroundExclusive
        | HttpSlotClass::SessionRenewal
        | HttpSlotClass::Logout => {
            return if occupancy.is_idle() {
                Ok(())
            } else {
                Err(HttpSlotRefusal::WorkInFlight)
            };
        }
    };
    if context.drain.holds(context.now_ms) {
        return Err(HttpSlotRefusal::Draining);
    }
    if shared.is_ok() && occupancy.read_model_busy {
        return Err(HttpSlotRefusal::ReadModelBusy);
    }
    shared
}

/// Drain state after an operation of `class` got `admission`.
///
/// Waiting behind another exclusive operation takes no lease. At most one
/// background pass can then start in between, which the next attempt drains.
#[must_use]
pub const fn drain_after_request(
    context: &HttpSlotContext,
    class: HttpSlotClass,
    admission: Result<(), HttpSlotRefusal>,
) -> ExclusiveDrainState {
    let now_ms = context.now_ms;
    let event = match (class, admission) {
        (HttpSlotClass::ForegroundExclusive, Ok(())) | (HttpSlotClass::Logout, _) => {
            ExclusiveDrainEvent::Ended
        }
        (HttpSlotClass::ForegroundExclusive, Err(HttpSlotRefusal::WorkInFlight)) => {
            ExclusiveDrainEvent::Refused { now_ms }
        }
        _ => ExclusiveDrainEvent::Elapsed { now_ms },
    };
    transition_exclusive_drain(context.drain, event)
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: u64 = 10_000;
    const EXCLUSIVE: HttpSlotClass = HttpSlotClass::ForegroundExclusive;
    const READ: HttpSlotClass = HttpSlotClass::ForegroundConcurrent;
    const LANE: HttpSlotClass = HttpSlotClass::Background(BackgroundPass::Other);
    const REPLAY: HttpSlotClass = HttpSlotClass::Background(BackgroundPass::IntentReplay);
    const CRAWL: HttpSlotClass = HttpSlotClass::Background(BackgroundPass::Discovery);

    fn context(active: &[HttpSlotClass]) -> HttpSlotContext {
        let uses = active.iter().map(|&class| HttpSlotUse {
            class,
            read_model_organization: None,
        });
        HttpSlotContext {
            occupancy: HttpSlotOccupancy::count(uses, None),
            drain: ExclusiveDrainState::Inactive,
            session: SessionGate::Usable,
            now_ms: NOW,
        }
    }

    #[test]
    fn reads_run_beside_background_work_up_to_the_pool_limit() {
        for background in [vec![LANE], vec![REPLAY, CRAWL]] {
            for reads in 0..=MAX_FOREGROUND_CONCURRENT_HTTP {
                let active = [background.clone(), vec![READ; reads]].concat();
                let expected = if reads < MAX_FOREGROUND_CONCURRENT_HTTP {
                    Ok(())
                } else {
                    Err(HttpSlotRefusal::ForegroundPoolFull)
                };
                assert_eq!(admit_http_slot(&context(&active), READ, true), expected);
            }
        }
    }

    #[test]
    fn background_keeps_one_pass_or_a_replay_beside_one_crawl() {
        assert_eq!(admit_http_slot(&context(&[READ, READ]), LANE, true), Ok(()));
        assert_eq!(admit_http_slot(&context(&[REPLAY]), CRAWL, true), Ok(()));
        for (active, class) in [
            (vec![LANE], CRAWL),
            (vec![REPLAY], LANE),
            (vec![REPLAY], REPLAY),
            (vec![CRAWL], REPLAY),
            (vec![REPLAY, CRAWL], CRAWL),
        ] {
            assert_eq!(
                admit_http_slot(&context(&active), class, true),
                Err(HttpSlotRefusal::BackgroundBusy),
                "{class:?} beside {active:?}"
            );
        }
    }

    #[test]
    fn exclusive_workflows_run_alone() {
        for other in [LANE, READ, EXCLUSIVE] {
            assert!(admit_http_slot(&context(&[other]), EXCLUSIVE, true).is_err());
            assert_eq!(
                admit_http_slot(&context(&[EXCLUSIVE]), other, true),
                Err(HttpSlotRefusal::ExclusiveInFlight)
            );
        }
        assert_eq!(admit_http_slot(&context(&[]), EXCLUSIVE, true), Ok(()));
    }

    #[test]
    fn refused_exclusive_attempts_hold_new_work_back_until_the_caller_stops() {
        let mut ctx = context(&[LANE, READ]);
        let refused = admit_http_slot(&ctx, EXCLUSIVE, true);
        assert_eq!(refused, Err(HttpSlotRefusal::WorkInFlight));
        ctx.drain = drain_after_request(&ctx, EXCLUSIVE, refused);
        assert_eq!(
            ctx.drain.deadline_ms(),
            Some(NOW + EXCLUSIVE_DRAIN_LEASE_MS)
        );
        ctx.occupancy = HttpSlotOccupancy::default();
        for class in [LANE, READ] {
            assert_eq!(
                admit_http_slot(&ctx, class, true),
                Err(HttpSlotRefusal::Draining)
            );
        }
        assert_eq!(admit_http_slot(&ctx, EXCLUSIVE, true), Ok(()));
        assert_eq!(
            drain_after_request(&ctx, EXCLUSIVE, Ok(())),
            ExclusiveDrainState::Inactive
        );

        ctx.now_ms = NOW + EXCLUSIVE_DRAIN_LEASE_MS;
        assert_eq!(admit_http_slot(&ctx, LANE, true), Ok(()));
    }

    #[test]
    fn each_refusal_renews_the_lease_from_the_time_it_happened() {
        let mut ctx = context(&[LANE]);
        for now_ms in [NOW, NOW + 1_900, NOW + 3_800] {
            ctx.now_ms = now_ms;
            ctx.drain =
                drain_after_request(&ctx, EXCLUSIVE, admit_http_slot(&ctx, EXCLUSIVE, true));
            assert_eq!(
                ctx.drain.deadline_ms(),
                Some(now_ms + EXCLUSIVE_DRAIN_LEASE_MS)
            );
        }
    }

    #[test]
    fn a_clock_that_moves_back_does_not_stretch_the_lease() {
        let drain = ExclusiveDrainState::Draining {
            deadline_ms: NOW + EXCLUSIVE_DRAIN_LEASE_MS,
        };
        assert!(drain.holds(NOW));
        assert!(!drain.holds(NOW - 1));
    }

    #[test]
    fn a_refused_session_stops_new_work_but_not_sign_out() {
        let mut ctx = context(&[]);
        ctx.session = SessionGate::RenewalPending;
        for class in [LANE, READ, EXCLUSIVE] {
            let refused = admit_http_slot(&ctx, class, true);
            assert_eq!(refused, Err(HttpSlotRefusal::Session));
            assert_eq!(
                drain_after_request(&ctx, class, refused),
                ExclusiveDrainState::Inactive
            );
        }
        assert_eq!(admit_http_slot(&ctx, EXCLUSIVE, false), Ok(()));
        assert_eq!(
            admit_http_slot(&ctx, HttpSlotClass::SessionRenewal, true),
            Ok(())
        );
        ctx.occupancy.foreground_concurrent = 1;
        assert_eq!(
            admit_http_slot(&ctx, HttpSlotClass::SessionRenewal, true),
            Err(HttpSlotRefusal::WorkInFlight)
        );
        assert_eq!(admit_http_slot(&ctx, HttpSlotClass::Logout, true), Ok(()));
    }

    #[test]
    fn a_session_that_needs_the_user_stops_only_background_work_and_renewal() {
        let mut ctx = context(&[]);
        ctx.session = SessionGate::SignInRequired;
        for class in [LANE, HttpSlotClass::SessionRenewal] {
            assert_eq!(
                admit_http_slot(&ctx, class, true),
                Err(HttpSlotRefusal::Session)
            );
        }
        for class in [READ, EXCLUSIVE] {
            assert_eq!(admit_http_slot(&ctx, class, true), Ok(()));
        }
    }

    #[test]
    fn one_pass_at_a_time_reconciles_an_organization() {
        let active = [HttpSlotUse {
            class: LANE,
            read_model_organization: Some("org-a"),
        }];
        for (organization, expected) in [
            (Some("org-a"), Err(HttpSlotRefusal::ReadModelBusy)),
            (Some("org-b"), Ok(())),
            (None, Ok(())),
        ] {
            let mut ctx = context(&[]);
            ctx.occupancy = HttpSlotOccupancy::count(active, organization);
            assert_eq!(admit_http_slot(&ctx, READ, true), expected);
        }
    }
}
