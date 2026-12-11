//! Top-level application runtime boot lifecycle state machine.
//!
//! Models the ordered progression:
//! `locked -> keyless -> opening_engine -> restoring_session -> bootstrapping -> ready | error`
//! with monotonic generation tagging so stale async open/restore/bootstrap
//! completions cannot overwrite newer transitions, explicit lock and
//! identity-switch resets, and typed host side effects.

/// Top-level application runtime boot phase.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AppRuntimeStatus {
    /// Local keyring is locked; no identity or engine is open.
    Locked,
    /// Unlocked (or PIN unavailable), no active identity yet.
    Keyless,
    /// Opening the Rust engine for the active identity.
    OpeningEngine,
    /// Engine is open; restoring persisted crypto session.
    RestoringSession,
    /// Session restore settled; bootstrapping system state.
    Bootstrapping,
    /// Engine open, session settled, and system bootstrapped.
    Ready,
    /// Engine open, session restore, or bootstrap failed.
    Error,
}

/// Event accepted by [`transition_app_runtime`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AppRuntimeEvent {
    /// Local keyring locked; tears down any active or opening engine.
    Lock,
    /// Local keyring unlocked (or started unlocked).
    Unlock {
        /// Whether an active identity is already present upon unlock.
        has_identity: bool,
    },
    /// Initial identity became active from `Keyless`.
    IdentitySelected,
    /// Active identity switched to a different fingerprint.
    IdentitySwitched,
    /// Active identity was cleared or destroyed.
    IdentityCleared,
    /// Async `EngineProvider.open()` succeeded for `generation`.
    EngineOpened {
        /// Generation tag captured when `OpenEngine` started.
        generation: u32,
    },
    /// Async `EngineProvider.open()` failed for `generation`.
    EngineOpenFailed {
        /// Generation tag captured when `OpenEngine` started.
        generation: u32,
    },
    /// Persisted crypto session restore settled for `generation`.
    SessionRestored {
        /// Generation tag captured when `RestoreSession` started.
        generation: u32,
    },
    /// Persisted crypto session restore failed fatally for `generation`.
    SessionRestoreFailed {
        /// Generation tag captured when `RestoreSession` started.
        generation: u32,
    },
    /// System bootstrap settled for `generation`.
    BootstrapCompleted {
        /// Generation tag captured when `BootstrapSystem` started.
        generation: u32,
    },
    /// System bootstrap failed fatally for `generation`.
    BootstrapFailed {
        /// Generation tag captured when `BootstrapSystem` started.
        generation: u32,
    },
    /// Explicit recovery retry from `Error`.
    Retry {
        /// Whether an active identity is currently present.
        has_identity: bool,
    },
}

/// Typed host side effect returned by [`transition_app_runtime`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AppRuntimeEffect {
    /// No host side effect required.
    None,
    /// Open (or replace) the host Rust engine for the active identity.
    OpenEngine,
    /// Close any active or opening host Rust engine.
    CloseEngine,
    /// Restore or settle the persisted crypto session.
    RestoreSession,
    /// Run or settle system bootstrap.
    BootstrapSystem,
}

/// Current snapshot input for [`transition_app_runtime`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AppRuntimeSnapshot {
    /// Current runtime boot phase.
    pub status: AppRuntimeStatus,
    /// Monotonic generation counter tagging async boot work.
    pub generation: u32,
}

/// Pure output of [`transition_app_runtime`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AppRuntimeTransition {
    /// Next runtime boot phase.
    pub status: AppRuntimeStatus,
    /// Next generation counter.
    pub generation: u32,
    /// Host side effect to perform upon entering `status`.
    pub effect: AppRuntimeEffect,
    /// Whether the caller should capture the event's error payload.
    pub use_event_error: bool,
    /// Whether state changed (caller can skip re-rendering when `false`).
    pub changed: bool,
}

const fn next_generation(generation: u32) -> u32 {
    if generation == u32::MAX {
        1
    } else {
        generation + 1
    }
}

const fn has_active_or_opening_engine(status: AppRuntimeStatus) -> bool {
    matches!(
        status,
        AppRuntimeStatus::OpeningEngine
            | AppRuntimeStatus::RestoringSession
            | AppRuntimeStatus::Bootstrapping
            | AppRuntimeStatus::Ready
    )
}

const fn stay(snap: AppRuntimeSnapshot) -> AppRuntimeTransition {
    AppRuntimeTransition {
        status: snap.status,
        generation: snap.generation,
        effect: AppRuntimeEffect::None,
        use_event_error: false,
        changed: false,
    }
}

const fn move_to(
    status: AppRuntimeStatus,
    generation: u32,
    effect: AppRuntimeEffect,
    use_event_error: bool,
) -> AppRuntimeTransition {
    AppRuntimeTransition {
        status,
        generation,
        effect,
        use_event_error,
        changed: true,
    }
}

