//! Organization profile & roster management, roster 2FA requirement toggle,
//! and user memberships.

use tearleads_client::ports::{ClockPort, HttpPort};

use super::org_create::parse::{parse_membership, parse_roster_user};
pub use super::org_leave::{
    OrganizationLeaveMembersHead, OrganizationLeaveRequest, file_organization_leave_request,
    sign_organization_leave_request, verify_organization_leave_request,
    withdraw_organization_leave_request,
};
use super::wire::{opt_str, org_path, req_list, req_non_empty_str, req_obj};
use crate::sync::http::SyncHttpClient;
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
    /// Opaque revision token echoed by realtime acknowledgements.
    pub revision: String,
}

/// Binds or clears an organization's encrypted profile document via
/// `PUT /organizations/{organization_id}/profile`.
///
/// # Errors
/// Returns [`SyncError`] on invalid org ID, HTTP error, or malformed response.
pub fn update_organization_profile<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    organization_id: &str,
    profile_document_id: Option<&str>,
) -> Result<OrganizationProfileBinding, SyncError> {
    let path = org_path(organization_id, "/profile")?;
    let body = crate::json_obj! { "profileDocumentId": profile_document_id };
    let resp = client.put_json(&path, &body, true)?;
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
    client: &mut SyncHttpClient<'_, H, K>,
    organization_id: &str,
    user_id: &str,
    profile_document_id: Option<&str>,
) -> Result<OrganizationRosterUser, SyncError> {
    let path = roster_user_path(organization_id, user_id)?;
    let body = crate::json_obj! { "profileDocumentId": profile_document_id };
    parse_roster_user(&client.put_json(&path, &body, true)?)
}

/// Toggles whether a roster member must sign in with two-factor authentication
/// via `PUT /organizations/{organization_id}/roster/{user_id}/two-factor`.
///
/// # Errors
/// Returns [`SyncError`] on invalid IDs, HTTP error, or malformed response.
pub fn set_organization_roster_two_factor<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    organization_id: &str,
    user_id: &str,
    required: bool,
) -> Result<OrganizationRosterUser, SyncError> {
    let path = roster_user_path(organization_id, user_id)? + "/two-factor";
    let body = crate::json_obj! { "required": required };
    parse_roster_user(&client.put_json(&path, &body, true)?)
}

fn roster_user_path(organization_id: &str, user_id: &str) -> Result<String, SyncError> {
    let roster = org_path(organization_id, "/roster/")?;
    validate_path_segment(user_id, "userId")?;
    Ok(roster + user_id)
}

/// Lists the caller's active organization memberships via `GET /organization-memberships`.
///
/// # Errors
/// Returns [`SyncError`] on HTTP error or malformed response.
pub fn list_organization_memberships<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
) -> Result<OrganizationMembershipsList, SyncError> {
    let resp = client.get_json("/organization-memberships", true)?;
    let ctx = "organization_memberships";
    let root = req_obj(&resp, ctx)?;
    Ok(OrganizationMembershipsList {
        memberships: req_list(root, "memberships", ctx, parse_membership)?,
        revision: req_non_empty_str(root, "revision", ctx)?,
    })
}

/// Updates the caller's own membership `syncPaused` setting via
/// `PUT /organization-memberships/{organization_id}`.
///
/// # Errors
/// Returns [`SyncError`] on invalid org ID, HTTP error, or malformed response.
pub fn update_organization_membership<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    organization_id: &str,
    sync_paused: bool,
) -> Result<OrganizationMembership, SyncError> {
    validate_path_segment(organization_id, "organizationId")?;
    let path = format!("/organization-memberships/{organization_id}");
    let body = crate::json_obj! { "syncPaused": sync_paused };
    let resp = client.put_json(&path, &body, true)?;
    parse_membership(&resp)
}
