//! Pure `SliceId::Contacts` and `SliceId::OrgManager` store state machines
//! (`currentSelfContactIdentityState.ts`, `organizationRosterNamesState.ts`,
//! `rosterProfileHydrationMachine.ts`).

/// Status for `currentSelfContactIdentityState.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SelfContactStatus {
    /// Initial load in flight.
    Pending,
    /// Load failed.
    Failed,
    /// Ready database has no signing identity.
    Absent,
    /// Canonical Me identity resolved.
    Ready,
    /// Reloading while preserving prior display authority.
    Refreshing,
}

/// Event for [`SelfContactStatus`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SelfContactEvent {
    /// Started reading from a source.
    Started {
        /// Whether `state.request.source === event.request.source`.
        same_source: bool,
        /// Whether to preserve display authority across equivalent refreshes.
        preserve: bool,
    },
    /// Read resolved with authority.
    Resolved {
        /// Whether `state.request === event.request`.
        same_request: bool,
    },
    /// Read failed.
    Failed {
        /// Whether `state.request === event.request`.
        same_request: bool,
    },
    /// No signing identity exists in the active scope.
    Absent,
}

/// Pure transition for `currentSelfContactIdentityState.ts`.
/// Returns `(next_status, preserve_state_authority, changed)`.
#[must_use]
pub const fn transition_self_contact_identity(
    status: SelfContactStatus,
    event: SelfContactEvent,
) -> (SelfContactStatus, bool, bool) {
    match event {
        SelfContactEvent::Absent => (SelfContactStatus::Absent, false, true),
        SelfContactEvent::Started {
            same_source,
            preserve,
        } => {
            if matches!(
                status,
                SelfContactStatus::Ready | SelfContactStatus::Refreshing
            ) && same_source
                && preserve
            {
                (SelfContactStatus::Refreshing, true, true)
            } else {
                (SelfContactStatus::Pending, false, true)
            }
        }
        SelfContactEvent::Resolved { same_request } => {
            if matches!(
                status,
                SelfContactStatus::Pending | SelfContactStatus::Refreshing
            ) && same_request
            {
                (SelfContactStatus::Ready, false, true)
            } else {
                (status, false, false)
            }
        }
        SelfContactEvent::Failed { same_request } => {
            if matches!(
                status,
                SelfContactStatus::Pending | SelfContactStatus::Refreshing
            ) && same_request
            {
                (SelfContactStatus::Failed, false, true)
            } else {
                (status, false, false)
            }
        }
    }
}

/// State for `organizationRosterNamesState.ts`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OrgRosterNamesState {
    /// Signed out or opted out.
    Inactive,
    /// Loading directory and names for `scope_key`.
    Loading {
        /// Active scope key.
        scope_key: String,
    },
    /// First load for `scope_key` failed.
    Failed {
        /// Active scope key.
        scope_key: String,
    },
    /// Directory and names loaded for `scope_key`.
    Ready {
        /// Active scope key.
        scope_key: String,
    },
}

/// Event for [`OrgRosterNamesState`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OrgRosterNamesEvent {
    /// Active scope key changed (or `None` when inactive).
    ScopeChanged {
        /// Next scope key, if any.
        scope_key: Option<String>,
    },
    /// Load completed for `scope_key`.
    Loaded {
        /// Scope key of the load.
        scope_key: String,
        /// Whether a directory existed for this org.
        has_directory: bool,
    },
    /// Load failed for `scope_key`.
    Failed {
        /// Scope key of the load.
        scope_key: String,
    },
}

/// Pure transition for `organizationRosterNamesState.ts`.
/// Returns `(next_state, use_event_payload, changed)`.
#[must_use]
pub fn transition_organization_roster_names(
    state: OrgRosterNamesState,
    event: OrgRosterNamesEvent,
) -> (OrgRosterNamesState, bool, bool) {
    let holds_scope = |key: &str| match &state {
        OrgRosterNamesState::Inactive => false,
        OrgRosterNamesState::Loading { scope_key }
        | OrgRosterNamesState::Failed { scope_key }
        | OrgRosterNamesState::Ready { scope_key } => scope_key == key,
    };
    match event {
        OrgRosterNamesEvent::ScopeChanged { scope_key } => {
            let Some(next_key) = scope_key else {
                return (OrgRosterNamesState::Inactive, false, true);
            };
            if holds_scope(&next_key) {
                (state, false, false)
            } else {
                (
                    OrgRosterNamesState::Loading {
                        scope_key: next_key,
                    },
                    false,
                    true,
                )
            }
        }
        OrgRosterNamesEvent::Loaded {
            scope_key,
            has_directory,
        } => {
            if !holds_scope(&scope_key) {
                return (state, false, false);
            }
            if has_directory {
                (OrgRosterNamesState::Ready { scope_key }, true, true)
            } else {
                (OrgRosterNamesState::Loading { scope_key }, false, true)
            }
        }
        OrgRosterNamesEvent::Failed { scope_key } => match state {
            OrgRosterNamesState::Loading {
                scope_key: ref cur_key,
            } if cur_key == &scope_key => (OrgRosterNamesState::Failed { scope_key }, false, true),
            other => (other, false, false),
        },
    }
}

