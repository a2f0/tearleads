//! Root Admin endpoints for ops-health reports, scheduled jobs/runs,
//! RevenueCat webhook events, and paged root audit trail.

use tearleads_client::ports::{ClockPort, HttpPort};

use super::http::AdminHttpClient;
use super::root::{RootAdminContext, push_opt, push_opt_u32, require_uuid_v4, validate_limit_200};
use super::root_ops_parse::{
    parse_root_job_run_detail, parse_root_job_runs_page, parse_root_jobs_list,
    parse_root_ops_health,
};
use super::root_ops_types::{
    RootJobRunDetail, RootJobRunsPage, RootJobRunsQuery, RootJobsList, RootOpsHealthReport,
};
use super::root_parse::parse_root_audit_events;
#[cfg(feature = "billing")]
use super::root_parse::{parse_root_org_revenuecat_events, parse_root_revenuecat_report};
use super::root_types::{RootAuditEventsPage, RootAuditEventsQuery};
#[cfg(feature = "billing")]
use super::root_types::{
    RootOrganizationRevenuecatEventsPage, RootRevenuecatDisposition, RootRevenuecatEventsReportPage,
};
use super::wire::{push_query_param, validate_root_job_id};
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
    let resp = client.get_json("/root/reports/ops-health", true)?;
    parse_root_ops_health(&resp)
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
    let resp = client.get_json("/root/jobs", true)?;
    parse_root_jobs_list(&resp)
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
    let mut path = format!("/root/jobs/{job_id}/runs");
    push_opt(&mut path, "cursor", query.cursor.as_deref());
    push_opt_u32(&mut path, "limit", query.limit);
    if let Some(status) = query.status {
        push_query_param(&mut path, "status", status.as_str());
    }
    let resp = client.get_json(&path, true)?;
    parse_root_job_runs_page(&resp)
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
    let resp = client.get_json(&format!("/root/jobs/{job_id}/runs/{run_id}"), true)?;
    parse_root_job_run_detail(&resp)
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
    let mut path = format!("/root/organizations/{organization_id}/revenuecat-events");
    push_opt(&mut path, "cursor", cursor);
    push_opt_u32(&mut path, "limit", limit);
    let resp = client.get_json(&path, true)?;
    parse_root_org_revenuecat_events(&resp)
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
    let mut path = "/root/reports/revenuecat-events".to_owned();
    push_opt(&mut path, "cursor", cursor);
    push_opt_u32(&mut path, "limit", limit);
    if let Some(disp) = disposition {
        push_query_param(&mut path, "disposition", disp.as_str());
    }
    let resp = client.get_json(&path, true)?;
    parse_root_revenuecat_report(&resp)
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
    let mut path = "/root/audit-events".to_owned();
    push_opt(&mut path, "cursor", query.cursor.as_deref());
    push_opt_u32(&mut path, "limit", query.limit);
    push_opt(&mut path, "subjectId", query.subject_id.as_deref());
    let resp = client.get_json(&path, true)?;
    parse_root_audit_events(&resp)
}
