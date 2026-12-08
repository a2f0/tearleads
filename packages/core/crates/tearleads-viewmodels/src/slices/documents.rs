//! Pure `SliceId::DocumentSession` store state machines
//! (`attributionReadMachine.ts`, `contactAddressCreationState.ts`).

use std::collections::{BTreeMap, BTreeSet};

/// State for `attributionReadMachine.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AttributionReadState {
    /// No active request.
    Idle,
    /// Loading `request`, remembering whether a prior read settled in the same scope.
    Loading {
        /// Whether a prior read settled in this scope.
        prior_settled: bool,
    },
    /// Latest read failed while remembering the scope's last settled result.
    Unavailable,
    /// Latest read succeeded.
    Ready,
}

/// Event for [`AttributionReadState`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AttributionReadEvent {
    /// Request a new attribution read (or clear to idle when `!has_request`).
    Request {
        /// Whether `event.request !== null`.
        has_request: bool,
        /// Whether `state.request.scope === event.request.scope`.
        same_scope: bool,
    },
    /// Read failed.
    Failed {
        /// Whether `state.request === event.request`.
        same_request: bool,
        /// Whether `state.request.scope === event.request.scope`.
        same_scope: bool,
    },
    /// Read loaded.
    Loaded {
        /// Whether `state.request === event.request`.
        same_request: bool,
    },
}

/// Where the JS wrapper sources `previous` (`prior.previous` / `unavailable.previous`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AttributionPreviousSource {
    /// `null` (no prior result in scope).
    None,
    /// Take `state.result` (when `state.status === "ready"`).
    StateResult,
    /// Take `state.prior.previous` or `state.previous`.
    StatePrevious,
}

/// Outcome of transitioning [`AttributionReadState`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AttributionReadTransition {
    /// Resulting state.
    pub state: AttributionReadState,
    /// Source for `previous` in `loading` (settled prior) or `unavailable`.
    pub previous_source: AttributionPreviousSource,
    /// Copy `event.request` into the returned state.
    pub use_event_request: bool,
    /// Copy `event.result` into the returned `ready` state.
    pub use_event_result: bool,
    /// Whether the state reference changed.
    pub changed: bool,
}

fn latest_source_in_scope(
    state: AttributionReadState,
    same_scope: bool,
) -> AttributionPreviousSource {
    if !same_scope {
        return AttributionPreviousSource::None;
    }
    match state {
        AttributionReadState::Idle => AttributionPreviousSource::None,
        AttributionReadState::Ready => AttributionPreviousSource::StateResult,
        AttributionReadState::Loading { prior_settled } => {
            if prior_settled {
                AttributionPreviousSource::StatePrevious
            } else {
                AttributionPreviousSource::None
            }
        }
        AttributionReadState::Unavailable => AttributionPreviousSource::StatePrevious,
    }
}

fn has_settled_in_scope(state: AttributionReadState, same_scope: bool) -> bool {
    if !same_scope {
        return false;
    }
    match state {
        AttributionReadState::Idle => false,
        AttributionReadState::Loading { prior_settled } => prior_settled,
        AttributionReadState::Unavailable | AttributionReadState::Ready => true,
    }
}

/// Pure transition for `attributionReadMachine.ts`.
#[must_use]
pub fn transition_attribution_read(
    state: AttributionReadState,
    event: AttributionReadEvent,
) -> AttributionReadTransition {
    match event {
        AttributionReadEvent::Request {
            has_request,
            same_scope,
        } => {
            if !has_request {
                return AttributionReadTransition {
                    state: AttributionReadState::Idle,
                    previous_source: AttributionPreviousSource::None,
                    use_event_request: false,
                    use_event_result: false,
                    changed: true,
                };
            }
            let settled = has_settled_in_scope(state, same_scope);
            AttributionReadTransition {
                state: AttributionReadState::Loading {
                    prior_settled: settled,
                },
                previous_source: if settled {
                    latest_source_in_scope(state, same_scope)
                } else {
                    AttributionPreviousSource::None
                },
                use_event_request: true,
                use_event_result: false,
                changed: true,
            }
        }
        AttributionReadEvent::Failed {
            same_request,
            same_scope,
        } => {
            if !matches!(state, AttributionReadState::Loading { .. }) || !same_request {
                return AttributionReadTransition {
                    state,
                    previous_source: AttributionPreviousSource::None,
                    use_event_request: false,
                    use_event_result: false,
                    changed: false,
                };
            }
            AttributionReadTransition {
                state: AttributionReadState::Unavailable,
                previous_source: latest_source_in_scope(state, same_scope),
                use_event_request: true,
                use_event_result: false,
                changed: true,
            }
        }
        AttributionReadEvent::Loaded { same_request } => {
            if !matches!(state, AttributionReadState::Loading { .. }) || !same_request {
                return AttributionReadTransition {
                    state,
                    previous_source: AttributionPreviousSource::None,
                    use_event_request: false,
                    use_event_result: false,
                    changed: false,
                };
            }
            AttributionReadTransition {
                state: AttributionReadState::Ready,
                previous_source: AttributionPreviousSource::None,
                use_event_request: true,
                use_event_result: true,
                changed: true,
            }
        }
    }
}