const fn transition_async_completion(
    snap: AppRuntimeSnapshot,
    event: AppRuntimeEvent,
) -> AppRuntimeTransition {
    match event {
        AppRuntimeEvent::EngineOpened { generation }
            if matches!(snap.status, AppRuntimeStatus::OpeningEngine)
                && generation == snap.generation =>
        {
            move_to(
                AppRuntimeStatus::RestoringSession,
                snap.generation,
                AppRuntimeEffect::RestoreSession,
                false,
            )
        }
        AppRuntimeEvent::EngineOpenFailed { generation }
            if matches!(snap.status, AppRuntimeStatus::OpeningEngine)
                && generation == snap.generation =>
        {
            move_to(
                AppRuntimeStatus::Error,
                snap.generation,
                AppRuntimeEffect::None,
                true,
            )
        }
        AppRuntimeEvent::SessionRestored { generation }
            if matches!(snap.status, AppRuntimeStatus::RestoringSession)
                && generation == snap.generation =>
        {
            move_to(
                AppRuntimeStatus::Bootstrapping,
                snap.generation,
                AppRuntimeEffect::BootstrapSystem,
                false,
            )
        }
        AppRuntimeEvent::SessionRestoreFailed { generation }
            if matches!(snap.status, AppRuntimeStatus::RestoringSession)
                && generation == snap.generation =>
        {
            move_to(
                AppRuntimeStatus::Error,
                snap.generation,
                AppRuntimeEffect::CloseEngine,
                true,
            )
        }
        AppRuntimeEvent::BootstrapCompleted { generation }
            if matches!(snap.status, AppRuntimeStatus::Bootstrapping)
                && generation == snap.generation =>
        {
            move_to(
                AppRuntimeStatus::Ready,
                snap.generation,
                AppRuntimeEffect::None,
                false,
            )
        }
        AppRuntimeEvent::BootstrapFailed { generation }
            if matches!(snap.status, AppRuntimeStatus::Bootstrapping)
                && generation == snap.generation =>
        {
            move_to(
                AppRuntimeStatus::Error,
                snap.generation,
                AppRuntimeEffect::CloseEngine,
                true,
            )
        }
        _ => stay(snap),
    }
}

/// Pure, exhaustive state transition for the top-level application runtime.
#[must_use]
pub const fn transition_app_runtime(
    snap: AppRuntimeSnapshot,
    event: AppRuntimeEvent,
) -> AppRuntimeTransition {
    match event {
        AppRuntimeEvent::Lock => {
            if matches!(snap.status, AppRuntimeStatus::Locked) {
                stay(snap)
            } else {
                let effect = if has_active_or_opening_engine(snap.status) {
                    AppRuntimeEffect::CloseEngine
                } else {
                    AppRuntimeEffect::None
                };
                move_to(
                    AppRuntimeStatus::Locked,
                    next_generation(snap.generation),
                    effect,
                    false,
                )
            }
        }
        AppRuntimeEvent::Unlock { has_identity } => {
            if !matches!(snap.status, AppRuntimeStatus::Locked) {
                stay(snap)
            } else if has_identity {
                move_to(
                    AppRuntimeStatus::OpeningEngine,
                    next_generation(snap.generation),
                    AppRuntimeEffect::OpenEngine,
                    false,
                )
            } else {
                move_to(
                    AppRuntimeStatus::Keyless,
                    snap.generation,
                    AppRuntimeEffect::None,
                    false,
                )
            }
        }
        AppRuntimeEvent::IdentitySelected => {
            if matches!(snap.status, AppRuntimeStatus::Keyless) {
                move_to(
                    AppRuntimeStatus::OpeningEngine,
                    next_generation(snap.generation),
                    AppRuntimeEffect::OpenEngine,
                    false,
                )
            } else {
                stay(snap)
            }
        }
        AppRuntimeEvent::IdentitySwitched => {
            if matches!(snap.status, AppRuntimeStatus::Locked) {
                stay(snap)
            } else {
                move_to(
                    AppRuntimeStatus::OpeningEngine,
                    next_generation(snap.generation),
                    AppRuntimeEffect::OpenEngine,
                    false,
                )
            }
        }
        AppRuntimeEvent::IdentityCleared => match snap.status {
            AppRuntimeStatus::Locked | AppRuntimeStatus::Keyless => stay(snap),
            AppRuntimeStatus::Error => move_to(
                AppRuntimeStatus::Keyless,
                next_generation(snap.generation),
                AppRuntimeEffect::None,
                false,
            ),
            AppRuntimeStatus::OpeningEngine
            | AppRuntimeStatus::RestoringSession
            | AppRuntimeStatus::Bootstrapping
            | AppRuntimeStatus::Ready => move_to(
                AppRuntimeStatus::Keyless,
                next_generation(snap.generation),
                AppRuntimeEffect::CloseEngine,
                false,
            ),
        },
        AppRuntimeEvent::Retry { has_identity } => {
            if !matches!(snap.status, AppRuntimeStatus::Error) {
                stay(snap)
            } else if has_identity {
                move_to(
                    AppRuntimeStatus::OpeningEngine,
                    next_generation(snap.generation),
                    AppRuntimeEffect::OpenEngine,
                    false,
                )
            } else {
                move_to(
                    AppRuntimeStatus::Keyless,
                    next_generation(snap.generation),
                    AppRuntimeEffect::None,
                    false,
                )
            }
        }
        other => transition_async_completion(snap, other),
    }
}
