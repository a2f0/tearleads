//! Organization container grants (share/revoke + grant retirement pins),
//! organization profile & roster management, roster 2FA requirement toggle,
//! and user memberships.

use serde_json::{Value, json};
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::org_anchors::record_principal_grant_retirement;

use super::http::AdminHttpClient;
pub use super::org_leave::{
    OrganizationLeaveMembersHead, OrganizationLeaveRequest, file_organization_leave_request,
    sign_organization_leave_request, verify_organization_leave_request,
    withdraw_organization_leave_request,
};
use super::org_read_model::apply_committed_read_model_delta;
use super::wire::{
    opt_str, push_query_param, req_array, req_bool, req_non_empty_str, req_obj, req_str,
};
use crate::sync::{SyncError, validate_path_segment};

/// Organization profile binding response (`PUT /organizations/{id}/profile`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrganizationProfileBinding {
    /// Owning organization UUID.
    pub organization_id: String,
    /// Bound encrypted profile document UUID, or `None` when cleared.
    pub profile_document_id: Option<String>,
}

/// Organization directory roster user response (`PUT /organizations/{id}/roster/{uid}[/two-factor]`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrganizationRosterUser {
    /// Member user UUID.
    pub user_id: String,
    /// Active or disabled status (`"active"` | `"disabled"`).
    pub status: String,
    /// Whether this member is the personal-organization owner.
    pub is_personal_organization_owner: bool,
    /// Whether this row belongs to the authenticated caller.
    pub is_self: bool,
    /// Whether two-factor authentication is required for server routes.
    pub two_factor_required: bool,
    /// Signing key fingerprint committed on the roster.
    pub signing_key_fingerprint: String,
    /// Encapsulation key fingerprint committed on the roster.
    pub encapsulation_key_fingerprint: String,
    /// Bound encrypted roster profile document ID, if any.
    pub profile_document_id: Option<String>,
    /// Pending signed leave request JSON, if filed.
    pub leave_request: Option<OrganizationLeaveRequest>,
    /// Created timestamp.
    pub created_at: String,
    /// Joined timestamp.
    pub joined_at: String,
    /// Updated timestamp.
    pub updated_at: String,
    /// Disabled timestamp, if disabled.
    pub disabled_at: Option<String>,
    /// User who disabled this roster row, if disabled.
    pub disabled_by_user_id: Option<String>,
}

/// One organization membership row from `/organization-memberships`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrganizationMembership {
    /// Organization UUID.
    pub organization_id: String,
    /// Whether this is the caller's personal organization.
    pub is_personal_organization_owner: bool,
    /// Whether sync is paused on the caller's devices for this org.
    pub sync_paused: bool,
    /// Timestamp when the caller requested to leave, if pending.
    pub leave_requested_at: Option<String>,
}

/// Response from `GET /organization-memberships`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrganizationMembershipsList {
    /// Active memberships for the authenticated session user.
    pub memberships: Vec<OrganizationMembership>,
    /// Optional opaque revision token echoed by realtime acknowledgements.
    pub revision: Option<String>,
}

/// Optional durable principal grant retirement pin recorded when revoking a
/// group grant on a container.
#[derive(Debug, Clone, Copy)]
pub struct PrincipalGrantRetirementPin<'a> {
    /// Owning organization UUID.
    pub organization_id: &'a str,
    /// Revoked principal (group) UUID.
    pub principal_id: &'a str,
    /// Retired principal policy `stateHash`.
    pub policy_state_hash: &'a str,
}

/// Optional local read-model context passed to [`share_container`] so a
/// committed `readModel` delta returned alongside the share response is applied
/// transactionally.
#[derive(Debug, Clone, Copy)]
pub struct ShareReadModelContext<'a> {
    /// Owning organization UUID.
    pub organization_id: &'a str,
    /// Authenticated caller user UUID.
    pub requester_user_id: &'a str,
    /// Held read-model cursor before this mutation.
    pub held_cursor: &'a str,
    /// Current ISO-8601 timestamp.
    pub now_iso: &'a str,
}

