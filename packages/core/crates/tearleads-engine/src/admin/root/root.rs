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
use super::root_http::RootRequest;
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
    parse_root_identity_organizations, parse_root_identity_suspension,
    parse_root_org_identities_page, parse_root_organization_detail, parse_root_organizations_page,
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
use super::wire::is_uuid_v4;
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
            Err(SyncError::http_status(
                403,
                Some("root_access_required".to_owned()),
                "root administrator privileges are required for /root operations".to_owned(),
                None,
                None,
            ))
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
    RootRequest::new("/root/identities")
        .text("cursor", query.cursor.as_deref())
        .text("fingerprint", query.fingerprint.as_deref())
        .limit(query.limit)
        .text(
            "rootOnly",
            query
                .root_only
                .map(|root_only| if root_only { "true" } else { "false" }),
        )
        .text("userId", query.user_id.as_deref())
        .get(client, parse_root_identities_page)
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
    RootRequest::new(format!("/root/identities/{user_id}")).get(client, parse_root_identity_detail)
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
    RootRequest::new(format!("/root/identities/{user_id}/organizations"))
        .get(client, parse_root_identity_organizations)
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
    RootRequest::new("/root/organizations")
        .page(query.cursor.as_deref(), query.limit)
        .text("search", query.search.as_deref())
        .get(client, parse_root_organizations_page)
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
    RootRequest::new(format!("/root/organizations/{organization_id}"))
        .get(client, parse_root_organization_detail)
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
    RootRequest::new(format!("/root/organizations/{organization_id}/identities"))
        .page(cursor, limit)
        .get(client, parse_root_org_identities_page)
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
    RootRequest::new(format!("/root/organizations/{organization_id}/data-usage"))
        .get(client, parse_organization_data_usage)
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
    RootRequest::new("/root/reports/data-usage")
        .page(query.cursor.as_deref(), query.limit)
        .text("search", query.search.as_deref())
        .get(client, parse_root_data_usage_report)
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
    RootRequest::new("/root/blobs/pending-deletion")
        .page(query.cursor.as_deref(), query.limit)
        .text("organizationId", query.organization_id.as_deref())
        .get(client, parse_pending_blob_deletions_page)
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
    parse_root_identity_suspension(&resp)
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
    parse_root_identity_suspension(&resp)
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