/// State for `rosterProfileHydrationMachine.ts`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum RosterHydrationState {
    /// Hydration disabled for this load (for example, no active organization).
    Disabled,
    /// Idle; waiting for missing roster profile bindings.
    Idle,
    /// Waiting for the Roster Profiles container listing to arrive.
    AwaitingContainer,
    /// Hydration pass is in flight.
    Running {
        /// Attempt index.
        attempt: f64,
        /// Whether container listing changed mid-pass.
        containers_changed: bool,
    },
    /// Waiting after a SQLite busy refusal.
    WaitingBusy {
        /// Attempt index.
        attempt: f64,
    },
    /// Pass finished.
    Done,
}

/// Event for [`RosterHydrationState`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RosterHydrationEvent {
    /// Missing profiles detected.
    ProfilesMissing {
        /// Whether `bindings.length > 0`.
        has_bindings: bool,
    },
    /// Container listing changed.
    ContainersChanged,
    /// Roster Profiles container not found on device.
    ContainerMissing,
    /// Pass tried every profile.
    Finished,
    /// Pass stopped at a busy refusal.
    Busy,
    /// Busy pause elapsed.
    BusyPauseEnded,
}

/// Where the JS wrapper sources `bindings` for the next [`RosterHydrationState`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RosterBindingsSource {
    /// State holds no bindings (`disabled`, `idle`, `done`).
    None,
    /// Keep `state.bindings`.
    KeepState,
    /// Use `event.bindings`.
    UseEvent,
}

/// Pure transition for `rosterProfileHydrationMachine.ts`.
#[must_use]
pub fn transition_roster_profile_hydration(
    state: RosterHydrationState,
    event: RosterHydrationEvent,
) -> (RosterHydrationState, RosterBindingsSource, bool) {
    match event {
        RosterHydrationEvent::ProfilesMissing { has_bindings } => {
            if !has_bindings {
                return (state, RosterBindingsSource::KeepState, false);
            }
            match state {
                RosterHydrationState::Idle => (
                    RosterHydrationState::Running {
                        attempt: 0.0,
                        containers_changed: false,
                    },
                    RosterBindingsSource::UseEvent,
                    true,
                ),
                RosterHydrationState::AwaitingContainer => (
                    RosterHydrationState::AwaitingContainer,
                    RosterBindingsSource::UseEvent,
                    true,
                ),
                other => (other, RosterBindingsSource::KeepState, false),
            }
        }
        RosterHydrationEvent::ContainersChanged => match state {
            RosterHydrationState::AwaitingContainer => (
                RosterHydrationState::Running {
                    attempt: 0.0,
                    containers_changed: false,
                },
                RosterBindingsSource::KeepState,
                true,
            ),
            RosterHydrationState::Running { attempt, .. } => (
                RosterHydrationState::Running {
                    attempt,
                    containers_changed: true,
                },
                RosterBindingsSource::KeepState,
                true,
            ),
            other => (other, RosterBindingsSource::KeepState, false),
        },
        RosterHydrationEvent::ContainerMissing => match state {
            RosterHydrationState::Running {
                attempt,
                containers_changed,
            } => {
                if containers_changed {
                    (
                        RosterHydrationState::Running {
                            attempt: attempt + 1.0,
                            containers_changed: false,
                        },
                        RosterBindingsSource::KeepState,
                        true,
                    )
                } else {
                    (
                        RosterHydrationState::AwaitingContainer,
                        RosterBindingsSource::KeepState,
                        true,
                    )
                }
            }
            other => (other, RosterBindingsSource::KeepState, false),
        },
        RosterHydrationEvent::Finished => match state {
            RosterHydrationState::Running { .. } => {
                (RosterHydrationState::Done, RosterBindingsSource::None, true)
            }
            other => (other, RosterBindingsSource::KeepState, false),
        },
        RosterHydrationEvent::Busy => match state {
            RosterHydrationState::Running { attempt, .. } => (
                RosterHydrationState::WaitingBusy { attempt },
                RosterBindingsSource::UseEvent,
                true,
            ),
            other => (other, RosterBindingsSource::KeepState, false),
        },
        RosterHydrationEvent::BusyPauseEnded => match state {
            RosterHydrationState::WaitingBusy { attempt } => (
                RosterHydrationState::Running {
                    attempt: attempt + 1.0,
                    containers_changed: false,
                },
                RosterBindingsSource::KeepState,
                true,
            ),
            other => (other, RosterBindingsSource::KeepState, false),
        },
    }
}