/// Shares a container via `POST /containers/{container_id}/share[?readModelCursor=...]`.
///
/// # Errors
/// Returns [`SyncError`] on invalid container ID, HTTP error, or delta failure.
pub fn share_container<S, H, K>(
    storage: Option<&mut S>,
    client: &mut AdminHttpClient<'_, H, K>,
    container_id: &str,
    request_body: &Value,
    read_model_ctx: Option<ShareReadModelContext<'_>>,
) -> Result<Value, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    validate_path_segment(container_id, "containerId")?;
    let mut path = format!("/containers/{container_id}/share");
    if let Some(rm_ctx) = read_model_ctx {
        push_query_param(&mut path, "readModelCursor", rm_ctx.held_cursor);
    }
    let resp = client.post_json(&path, Some(request_body), true)?;
    if let (Some(st), Some(rm_ctx), Some(rm)) = (
        storage,
        read_model_ctx,
        resp.get("readModel").filter(|v| !v.is_null()),
    ) {
        let _applied = apply_committed_read_model_delta(
            st,
            rm_ctx.organization_id,
            rm_ctx.requester_user_id,
            rm_ctx.held_cursor,
            rm,
            rm_ctx.now_iso,
        )?;
    }
    Ok(resp)
}

/// Revokes a container grant via `POST /containers/{container_id}/revoke` and,
/// when `retirement_pin` is supplied, durably pins the retired principal grant
/// in `principal_grant_retirements` via [`record_principal_grant_retirement`].
///
/// Pin fields are validated before issuing the HTTP revoke so malformed pin
/// inputs fail before mutating server state. If the local pin write fails after
/// the server already returned 2xx, the caller receives the storage error while
/// the server-side revoke remains committed (re-reconciling policy history or
/// retrying the retirement pin restores local state).
///
/// # Errors
/// Returns [`SyncError`] on invalid container ID or retirement pin, HTTP error,
/// or post-commit storage failure.
pub fn revoke_container_grant<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    container_id: &str,
    request_body: &Value,
    retirement_pin: Option<PrincipalGrantRetirementPin<'_>>,
) -> Result<Value, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    validate_path_segment(container_id, "containerId")?;
    if let Some(pin) = retirement_pin {
        validate_path_segment(pin.organization_id, "organizationId")?;
        validate_path_segment(pin.principal_id, "principalId")?;
        if !crate::sync::is_sha256_hex(pin.policy_state_hash) {
            return Err(SyncError::Protocol(
                "retirement pin policy_state_hash must be 64-hex".to_owned(),
            ));
        }
    }
    let path = format!("/containers/{container_id}/revoke");
    let resp = client.post_json(&path, Some(request_body), true)?;
    if let Some(pin) = retirement_pin {
        record_principal_grant_retirement(
            storage,
            pin.organization_id,
            container_id,
            pin.principal_id,
            pin.policy_state_hash,
        )?;
    }
    Ok(resp)
}

/// Binds or clears an organization's encrypted profile document via
/// `PUT /organizations/{organization_id}/profile`.
///
/// # Errors
/// Returns [`SyncError`] on invalid org ID, HTTP error, or malformed response.
pub fn update_organization_profile<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut AdminHttpClient<'_, H, K>,
    organization_id: &str,
    profile_document_id: Option<&str>,
) -> Result<OrganizationProfileBinding, SyncError> {
    validate_path_segment(organization_id, "organizationId")?;
    let path = format!("/organizations/{organization_id}/profile");
    let body = json!({ "profileDocumentId": profile_document_id });
    let resp = client.put_json(&path, Some(&body), true)?;
    let root = req_obj(&resp, "org_profile")?;
    Ok(OrganizationProfileBinding {
        organization_id: req_non_empty_str(root, "organizationId", "org_profile")?,
        profile_document_id: opt_str(root, "profileDocumentId", "org_profile")?,
    })
}

/// Binds or clears a roster member's encrypted profile document via
/// `PUT /organizations/{organization_id}/roster/{user_id}`.
///
/// # Errors
/// Returns [`SyncError`] on invalid IDs, HTTP error, or malformed response.
pub fn update_organization_roster_profile<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut AdminHttpClient<'_, H, K>,
    organization_id: &str,
    user_id: &str,
    profile_document_id: Option<&str>,
) -> Result<OrganizationRosterUser, SyncError> {
    validate_path_segment(organization_id, "organizationId")?;
    validate_path_segment(user_id, "userId")?;
    let path = format!("/organizations/{organization_id}/roster/{user_id}");
    let body = json!({ "profileDocumentId": profile_document_id });
    let resp = client.put_json(&path, Some(&body), true)?;
    parse_roster_user(&resp)
}

