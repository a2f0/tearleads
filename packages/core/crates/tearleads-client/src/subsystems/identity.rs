//! Organization creation state machine.

/// Error code emitted when an org-creation request must rebuild against a new
/// user key epoch.
pub const USER_KEY_EPOCH_STALE_ERROR_CODE: &str = "user_key_epoch_stale";
/// Error code emitted when an org-creation attempt was purged server-side.
pub const ORGANIZATION_CREATION_PURGED_ERROR_CODE: &str = "organization_creation_purged";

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
