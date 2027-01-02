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

const fn stay(snap: AppRuntimeSnapshot) -> AppRuntimeTransition {
    AppRuntimeTransition {
        status: snap.status,
        generation: snap.generation,
        effect: AppRuntimeEffect::None,
        use_event_error: false,
        changed: false,
    }
}

/// Pure state transition for the top-level application runtime.
#[must_use]
pub const fn transition_app_runtime(
    snap: AppRuntimeSnapshot,
    event: AppRuntimeEvent,
) -> AppRuntimeTransition {
    use AppRuntimeEffect as Effect;
    use AppRuntimeEvent as Event;
    use AppRuntimeStatus as Status;

    let current = snap.generation;
    let next = next_generation(current);
    let close = match snap.status {
        Status::Locked | Status::Keyless | Status::Error => Effect::None,
        Status::OpeningEngine
        | Status::RestoringSession
        | Status::Bootstrapping
        | Status::Ready => Effect::CloseEngine,
    };
    let (status, generation, effect) = match (snap.status, event) {
        (Status::Locked, Event::Unlock { has_identity: true })
        | (Status::Keyless, Event::IdentitySelected)
        | (Status::Error, Event::Retry { has_identity: true }) => {
            (Status::OpeningEngine, next, Effect::OpenEngine)
        }
        (
            Status::Locked,
            Event::Unlock {
                has_identity: false,
            },
        ) => (Status::Keyless, current, Effect::None),
        (
            Status::Error,
            Event::Retry {
                has_identity: false,
            },
        ) => (Status::Keyless, next, Effect::None),

        (Status::Locked, _) | (Status::Keyless, Event::IdentityCleared) => return stay(snap),
        (_, Event::Lock) => (Status::Locked, next, close),
        (_, Event::IdentityCleared) => (Status::Keyless, next, close),
        (_, Event::IdentitySwitched) => (Status::OpeningEngine, next, Effect::OpenEngine),

        // What an earlier generation started no longer counts when it ends.
        (Status::OpeningEngine, Event::EngineOpened { generation }) if generation == current => {
            (Status::RestoringSession, current, Effect::RestoreSession)
        }
        (Status::RestoringSession, Event::SessionRestored { generation })
            if generation == current =>
        {
            (Status::Bootstrapping, current, Effect::BootstrapSystem)
        }
        (Status::Bootstrapping, Event::BootstrapCompleted { generation })
            if generation == current =>
        {
            (Status::Ready, current, Effect::None)
        }
        (Status::OpeningEngine, Event::EngineOpenFailed { generation })
            if generation == current =>
        {
            (Status::Error, current, Effect::None)
        }
        (Status::RestoringSession, Event::SessionRestoreFailed { generation })
        | (Status::Bootstrapping, Event::BootstrapFailed { generation })
            if generation == current =>
        {
            (Status::Error, current, Effect::CloseEngine)
        }
        _ => return stay(snap),
    };
    AppRuntimeTransition {
        status,
        generation,
        effect,
        use_event_error: matches!(status, Status::Error),
        changed: true,
    }
}
