//! Principal, organization, session, and local-keyring state machines:
//! held-head eligibility, organization creation, device pairing initiator, and
//! user encryption key scope tracking.

/// Error code emitted when an org-creation request must rebuild against a new
/// user key epoch.
pub const USER_KEY_EPOCH_STALE_ERROR_CODE: &str = "user_key_epoch_stale";
/// Error code emitted when an org-creation attempt was purged server-side.
pub const ORGANIZATION_CREATION_PURGED_ERROR_CODE: &str = "organization_creation_purged";

/// Public-history held-head eligibility (`heldHeadStateMachine.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HeldHeadStatus {
    /// Replays and fallback reads distrust local held copies.
    Disabled,
    /// Eligible to read a held copy.
    Eligible,
    /// Request named a held copy; verification refusal retries once with served state.
    HeldSent,
}

/// Pure transition for [`HeldHeadStatus`]. Returns `(next, changed)`.
#[must_use]
pub fn transition_held_head(state: HeldHeadStatus, held_loaded: bool) -> (HeldHeadStatus, bool) {
    if state == HeldHeadStatus::Eligible && held_loaded {
        (HeldHeadStatus::HeldSent, true)
    } else {
        (state, false)
    }
}

/// Organization creation lifecycle status (`organizationCreationState.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OrganizationCreationStatus {
    /// Request persisted and awaiting server outcome.
    Pending,
    /// Creation was terminally purged (not replacing or restoring).
    Refused,
    /// Server certified request did not commit due to stale user key epoch.
    StaleUserKeyEpoch,
    /// Server committed and returned the organization payload.
    Received,
}

/// Outcome details for an organization-creation transition event.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(clippy::struct_excessive_bools)]
pub struct OrganizationCreationOutcome<'a> {
    /// Whether the event request matches the state's pending request.
    pub same_request: bool,
    /// Whether an HTTP or transport result was present.
    pub has_result: bool,
    /// Whether the result succeeded (`result.ok`).
    pub result_ok: bool,
    /// Whether the result came from an HTTP response (`result.kind === "http"`).
    pub result_is_http: bool,
    /// HTTP status code when `result_is_http` is `true`.
    pub http_status: i32,
    /// Server error code when `result_is_http` is `true`.
    pub error_code: &'a str,
    /// Whether the request carries `replacesOrganizationId`.
    pub replaces_organization: bool,
    /// Whether the request carries `nativeSubscriptionRestore`.
    #[cfg(feature = "billing")]
    pub native_subscription_restore: bool,
}

/// Pure transition for [`OrganizationCreationStatus`]. Returns `(next, changed)`.
#[must_use]
pub fn transition_organization_creation(
    state: OrganizationCreationStatus,
    outcome: &OrganizationCreationOutcome<'_>,
) -> (OrganizationCreationStatus, bool) {
    if state != OrganizationCreationStatus::Pending || !outcome.same_request || !outcome.has_result
    {
        return (state, false);
    }
    if outcome.result_ok {
        return (OrganizationCreationStatus::Received, true);
    }
    if outcome.result_is_http
        && outcome.http_status == 409
        && outcome.error_code == USER_KEY_EPOCH_STALE_ERROR_CODE
    {
        return (OrganizationCreationStatus::StaleUserKeyEpoch, true);
    }
    #[cfg(feature = "billing")]
    let is_native_restore = outcome.native_subscription_restore;
    #[cfg(not(feature = "billing"))]
    let is_native_restore = false;
    if outcome.result_is_http
        && outcome.http_status == 410
        && outcome.error_code == ORGANIZATION_CREATION_PURGED_ERROR_CODE
        && !outcome.replaces_organization
        && !is_native_restore
    {
        return (OrganizationCreationStatus::Refused, true);
    }
    (state, false)
}

/// Active device-pairing initiator session state (`devicePairingInitiatorState.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PairingSessionState {
    /// Waiting for another device to approve pairing.
    Pending,
    /// Approved by an existing device; ready to finish.
    Approved,
    /// Finishing enrollment on this device.
    Finishing {
        /// Whether cancel was requested while finishing.
        cancel_requested: bool,
    },
}

/// Event for [`PairingSessionState`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PairingSessionEvent {
    /// Approval observed from poll.
    Approve,
    /// Caller started finishing enrollment.
    BeginFinish,
    /// Finish attempt failed and returns to `Approved`.
    FinishFailed,
    /// Cancel requested during finish.
    RequestCancel,
}

/// Pure transition for [`PairingSessionState`]. Returns `(next, use_event_approved, changed)`.
#[must_use]
pub fn transition_pairing_session(
    state: PairingSessionState,
    event: PairingSessionEvent,
) -> (PairingSessionState, bool, bool) {
    match event {
        PairingSessionEvent::Approve => {
            if state == PairingSessionState::Pending {
                (PairingSessionState::Approved, true, true)
            } else {
                (state, false, false)
            }
        }
        PairingSessionEvent::BeginFinish => {
            if state == PairingSessionState::Approved {
                (
                    PairingSessionState::Finishing {
                        cancel_requested: false,
                    },
                    false,
                    true,
                )
            } else {
                (state, false, false)
            }
        }
        PairingSessionEvent::FinishFailed => {
            if matches!(state, PairingSessionState::Finishing { .. }) {
                (PairingSessionState::Approved, false, true)
            } else {
                (state, false, false)
            }
        }
        PairingSessionEvent::RequestCancel => {
            if matches!(state, PairingSessionState::Finishing { .. }) {
                (
                    PairingSessionState::Finishing {
                        cancel_requested: true,
                    },
                    false,
                    true,
                )
            } else {
                (state, false, false)
            }
        }
    }
}