/// Ordered key/value entry for `contactAddressCreationState.ts`.
pub type FieldEntries = Vec<(String, String)>;

/// State for `contactAddressCreationState.ts`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ContactAddressState {
    /// Initial creation in flight.
    Creating,
    /// Creation refused cleanly (no row mutated).
    Refused,
    /// Returned an ID not yet reconciled in a clean store.
    Unconfirmed {
        /// Returned row ID.
        id: String,
        /// Initial field snapshot.
        fields: FieldEntries,
    },
    /// Confirmed row ID and synced fields.
    Identified {
        /// Confirmed row ID.
        id: String,
        /// Latest field snapshot.
        fields: FieldEntries,
    },
    /// Queued field patch on an identified row.
    Updating {
        /// Confirmed row ID.
        id: String,
        /// Latest field snapshot.
        fields: FieldEntries,
        /// Accumulated dirty fields to save.
        patch: FieldEntries,
    },
}

/// Event for [`ContactAddressState`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ContactAddressEvent {
    /// Creation returned `null`.
    Refused,
    /// Retry after refusal.
    Retry,
    /// Creation returned row `id` and `fields`.
    Returned {
        /// Returned row ID.
        id: String,
        /// Initial fields.
        fields: FieldEntries,
    },
    /// Reconciled against clean store.
    Reconciled {
        /// Whether the row exists.
        exists: bool,
    },
    /// User edited fields to `fields`.
    Edit {
        /// Full next field map.
        fields: FieldEntries,
    },
    /// Pending patch saved.
    Saved,
}

fn build_edit_patch(
    current_fields: &[(String, String)],
    existing_patch: Option<&[(String, String)]>,
    next_fields: &[(String, String)],
) -> FieldEntries {
    let prev_map: BTreeMap<&str, &str> = current_fields
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    let patch_keys: BTreeSet<&str> = existing_patch
        .into_iter()
        .flatten()
        .map(|(k, _)| k.as_str())
        .collect();
    next_fields
        .iter()
        .filter(|(k, v)| {
            prev_map.get(k.as_str()).copied() != Some(v.as_str()) || patch_keys.contains(k.as_str())
        })
        .cloned()
        .collect()
}

/// Pure transition for `contactAddressCreationState.ts`.
#[must_use]
pub fn transition_contact_address_creation(
    state: ContactAddressState,
    event: ContactAddressEvent,
) -> (ContactAddressState, bool) {
    match event {
        ContactAddressEvent::Refused => match state {
            ContactAddressState::Creating => (ContactAddressState::Refused, true),
            other => (other, false),
        },
        ContactAddressEvent::Retry => match state {
            ContactAddressState::Refused => (ContactAddressState::Creating, true),
            other => (other, false),
        },
        ContactAddressEvent::Returned { id, fields } => match state {
            ContactAddressState::Creating => {
                (ContactAddressState::Unconfirmed { id, fields }, true)
            }
            other => (other, false),
        },
        ContactAddressEvent::Reconciled { exists } => match state {
            ContactAddressState::Unconfirmed { id, fields } => {
                if exists {
                    (ContactAddressState::Identified { id, fields }, true)
                } else {
                    (ContactAddressState::Creating, true)
                }
            }
            other => (other, false),
        },
        ContactAddressEvent::Edit { fields: next } => match state {
            ContactAddressState::Identified { id, fields } => {
                let patch = build_edit_patch(&fields, None, &next);
                (
                    ContactAddressState::Updating {
                        id,
                        fields: next,
                        patch,
                    },
                    true,
                )
            }
            ContactAddressState::Updating { id, fields, patch } => {
                let next_patch = build_edit_patch(&fields, Some(&patch), &next);
                (
                    ContactAddressState::Updating {
                        id,
                        fields: next,
                        patch: next_patch,
                    },
                    true,
                )
            }
            other => (other, false),
        },
        ContactAddressEvent::Saved => match state {
            ContactAddressState::Updating { id, fields, .. } => {
                (ContactAddressState::Identified { id, fields }, true)
            }
            other => (other, false),
        },
    }
}
