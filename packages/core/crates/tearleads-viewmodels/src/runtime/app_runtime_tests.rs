use super::app_runtime::{
    AppRuntimeEffect, AppRuntimeEvent, AppRuntimeSnapshot, AppRuntimeStatus, transition_app_runtime,
};

fn step(
    snap: AppRuntimeSnapshot,
    event: AppRuntimeEvent,
) -> super::app_runtime::AppRuntimeTransition {
    transition_app_runtime(snap, event)
}

fn snap_from(t: super::app_runtime::AppRuntimeTransition) -> AppRuntimeSnapshot {
    AppRuntimeSnapshot {
        status: t.status,
        generation: t.generation,
    }
}

#[test]
fn walks_full_happy_path_from_locked_to_ready() {
    let s0 = AppRuntimeSnapshot {
        status: AppRuntimeStatus::Locked,
        generation: 0,
    };

    let t1 = step(
        s0,
        AppRuntimeEvent::Unlock {
            has_identity: false,
        },
    );
    assert_eq!(t1.status, AppRuntimeStatus::Keyless);
    assert_eq!(t1.generation, 0);
    assert_eq!(t1.effect, AppRuntimeEffect::None);
    assert!(t1.changed);

    let t2 = step(snap_from(t1), AppRuntimeEvent::IdentitySelected);
    assert_eq!(t2.status, AppRuntimeStatus::OpeningEngine);
    assert_eq!(t2.generation, 1);
    assert_eq!(t2.effect, AppRuntimeEffect::OpenEngine);
    assert!(t2.changed);

    let t3 = step(
        snap_from(t2),
        AppRuntimeEvent::EngineOpened { generation: 1 },
    );
    assert_eq!(t3.status, AppRuntimeStatus::RestoringSession);
    assert_eq!(t3.generation, 1);
    assert_eq!(t3.effect, AppRuntimeEffect::RestoreSession);
    assert!(t3.changed);

    let t4 = step(
        snap_from(t3),
        AppRuntimeEvent::SessionRestored { generation: 1 },
    );
    assert_eq!(t4.status, AppRuntimeStatus::Bootstrapping);
    assert_eq!(t4.generation, 1);
    assert_eq!(t4.effect, AppRuntimeEffect::BootstrapSystem);
    assert!(t4.changed);

    let t5 = step(
        snap_from(t4),
        AppRuntimeEvent::BootstrapCompleted { generation: 1 },
    );
    assert_eq!(t5.status, AppRuntimeStatus::Ready);
    assert_eq!(t5.generation, 1);
    assert_eq!(t5.effect, AppRuntimeEffect::None);
    assert!(t5.changed);
}

#[test]
fn unlocks_directly_into_opening_engine_when_identity_exists() {
    let locked = AppRuntimeSnapshot {
        status: AppRuntimeStatus::Locked,
        generation: 4,
    };
    let unlocked = step(locked, AppRuntimeEvent::Unlock { has_identity: true });
    assert_eq!(unlocked.status, AppRuntimeStatus::OpeningEngine);
    assert_eq!(unlocked.generation, 5);
    assert_eq!(unlocked.effect, AppRuntimeEffect::OpenEngine);
    assert!(unlocked.changed);

    // Unlock is ignored once already unlocked.
    let dup = step(
        snap_from(unlocked),
        AppRuntimeEvent::Unlock { has_identity: true },
    );
    assert!(!dup.changed);
    assert_eq!(dup.status, AppRuntimeStatus::OpeningEngine);
    assert_eq!(dup.generation, 5);
}

