//! Authenticated Root Admin API client covering identities, organizations,
//! data-usage reports, pending blob deletions, and identity suspension, plus
//! re-exports for ops-health, jobs, RevenueCat, and audit endpoints.

use tearleads_client::ports::{ClockPort, HttpPort};

use super::http::AdminHttpClient;
use super::org_usage::{OrganizationDataUsage, parse_organization_data_usage};
use super::pending_blobs::{
    PendingBlobDeletionsPage, PendingBlobDeletionsQuery, parse_pending_blob_deletions_page,
    validate_pending_blob_deletions_query,
};
pub use super::root_ops::{
    root_get_job_run, root_get_ops_health_report, root_list_audit_events, root_list_job_runs,
    root_list_jobs,
};
#[cfg(feature = "billing")]
pub use super::root_ops::{
    root_list_organization_revenuecat_events, root_list_revenuecat_events_report,
};
pub use super::root_ops_types::{
    RootDocumentUpdateCountDrift, RootDocumentUpdateCountsHealth, RootJob, RootJobRunDetail,
    RootJobRunFilter, RootJobRunOutputLine, RootJobRunStepError, RootJobRunStepResult,
    RootJobRunSummary, RootJobRunsPage, RootJobRunsQuery, RootJobSchedule, RootJobStep,
    RootJobsList, RootOpsHealthReport, RootOpsHealthSection, RootPurgeDue, RootPurgeIssue,
};
#[cfg(feature = "billing")]
pub use super::root_ops_types::{RootSeatSyncIssue, RootTrialEnding, RootTrialExpiryIssue};
use super::root_parse::{
    parse_root_data_usage_report, parse_root_identities_page, parse_root_identity_detail,
    parse_root_identity_organizations, parse_root_identity_summary, parse_root_org_identities_page,
    parse_root_organization_detail, parse_root_organizations_page,
};
pub use super::root_types::{
    RootAuditEvent, RootAuditEventsPage, RootAuditEventsQuery, RootDataUsageReportEntry,
    RootDataUsageReportPage, RootIdentitiesPage, RootIdentitiesQuery, RootIdentityDetail,
    RootIdentityOrganization, RootIdentitySession, RootIdentitySummary, RootOrganizationDetail,
    RootOrganizationIdentitiesPage, RootOrganizationIdentity, RootOrganizationOverview,
    RootOrganizationSummary, RootOrganizationsPage, RootOrganizationsQuery,
    RootPendingBlobDeletionsQuery, RootRosterEntry,
};
#[cfg(feature = "billing")]
pub use super::root_types::{
    RootOrganizationBillingDetail, RootOrganizationBillingSummary, RootOrganizationRevenuecatEvent,
    RootOrganizationRevenuecatEventsPage, RootOrganizationStripeState, RootRevenuecatDisposition,
    RootRevenuecatEvent, RootRevenuecatEventsReportPage,
};
use super::wire::{is_uuid_v4, push_query_param, req_obj};
use crate::sync::SyncError;

/// Caller-supplied client-side root-privilege guard for `/root/*` calls.
///
/// Any attempt to invoke a root operation when `is_root == false` is refused
/// locally with `SyncError::HttpStatus { status: 403, code: Some("root_access_required"), .. }`
/// before issuing an HTTP request. Because `is_root` is supplied by the caller
/// (from the authenticated session state), this guard is advisory on the client;
/// the API server remains the authoritative access-control gate.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RootAdminContext {
    /// Whether the caller's authenticated session reports root privileges.
    pub is_root: bool,
}

impl RootAdminContext {
    /// Constructs a root admin context.
    #[must_use]
    pub const fn new(is_root: bool) -> Self {
        Self { is_root }
    }

    pub(super) fn require_root(self) -> Result<(), SyncError> {
        if self.is_root {
            Ok(())
        } else {
            Err(SyncError::HttpStatus {
                status: 403,
                code: Some("root_access_required".to_owned()),
                message: "root administrator privileges are required for /root operations"
                    .to_owned(),
                retry_after_ms: None,
                body: None,
            })
        }
    }
}

/// 1. Searches/lists registered identities via `GET /root/identities`.
///
/// # Errors
/// Returns `403 root_access_required` if `!ctx.is_root`, or [`SyncError`] on
/// invalid query filters, HTTP failure, or malformed wire response.
pub fn root_list_identities<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    ctx: RootAdminContext,
    client: &mut AdminHttpClient<'_, H, K>,
    query: &RootIdentitiesQuery,
) -> Result<RootIdentitiesPage, SyncError> {
    ctx.require_root()?;
    validate_limit_200(query.limit, "identities")?;
    if let Some(fp) = query.fingerprint.as_deref() {
        let valid_hex = fp
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
        if !(8..=64).contains(&fp.len()) || !valid_hex {
            return Err(SyncError::protocol(
                "root identities fingerprint must be 8..=64 lowercase hex chars",
            ));
        }
    }
    if let Some(uid) = query.user_id.as_deref() {
        require_uuid_v4(uid, "userId")?;
    }
    let mut path = "/root/identities".to_owned();
    push_opt(&mut path, "cursor", query.cursor.as_deref());
    push_opt(&mut path, "fingerprint", query.fingerprint.as_deref());
    push_opt_u32(&mut path, "limit", query.limit);
    if let Some(root_only) = query.root_only {
        push_query_param(
            &mut path,
            "rootOnly",
            if root_only { "true" } else { "false" },
        );
    }
    push_opt(&mut path, "userId", query.user_id.as_deref());
    let resp = client.get_json(&path, true)?;
    parse_root_identities_page(&resp)
}

