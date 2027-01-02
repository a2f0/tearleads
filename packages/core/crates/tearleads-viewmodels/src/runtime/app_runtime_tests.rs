//! The boot of the app, step by step. [`step`] also holds for every step that an error is kept
//! exactly when the app enters [`Status::Error`], and that a refused event changes nothing.

use super::app_runtime::{
    AppRuntimeEffect as Effect, AppRuntimeEvent as Event, AppRuntimeSnapshot,
    AppRuntimeStatus as Status, transition_app_runtime,
};

const WITH_ENGINE: [Status; 4] = [
    Status::OpeningEngine,
    Status::RestoringSession,
    Status::Bootstrapping,
    Status::Ready,
];

/// The phase and generation after `event`, and what the host has to do.
/// Nothing if the event does not count in this phase.
#[track_caller]
fn step((status, generation): (Status, u32), event: Event) -> Option<(Status, u32, Effect)> {
    let next = transition_app_runtime(AppRuntimeSnapshot { status, generation }, event);
    let after = (next.status, next.generation, next.effect);
    assert_eq!(
        next.use_event_error,
        next.changed && next.status == Status::Error
    );
    if next.changed {
        return Some(after);
    }
    assert_eq!(after, (status, generation, Effect::None));
    None
}

#[test]
fn walks_full_happy_path_from_locked_to_ready() {
    let mut now = (Status::Locked, 0);
    for (event, status, generation, effect) in [
        (
            Event::Unlock {
                has_identity: false,
            },
            Status::Keyless,
            0,
            Effect::None,
        ),
        (
            Event::IdentitySelected,
            Status::OpeningEngine,
            1,
            Effect::OpenEngine,
        ),
        (
            Event::EngineOpened { generation: 1 },
            Status::RestoringSession,
            1,
            Effect::RestoreSession,
        ),
        (
            Event::SessionRestored { generation: 1 },
            Status::Bootstrapping,
            1,
            Effect::BootstrapSystem,
        ),
        (
            Event::BootstrapCompleted { generation: 1 },
            Status::Ready,
            1,
            Effect::None,
        ),
    ] {
        assert_eq!(step(now, event), Some((status, generation, effect)));
        now = (status, generation);
    }
}

#[test]
fn unlocks_directly_into_opening_engine_when_identity_exists() {
    let unlock = Event::Unlock { has_identity: true };
    let opening = Some((Status::OpeningEngine, 5, Effect::OpenEngine));
    assert_eq!(step((Status::Locked, 4), unlock), opening);
    // Unlock is ignored once already unlocked.
    assert_eq!(step((Status::OpeningEngine, 5), unlock), None);
}

#[test]
fn rejects_completions_of_an_earlier_generation_or_another_phase() {
    for (status, event) in [
        (Status::OpeningEngine, Event::EngineOpened { generation: 2 }),
        (
            Status::OpeningEngine,
            Event::EngineOpenFailed { generation: 2 },
        ),
        (
            Status::OpeningEngine,
            Event::SessionRestored { generation: 3 },
        ),
        (
            Status::OpeningEngine,
            Event::BootstrapCompleted { generation: 3 },
        ),
        (
            Status::RestoringSession,
            Event::SessionRestored { generation: 2 },
        ),
        (
            Status::RestoringSession,
            Event::SessionRestoreFailed { generation: 2 },
        ),
        (
            Status::RestoringSession,
            Event::EngineOpened { generation: 3 },
        ),
        (
            Status::Bootstrapping,
            Event::BootstrapCompleted { generation: 2 },
        ),
        (
            Status::Bootstrapping,
            Event::BootstrapFailed { generation: 2 },
        ),
        (
            Status::Bootstrapping,
            Event::SessionRestored { generation: 3 },
        ),
    ] {
        assert_eq!(step((status, 3), event), None, "{status:?} {event:?}");
    }
}

#[test]
fn handles_identity_switch_and_clears_with_generation_bump_and_close_effect() {
    // A switch replaces the engine, also one that is still being opened.
    for status in [Status::OpeningEngine, Status::Ready] {
        let reopened = Some((Status::OpeningEngine, 3, Effect::OpenEngine));
        assert_eq!(step((status, 2), Event::IdentitySwitched), reopened);
    }
    // What the switch replaced no longer counts when it is done.
    let opened = Event::EngineOpened { generation: 2 };
    assert_eq!(step((Status::OpeningEngine, 3), opened), None);

    // IdentitySelected in Ready is ignored (prevents redundant re-opens).
    assert_eq!(step((Status::Ready, 2), Event::IdentitySelected), None);

    // Clearing identity from Ready closes engine and returns to Keyless.
    let cleared = Some((Status::Keyless, 3, Effect::CloseEngine));
    assert_eq!(step((Status::Ready, 2), Event::IdentityCleared), cleared);
    assert_eq!(step((Status::Keyless, 3), Event::IdentityCleared), None);

    for event in [
        Event::IdentitySwitched,
        Event::IdentitySelected,
        Event::IdentityCleared,
    ] {
        assert_eq!(step((Status::Locked, 3), event), None, "{event:?}");
    }
}

#[test]
fn lock_resets_every_unlocked_state_and_closes_engine_only_when_active() {
    for status in WITH_ENGINE {
        let locked = Some((Status::Locked, 8, Effect::CloseEngine));
        assert_eq!(step((status, 7), Event::Lock), locked, "{status:?}");
    }
    for status in [Status::Keyless, Status::Error] {
        let locked = Some((Status::Locked, 8, Effect::None));
        assert_eq!(step((status, 7), Event::Lock), locked, "{status:?}");
    }
    assert_eq!(step((Status::Locked, 8), Event::Lock), None);
}

#[test]
fn a_failure_closes_the_engine_only_after_it_was_opened() {
    for (status, event, effect) in [
        (
            Status::OpeningEngine,
            Event::EngineOpenFailed { generation: 10 },
            Effect::None,
        ),
        (
            Status::RestoringSession,
            Event::SessionRestoreFailed { generation: 10 },
            Effect::CloseEngine,
        ),
        (
            Status::Bootstrapping,
            Event::BootstrapFailed { generation: 10 },
            Effect::CloseEngine,
        ),
    ] {
        let failed = Some((Status::Error, 10, effect));
        assert_eq!(step((status, 10), event), failed, "{status:?}");
    }
}

#[test]
fn an_error_is_left_by_a_retry_or_another_identity() {
    let (retry, retry_keyless) = (
        Event::Retry { has_identity: true },
        Event::Retry {
            has_identity: false,
        },
    );
    for (event, status, effect) in [
        (retry, Status::OpeningEngine, Effect::OpenEngine),
        (retry_keyless, Status::Keyless, Effect::None),
        (
            Event::IdentitySwitched,
            Status::OpeningEngine,
            Effect::OpenEngine,
        ),
        (Event::IdentityCleared, Status::Keyless, Effect::None),
    ] {
        let left = Some((status, 11, effect));
        assert_eq!(step((Status::Error, 10), event), left, "{event:?}");
    }
    // Selecting an identity does not retry by itself, which could loop.
    assert_eq!(step((Status::Error, 10), Event::IdentitySelected), None);
    assert_eq!(step((Status::Ready, 11), retry), None);
}

#[test]
fn the_generation_wraps_to_one_and_never_to_zero() {
    let opening = Some((Status::OpeningEngine, 1, Effect::OpenEngine));
    let keyless = (Status::Keyless, u32::MAX);
    assert_eq!(step(keyless, Event::IdentitySelected), opening);
}