#[test]
fn rejects_stale_generation_completions_across_all_async_phases() {
    let opening = AppRuntimeSnapshot {
        status: AppRuntimeStatus::OpeningEngine,
        generation: 3,
    };
    assert!(!step(opening, AppRuntimeEvent::EngineOpened { generation: 2 }).changed);
    assert!(!step(opening, AppRuntimeEvent::EngineOpenFailed { generation: 2 }).changed);
    assert!(!step(opening, AppRuntimeEvent::SessionRestored { generation: 3 }).changed);
    assert!(
        !step(
            opening,
            AppRuntimeEvent::BootstrapCompleted { generation: 3 }
        )
        .changed
    );

    let restoring = AppRuntimeSnapshot {
        status: AppRuntimeStatus::RestoringSession,
        generation: 3,
    };
    assert!(
        !step(
            restoring,
            AppRuntimeEvent::SessionRestored { generation: 2 }
        )
        .changed
    );
    assert!(
        !step(
            restoring,
            AppRuntimeEvent::SessionRestoreFailed { generation: 2 }
        )
        .changed
    );
    assert!(!step(restoring, AppRuntimeEvent::EngineOpened { generation: 3 }).changed);

    let bootstrapping = AppRuntimeSnapshot {
        status: AppRuntimeStatus::Bootstrapping,
        generation: 3,
    };
    assert!(
        !step(
            bootstrapping,
            AppRuntimeEvent::BootstrapCompleted { generation: 2 }
        )
        .changed
    );
    assert!(
        !step(
            bootstrapping,
            AppRuntimeEvent::BootstrapFailed { generation: 2 }
        )
        .changed
    );
    assert!(
        !step(
            bootstrapping,
            AppRuntimeEvent::SessionRestored { generation: 3 }
        )
        .changed
    );
}

#[test]
fn handles_identity_switch_and_clears_with_generation_bump_and_close_effect() {
    // Switch during OpeningEngine supersedes generation 1 with generation 2.
    let opening_a = AppRuntimeSnapshot {
        status: AppRuntimeStatus::OpeningEngine,
        generation: 1,
    };
    let opening_b = step(opening_a, AppRuntimeEvent::IdentitySwitched);
    assert_eq!(opening_b.status, AppRuntimeStatus::OpeningEngine);
    assert_eq!(opening_b.generation, 2);
    assert_eq!(opening_b.effect, AppRuntimeEffect::OpenEngine);

    // Stale completion for generation 1 is rejected.
    let stale = step(
        snap_from(opening_b),
        AppRuntimeEvent::EngineOpened { generation: 1 },
    );
    assert!(!stale.changed);

    // Switch from Ready also bumps generation and triggers OpenEngine.
    let ready = AppRuntimeSnapshot {
        status: AppRuntimeStatus::Ready,
        generation: 2,
    };
    let switched = step(ready, AppRuntimeEvent::IdentitySwitched);
    assert_eq!(switched.status, AppRuntimeStatus::OpeningEngine);
    assert_eq!(switched.generation, 3);
    assert_eq!(switched.effect, AppRuntimeEffect::OpenEngine);

    // IdentitySelected in Ready is ignored (prevents redundant re-opens).
    let redundant = step(ready, AppRuntimeEvent::IdentitySelected);
    assert!(!redundant.changed);

    // Clearing identity from Ready closes engine and returns to Keyless.
    let cleared = step(ready, AppRuntimeEvent::IdentityCleared);
    assert_eq!(cleared.status, AppRuntimeStatus::Keyless);
    assert_eq!(cleared.generation, 3);
    assert_eq!(cleared.effect, AppRuntimeEffect::CloseEngine);
    assert!(cleared.changed);

    // Clearing when already Keyless is a no-op.
    assert!(!step(snap_from(cleared), AppRuntimeEvent::IdentityCleared).changed);

    // Switch while Locked is ignored.
    let locked = AppRuntimeSnapshot {
        status: AppRuntimeStatus::Locked,
        generation: 3,
    };
    assert!(!step(locked, AppRuntimeEvent::IdentitySwitched).changed);
    assert!(!step(locked, AppRuntimeEvent::IdentitySelected).changed);
    assert!(!step(locked, AppRuntimeEvent::IdentityCleared).changed);
}

#[test]
fn lock_resets_every_unlocked_state_and_closes_engine_only_when_active() {
    for status in [
        AppRuntimeStatus::OpeningEngine,
        AppRuntimeStatus::RestoringSession,
        AppRuntimeStatus::Bootstrapping,
        AppRuntimeStatus::Ready,
    ] {
        let t = step(
            AppRuntimeSnapshot {
                status,
                generation: 7,
            },
            AppRuntimeEvent::Lock,
        );
        assert_eq!(t.status, AppRuntimeStatus::Locked);
        assert_eq!(t.generation, 8);
        assert_eq!(t.effect, AppRuntimeEffect::CloseEngine);
        assert!(t.changed);
    }

    for status in [AppRuntimeStatus::Keyless, AppRuntimeStatus::Error] {
        let t = step(
            AppRuntimeSnapshot {
                status,
                generation: 7,
            },
            AppRuntimeEvent::Lock,
        );
        assert_eq!(t.status, AppRuntimeStatus::Locked);
        assert_eq!(t.generation, 8);
        assert_eq!(t.effect, AppRuntimeEffect::None);
        assert!(t.changed);
    }

    // Locking when already Locked is a no-op.
    let already = step(
        AppRuntimeSnapshot {
            status: AppRuntimeStatus::Locked,
            generation: 8,
        },
        AppRuntimeEvent::Lock,
    );
    assert!(!already.changed);
}