/// 2. Inspects one identity and its live sessions via `GET /root/identities/{user_id}`.
///
/// # Errors
/// Returns `403 root_access_required` if `!ctx.is_root`, or [`SyncError`] on failure.
pub fn root_get_identity<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    ctx: RootAdminContext,
    client: &mut AdminHttpClient<'_, H, K>,
    user_id: &str,
) -> Result<RootIdentityDetail, SyncError> {
    ctx.require_root()?;
    require_uuid_v4(user_id, "userId")?;
    let resp = client.get_json(&format!("/root/identities/{user_id}"), true)?;
    parse_root_identity_detail(&resp)
}

/// 3. Lists organizations an identity belongs to via `GET /root/identities/{user_id}/organizations`.
///
/// # Errors
/// Returns `403 root_access_required` if `!ctx.is_root`, or [`SyncError`] on failure.
pub fn root_list_identity_organizations<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    ctx: RootAdminContext,
    client: &mut AdminHttpClient<'_, H, K>,
    user_id: &str,
) -> Result<Vec<RootIdentityOrganization>, SyncError> {
    ctx.require_root()?;
    require_uuid_v4(user_id, "userId")?;
    let resp = client.get_json(&format!("/root/identities/{user_id}/organizations"), true)?;
    parse_root_identity_organizations(&resp)
}

/// 4. Searches/lists organizations via `GET /root/organizations`.
///
/// # Errors
/// Returns `403 root_access_required` if `!ctx.is_root`, or [`SyncError`] on failure.
pub fn root_list_organizations<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    ctx: RootAdminContext,
    client: &mut AdminHttpClient<'_, H, K>,
    query: &RootOrganizationsQuery,
) -> Result<RootOrganizationsPage, SyncError> {
    ctx.require_root()?;
    validate_orgs_query(query)?;
    let mut path = "/root/organizations".to_owned();
    push_opt(&mut path, "cursor", query.cursor.as_deref());
    push_opt_u32(&mut path, "limit", query.limit);
    push_opt(&mut path, "search", query.search.as_deref());
    let resp = client.get_json(&path, true)?;
    parse_root_organizations_page(&resp)
}

/// 5. Inspects one organization in detail via `GET /root/organizations/{organization_id}`.
///
/// # Errors
/// Returns `403 root_access_required` if `!ctx.is_root`, or [`SyncError`] on failure.
pub fn root_get_organization<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    ctx: RootAdminContext,
    client: &mut AdminHttpClient<'_, H, K>,
    organization_id: &str,
) -> Result<RootOrganizationDetail, SyncError> {
    ctx.require_root()?;
    require_uuid_v4(organization_id, "organizationId")?;
    let resp = client.get_json(&format!("/root/organizations/{organization_id}"), true)?;
    parse_root_organization_detail(&resp)
}

/// 6. Lists roster identities for an organization via
///    `GET /root/organizations/{organization_id}/identities`.
///
/// # Errors
/// Returns `403 root_access_required` if `!ctx.is_root`, or [`SyncError`] on failure.
pub fn root_list_organization_identities<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    ctx: RootAdminContext,
    client: &mut AdminHttpClient<'_, H, K>,
    organization_id: &str,
    cursor: Option<&str>,
    limit: Option<u32>,
) -> Result<RootOrganizationIdentitiesPage, SyncError> {
    ctx.require_root()?;
    require_uuid_v4(organization_id, "organizationId")?;
    validate_limit_200(limit, "organization identities")?;
    let mut path = format!("/root/organizations/{organization_id}/identities");
    push_opt(&mut path, "cursor", cursor);
    push_opt_u32(&mut path, "limit", limit);
    let resp = client.get_json(&path, true)?;
    parse_root_org_identities_page(&resp)
}

/// 7. Reads one organization's data usage via
///    `GET /root/organizations/{organization_id}/data-usage`.
///
/// # Errors
/// Returns `403 root_access_required` if `!ctx.is_root`, or [`SyncError`] on failure.
pub fn root_get_organization_data_usage<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    ctx: RootAdminContext,
    client: &mut AdminHttpClient<'_, H, K>,
    organization_id: &str,
) -> Result<OrganizationDataUsage, SyncError> {
    ctx.require_root()?;
    require_uuid_v4(organization_id, "organizationId")?;
    let resp = client.get_json(
        &format!("/root/organizations/{organization_id}/data-usage"),
        true,
    )?;
    parse_organization_data_usage(&resp)
}