/// Toggles whether a roster member must sign in with two-factor authentication
/// via `PUT /organizations/{organization_id}/roster/{user_id}/two-factor`.
///
/// # Errors
/// Returns [`SyncError`] on invalid IDs, HTTP error, or malformed response.
pub fn set_organization_roster_two_factor<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut AdminHttpClient<'_, H, K>,
    organization_id: &str,
    user_id: &str,
    required: bool,
) -> Result<OrganizationRosterUser, SyncError> {
    validate_path_segment(organization_id, "organizationId")?;
    validate_path_segment(user_id, "userId")?;
    let path = format!("/organizations/{organization_id}/roster/{user_id}/two-factor");
    let body = json!({ "required": required });
    let resp = client.put_json(&path, Some(&body), true)?;
    parse_roster_user(&resp)
}

/// Lists the caller's active organization memberships via `GET /organization-memberships`.
///
/// # Errors
/// Returns [`SyncError`] on HTTP error or malformed response.
pub fn list_organization_memberships<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut AdminHttpClient<'_, H, K>,
) -> Result<OrganizationMembershipsList, SyncError> {
    let resp = client.get_json("/organization-memberships", true)?;
    let root = req_obj(&resp, "organization_memberships")?;
    let arr = req_array(root, "memberships", "organization_memberships")?;
    let mut memberships = Vec::with_capacity(arr.len());
    for item in arr {
        memberships.push(parse_membership(item)?);
    }
    let revision = opt_str(root, "revision", "organization_memberships")?;
    Ok(OrganizationMembershipsList {
        memberships,
        revision,
    })
}

/// Updates the caller's own membership `syncPaused` setting via
/// `PUT /organization-memberships/{organization_id}`.
///
/// # Errors
/// Returns [`SyncError`] on invalid org ID, HTTP error, or malformed response.
pub fn update_organization_membership<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut AdminHttpClient<'_, H, K>,
    organization_id: &str,
    sync_paused: bool,
) -> Result<OrganizationMembership, SyncError> {
    validate_path_segment(organization_id, "organizationId")?;
    let path = format!("/organization-memberships/{organization_id}");
    let body = json!({ "syncPaused": sync_paused });
    let resp = client.put_json(&path, Some(&body), true)?;
    parse_membership(&resp)
}

pub(super) fn parse_membership(value: &Value) -> Result<OrganizationMembership, SyncError> {
    let ctx = "organization_membership";
    let obj = req_obj(value, ctx)?;
    Ok(OrganizationMembership {
        organization_id: req_non_empty_str(obj, "organizationId", ctx)?,
        is_personal_organization_owner: req_bool(obj, "isPersonalOrganizationOwner", ctx)?,
        sync_paused: req_bool(obj, "syncPaused", ctx)?,
        leave_requested_at: opt_str(obj, "leaveRequestedAt", ctx)?,
    })
}

fn parse_roster_user(value: &Value) -> Result<OrganizationRosterUser, SyncError> {
    let ctx = "organization_roster_user";
    let obj = req_obj(value, ctx)?;
    let status = req_str(obj, "status", ctx)?;
    if status != "active" && status != "disabled" {
        return Err(SyncError::Protocol(format!(
            "invalid roster status '{status}'"
        )));
    }
    let leave_request = match obj.get("leaveRequest") {
        None | Some(Value::Null) => None,
        Some(v) => Some(OrganizationLeaveRequest::from_json(v)?),
    };
    Ok(OrganizationRosterUser {
        user_id: req_non_empty_str(obj, "userId", ctx)?,
        status,
        is_personal_organization_owner: req_bool(obj, "isPersonalOrganizationOwner", ctx)?,
        is_self: req_bool(obj, "isSelf", ctx)?,
        two_factor_required: req_bool(obj, "twoFactorRequired", ctx)?,
        signing_key_fingerprint: req_str(obj, "signingKeyFingerprint", ctx)?,
        encapsulation_key_fingerprint: req_str(obj, "encapsulationKeyFingerprint", ctx)?,
        profile_document_id: opt_str(obj, "profileDocumentId", ctx)?,
        leave_request,
        created_at: req_str(obj, "createdAt", ctx)?,
        joined_at: req_str(obj, "joinedAt", ctx)?,
        updated_at: req_str(obj, "updatedAt", ctx)?,
        disabled_at: opt_str(obj, "disabledAt", ctx)?,
        disabled_by_user_id: opt_str(obj, "disabledByUserId", ctx)?,
    })
}