#[test]
fn error_transitions_and_retry_recovery_enforce_effects_and_wrap_generation() {
    // Engine open failure does not emit CloseEngine.
    let open_err = step(
        AppRuntimeSnapshot {
            status: AppRuntimeStatus::OpeningEngine,
            generation: 10,
        },
        AppRuntimeEvent::EngineOpenFailed { generation: 10 },
    );
    assert_eq!(open_err.status, AppRuntimeStatus::Error);
    assert_eq!(open_err.generation, 10);
    assert_eq!(open_err.effect, AppRuntimeEffect::None);
    assert!(open_err.use_event_error);

    // Session restore and bootstrap failures close the already-open engine.
    let restore_err = step(
        AppRuntimeSnapshot {
            status: AppRuntimeStatus::RestoringSession,
            generation: 11,
        },
        AppRuntimeEvent::SessionRestoreFailed { generation: 11 },
    );
    assert_eq!(restore_err.status, AppRuntimeStatus::Error);
    assert_eq!(restore_err.effect, AppRuntimeEffect::CloseEngine);
    assert!(restore_err.use_event_error);

    let bootstrap_err = step(
        AppRuntimeSnapshot {
            status: AppRuntimeStatus::Bootstrapping,
            generation: 12,
        },
        AppRuntimeEvent::BootstrapFailed { generation: 12 },
    );
    assert_eq!(bootstrap_err.status, AppRuntimeStatus::Error);
    assert_eq!(bootstrap_err.effect, AppRuntimeEffect::CloseEngine);
    assert!(bootstrap_err.use_event_error);

    // Retry with identity re-enters OpeningEngine with bumped generation.
    let retried = step(
        snap_from(open_err),
        AppRuntimeEvent::Retry { has_identity: true },
    );
    assert_eq!(retried.status, AppRuntimeStatus::OpeningEngine);
    assert_eq!(retried.generation, 11);
    assert_eq!(retried.effect, AppRuntimeEffect::OpenEngine);

    // Retry without identity returns to Keyless.
    let keyless_retry = step(
        snap_from(open_err),
        AppRuntimeEvent::Retry {
            has_identity: false,
        },
    );
    assert_eq!(keyless_retry.status, AppRuntimeStatus::Keyless);
    assert_eq!(keyless_retry.generation, 11);
    assert_eq!(keyless_retry.effect, AppRuntimeEffect::None);

    // Retry outside Error is ignored.
    assert!(
        !step(
            AppRuntimeSnapshot {
                status: AppRuntimeStatus::Ready,
                generation: 11,
            },
            AppRuntimeEvent::Retry { has_identity: true },
        )
        .changed
    );

    // IdentitySelected in Error is ignored (prevents auto-retry loops),
    // while IdentitySwitched and IdentityCleared leave Error cleanly.
    assert!(!step(snap_from(open_err), AppRuntimeEvent::IdentitySelected).changed);
    let switched = step(snap_from(open_err), AppRuntimeEvent::IdentitySwitched);
    assert_eq!(switched.status, AppRuntimeStatus::OpeningEngine);
    assert_eq!(switched.generation, 11);
    assert_eq!(switched.effect, AppRuntimeEffect::OpenEngine);

    let cleared = step(snap_from(open_err), AppRuntimeEvent::IdentityCleared);
    assert_eq!(cleared.status, AppRuntimeStatus::Keyless);
    assert_eq!(cleared.effect, AppRuntimeEffect::None);

    // Generation wraps cleanly from u32::MAX to 1 (never colliding with 0).
    let wrapped = step(
        AppRuntimeSnapshot {
            status: AppRuntimeStatus::Keyless,
            generation: u32::MAX,
        },
        AppRuntimeEvent::IdentitySelected,
    );
    assert_eq!(wrapped.generation, 1);
}
