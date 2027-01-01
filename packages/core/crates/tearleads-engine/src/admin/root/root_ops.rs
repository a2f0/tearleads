//! Root Admin endpoints for ops-health reports, scheduled jobs/runs,
//! RevenueCat webhook events, and paged root audit trail.

use tearleads_client::ports::{ClockPort, HttpPort};

use super::http::AdminHttpClient;
use super::root::{RootAdminContext, require_uuid_v4, validate_limit_200};
use super::root_http::RootRequest;
use super::root_ops_parse::{
    parse_root_job_run_detail, parse_root_job_runs_page, parse_root_jobs_list,
    parse_root_ops_health,
};
use super::root_ops_types::{
    RootJobRunDetail, RootJobRunFilter, RootJobRunsPage, RootJobRunsQuery, RootJobsList,
    RootOpsHealthReport,
};
use super::root_parse::parse_root_audit_events;
#[cfg(feature = "billing")]
use super::root_parse::{parse_root_org_revenuecat_events, parse_root_revenuecat_report};
use super::root_types::{RootAuditEventsPage, RootAuditEventsQuery};
#[cfg(feature = "billing")]
use super::root_types::{
    RootOrganizationRevenuecatEventsPage, RootRevenuecatDisposition, RootRevenuecatEventsReportPage,
};
use super::wire::validate_root_job_id;
use crate::sync::{SyncError, validate_path_segment};

/// 10. Reads cross-organization ops-health report via `GET /root/reports/ops-health`.
///
/// # Errors
/// Returns `403 root_access_required` if `!ctx.is_root`, or [`SyncError`] on failure.
pub fn root_get_ops_health_report<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    ctx: RootAdminContext,
    client: &mut AdminHttpClient<'_, H, K>,
) -> Result<RootOpsHealthReport, SyncError> {
    ctx.require_root()?;
    RootRequest::new("/root/reports/ops-health").get(client, parse_root_ops_health)
}

/// 11. Lists scheduled jobs and current health via `GET /root/jobs`.
///
/// # Errors
/// Returns `403 root_access_required` if `!ctx.is_root`, or [`SyncError`] on failure.
pub fn root_list_jobs<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    ctx: RootAdminContext,
    client: &mut AdminHttpClient<'_, H, K>,
) -> Result<RootJobsList, SyncError> {
    ctx.require_root()?;
    RootRequest::new("/root/jobs").get(client, parse_root_jobs_list)
}

/// 12. Lists runs for one scheduled job via `GET /root/jobs/{job_id}/runs`.
///
/// # Errors
/// Returns `403 root_access_required` if `!ctx.is_root`, or [`SyncError`] on failure.
pub fn root_list_job_runs<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    ctx: RootAdminContext,
    client: &mut AdminHttpClient<'_, H, K>,
    job_id: &str,
    query: &RootJobRunsQuery,
) -> Result<RootJobRunsPage, SyncError> {
    ctx.require_root()?;
    validate_root_job_id(job_id)?;
    validate_limit_200(query.limit, "job runs")?;
    RootRequest::new(format!("/root/jobs/{job_id}/runs"))
        .page(query.cursor.as_deref(), query.limit)
        .text("status", query.status.map(RootJobRunFilter::as_str))
        .get(client, parse_root_job_runs_page)
}

/// 13. Inspects one scheduled job run detail via `GET /root/jobs/{job_id}/runs/{run_id}`.
///
/// # Errors
/// Returns `403 root_access_required` if `!ctx.is_root`, or [`SyncError`] on failure.
pub fn root_get_job_run<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    ctx: RootAdminContext,
    client: &mut AdminHttpClient<'_, H, K>,
    job_id: &str,
    run_id: &str,
) -> Result<RootJobRunDetail, SyncError> {
    ctx.require_root()?;
    validate_root_job_id(job_id)?;
    validate_path_segment(run_id, "runId")?;
    RootRequest::new(format!("/root/jobs/{job_id}/runs/{run_id}"))
        .get(client, parse_root_job_run_detail)
}

/// 14. Lists `RevenueCat` webhook events for one org via
///     `GET /root/organizations/{organization_id}/revenuecat-events`.
///
/// # Errors
/// Returns `403 root_access_required` if `!ctx.is_root`, or [`SyncError`] on failure.
#[cfg(feature = "billing")]
pub fn root_list_organization_revenuecat_events<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    ctx: RootAdminContext,
    client: &mut AdminHttpClient<'_, H, K>,
    organization_id: &str,
    cursor: Option<&str>,
    limit: Option<u32>,
) -> Result<RootOrganizationRevenuecatEventsPage, SyncError> {
    ctx.require_root()?;
    require_uuid_v4(organization_id, "organizationId")?;
    validate_limit_200(limit, "organization revenuecat events")?;
    RootRequest::new(format!(
        "/root/organizations/{organization_id}/revenuecat-events"
    ))
    .page(cursor, limit)
    .get(client, parse_root_org_revenuecat_events)
}

/// 15. Lists unmatched/ignored `RevenueCat` webhook events via
///     `GET /root/reports/revenuecat-events`.
///
/// # Errors
/// Returns `403 root_access_required` if `!ctx.is_root`, or [`SyncError`] on failure.
#[cfg(feature = "billing")]
pub fn root_list_revenuecat_events_report<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    ctx: RootAdminContext,
    client: &mut AdminHttpClient<'_, H, K>,
    cursor: Option<&str>,
    limit: Option<u32>,
    disposition: Option<RootRevenuecatDisposition>,
) -> Result<RootRevenuecatEventsReportPage, SyncError> {
    ctx.require_root()?;
    validate_limit_200(limit, "revenuecat report")?;
    RootRequest::new("/root/reports/revenuecat-events")
        .page(cursor, limit)
        .text(
            "disposition",
            disposition.map(RootRevenuecatDisposition::as_str),
        )
        .get(client, parse_root_revenuecat_report)
}

/// 16. Lists paged root audit trail events via `GET /root/audit-events`.
///
/// # Errors
/// Returns `403 root_access_required` if `!ctx.is_root`, or [`SyncError`] on failure.
pub fn root_list_audit_events<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    ctx: RootAdminContext,
    client: &mut AdminHttpClient<'_, H, K>,
    query: &RootAuditEventsQuery,
) -> Result<RootAuditEventsPage, SyncError> {
    ctx.require_root()?;
    validate_limit_200(query.limit, "audit events")?;
    if let Some(sid) = query.subject_id.as_deref() {
        require_uuid_v4(sid, "subjectId")?;
    }
    RootRequest::new("/root/audit-events")
        .page(query.cursor.as_deref(), query.limit)
        .text("subjectId", query.subject_id.as_deref())
        .get(client, parse_root_audit_events)
}
