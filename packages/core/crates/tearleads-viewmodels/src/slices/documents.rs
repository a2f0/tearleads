//! Pure `SliceId::DocumentSession` store state machine
//! (`contactAddressCreationState.ts`).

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
    next_fields
        .iter()
        .filter(|(k, v)| {
            let prev_val = current_fields
                .iter()
                .rev()
                .find(|(ck, _)| ck == k)
                .map(|(_, cv)| cv.as_str());
            let in_patch = existing_patch.is_some_and(|patch| patch.iter().any(|(pk, _)| pk == k));
            prev_val != Some(v.as_str()) || in_patch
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