/// 8. Lists cross-organization data usage via `GET /root/reports/data-usage`.
///
/// # Errors
/// Returns `403 root_access_required` if `!ctx.is_root`, or [`SyncError`] on failure.
pub fn root_list_data_usage_report<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    ctx: RootAdminContext,
    client: &mut AdminHttpClient<'_, H, K>,
    query: &RootOrganizationsQuery,
) -> Result<RootDataUsageReportPage, SyncError> {
    ctx.require_root()?;
    validate_orgs_query(query)?;
    let mut path = "/root/reports/data-usage".to_owned();
    push_opt(&mut path, "cursor", query.cursor.as_deref());
    push_opt_u32(&mut path, "limit", query.limit);
    push_opt(&mut path, "search", query.search.as_deref());
    let resp = client.get_json(&path, true)?;
    parse_root_data_usage_report(&resp)
}

/// 9. Lists pending blob deletions globally or for one org via
///    `GET /root/blobs/pending-deletion`.
///
/// # Errors
/// Returns `403 root_access_required` if `!ctx.is_root`, or [`SyncError`] on failure.
pub fn root_list_pending_blob_deletions<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    ctx: RootAdminContext,
    client: &mut AdminHttpClient<'_, H, K>,
    query: &RootPendingBlobDeletionsQuery,
) -> Result<PendingBlobDeletionsPage, SyncError> {
    ctx.require_root()?;
    validate_pending_blob_deletions_query(&PendingBlobDeletionsQuery {
        cursor: query.cursor.clone(),
        limit: query.limit,
    })?;
    if let Some(org_id) = query.organization_id.as_deref() {
        require_uuid_v4(org_id, "organizationId")?;
    }
    let mut path = "/root/blobs/pending-deletion".to_owned();
    push_opt(&mut path, "cursor", query.cursor.as_deref());
    push_opt_u32(&mut path, "limit", query.limit);
    push_opt(
        &mut path,
        "organizationId",
        query.organization_id.as_deref(),
    );
    let resp = client.get_json(&path, true)?;
    parse_pending_blob_deletions_page(&resp)
}

/// 17. Suspends an identity and revokes its sessions via
///     `PUT /root/identities/{user_id}/suspension`.
///
/// # Errors
/// Returns `403 root_access_required` if `!ctx.is_root`, or [`SyncError`] on failure.
pub fn root_suspend_identity<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    ctx: RootAdminContext,
    client: &mut AdminHttpClient<'_, H, K>,
    user_id: &str,
) -> Result<RootIdentitySummary, SyncError> {
    ctx.require_root()?;
    require_uuid_v4(user_id, "userId")?;
    let resp = client.put_json(
        &format!("/root/identities/{user_id}/suspension"),
        None,
        true,
    )?;
    let root = req_obj(&resp, "root_identity_suspension")?;
    let id_val = root
        .get("identity")
        .ok_or_else(|| SyncError::protocol("suspension response missing identity"))?;
    parse_root_identity_summary(id_val)
}

/// 18. Lifts an identity suspension via `DELETE /root/identities/{user_id}/suspension`.
///
/// # Errors
/// Returns `403 root_access_required` if `!ctx.is_root`, or [`SyncError`] on failure.
pub fn root_lift_identity_suspension<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    ctx: RootAdminContext,
    client: &mut AdminHttpClient<'_, H, K>,
    user_id: &str,
) -> Result<RootIdentitySummary, SyncError> {
    ctx.require_root()?;
    require_uuid_v4(user_id, "userId")?;
    let resp = client.delete_json(
        &format!("/root/identities/{user_id}/suspension"),
        None,
        true,
    )?;
    let root = req_obj(&resp, "root_identity_suspension")?;
    let id_val = root
        .get("identity")
        .ok_or_else(|| SyncError::protocol("suspension response missing identity"))?;
    parse_root_identity_summary(id_val)
}

pub(super) fn require_uuid_v4(value: &str, label: &str) -> Result<(), SyncError> {
    if is_uuid_v4(value) {
        Ok(())
    } else {
        Err(SyncError::Protocol(format!(
            "root {label} must be a UUIDv4"
        )))
    }
}

pub(super) fn validate_limit_200(limit: Option<u32>, label: &str) -> Result<(), SyncError> {
    if let Some(n) = limit
        && !(1..=200).contains(&n)
    {
        return Err(SyncError::Protocol(format!(
            "root {label} limit {n} must be in 1..=200"
        )));
    }
    Ok(())
}

fn validate_orgs_query(query: &RootOrganizationsQuery) -> Result<(), SyncError> {
    validate_limit_200(query.limit, "organizations")?;
    if let Some(s) = query.search.as_deref()
        && s.chars().count() > 200
    {
        return Err(SyncError::protocol(
            "root organizations search exceeds 200 chars",
        ));
    }
    Ok(())
}

pub(super) fn push_opt(path: &mut String, key: &str, value: Option<&str>) {
    if let Some(v) = value
        && !v.is_empty()
    {
        push_query_param(path, key, v);
    }
}

pub(super) fn push_opt_u32(path: &mut String, key: &str, value: Option<u32>) {
    if let Some(v) = value {
        push_query_param(path, key, &v.to_string());
    }
}
