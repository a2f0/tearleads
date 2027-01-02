//! The `/root` endpoints of the API: what each operation asks for, and who may ask. The
//! answers stay JSON, because callers only pass them on, and they are checked against
//! [`super::root_answers`] first.

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpMethod, HttpPort};

use super::pending_blobs::{PendingBlobDeletionsQuery, validate_pending_blob_deletions_query};
use super::root_answers as answers;
#[cfg(feature = "billing")]
use super::root_billing_answers::{ORGANIZATION_REVENUECAT_EVENTS, REVENUECAT_REPORT};
use super::root_http::RootRequest;
use super::wire::{is_uuid_v4, validate_root_job_id};
use crate::sync::http::SyncHttpClient;
use crate::sync::{SyncError, validate_path_segment};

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

    fn require_root(self) -> Result<(), SyncError> {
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

/// Query filters for `GET /root/identities`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RootIdentitiesQuery {
    /// Opaque pagination cursor.
    pub cursor: Option<String>,
    /// Signing key fingerprint prefix (`8..=64` lowercase hex).
    pub fingerprint: Option<String>,
    /// Page size (`1..=200`).
    pub limit: Option<u32>,
    /// Filter to root identities only.
    pub root_only: Option<bool>,
    /// Exact user `UUIDv4` filter.
    pub user_id: Option<String>,
}

/// Query filters for `GET /root/organizations` and `GET /root/reports/data-usage`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RootOrganizationsQuery {
    /// Opaque pagination cursor.
    pub cursor: Option<String>,
    /// Page size (`1..=200`).
    pub limit: Option<u32>,
    /// Search prefix (max 200 chars).
    pub search: Option<String>,
}

/// Query filters for `GET /root/blobs/pending-deletion`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RootPendingBlobDeletionsQuery {
    /// Opaque pagination cursor (`1..=512` bytes).
    pub cursor: Option<String>,
    /// Page size (`1..=100`).
    pub limit: Option<u32>,
    /// Optional organization `UUIDv4` filter.
    pub organization_id: Option<String>,
}

/// Query filters for `GET /root/jobs/{jobId}/runs`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RootJobRunsQuery {
    /// Opaque pagination cursor.
    pub cursor: Option<String>,
    /// Page size (`1..=200`).
    pub limit: Option<u32>,
    /// Optional status filter.
    pub status: Option<RootJobRunFilter>,
}

/// Query filters for `GET /root/audit-events`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RootAuditEventsQuery {
    /// Opaque pagination cursor.
    pub cursor: Option<String>,
    /// Page size (`1..=200`).
    pub limit: Option<u32>,
    /// Optional subject `UUIDv4` filter.
    pub subject_id: Option<String>,
}

/// Which runs of a scheduled job to list.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RootJobRunFilter {
    /// Those that have not finished (`"running"`).
    Running,
    /// Those that succeeded (`"succeeded"`).
    Succeeded,
    /// Those that failed (`"failed"`).
    Failed,
}

/// An operation of the root console. Identifiers of users and organizations are
/// `UUIDv4`, and page sizes `1..=200` (`1..=100` for pending blob deletions).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RootAdminOp {
    /// `GET /root/identities`
    ListIdentities(RootIdentitiesQuery),
    /// `GET /root/identities/{userId}`, with the identity's live sessions.
    GetIdentity {
        /// Whose.
        user_id: String,
    },
    /// `GET /root/identities/{userId}/organizations`
    ListIdentityOrganizations {
        /// Whose.
        user_id: String,
    },
    /// `GET /root/organizations`
    ListOrganizations(RootOrganizationsQuery),
    /// `GET /root/organizations/{organizationId}`
    GetOrganization {
        /// Which one.
        organization_id: String,
    },
    /// `GET /root/organizations/{organizationId}/identities`
    ListOrganizationIdentities {
        /// Whose roster.
        organization_id: String,
        /// Opaque pagination cursor.
        cursor: Option<String>,
        /// Page size.
        limit: Option<u32>,
    },
    /// `GET /root/organizations/{organizationId}/data-usage`
    GetOrganizationDataUsage {
        /// Whose.
        organization_id: String,
    },
    /// `GET /root/reports/data-usage`
    ListDataUsageReport(RootOrganizationsQuery),
    /// `GET /root/blobs/pending-deletion`, of all organizations or one.
    ListPendingBlobDeletions(RootPendingBlobDeletionsQuery),
    /// `GET /root/reports/ops-health`
    GetOpsHealthReport,
    /// `GET /root/jobs`
    ListJobs,
    /// `GET /root/jobs/{jobId}/runs`
    ListJobRuns {
        /// Whose runs.
        job_id: String,
        /// Which ones.
        query: RootJobRunsQuery,
    },
    /// `GET /root/jobs/{jobId}/runs/{runId}`
    GetJobRun {
        /// The job that ran.
        job_id: String,
        /// Which run.
        run_id: String,
    },
    /// `GET /root/audit-events`
    ListAuditEvents(RootAuditEventsQuery),
    /// `PUT /root/identities/{userId}/suspension`. Also revokes the identity's sessions.
    SuspendIdentity {
        /// Whom.
        user_id: String,
    },
    /// `DELETE /root/identities/{userId}/suspension`
    LiftIdentitySuspension {
        /// Whose.
        user_id: String,
    },
}

/// Which stored `RevenueCat` webhook deliveries to report.
#[cfg(feature = "billing")]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RootRevenuecatDisposition {
    /// Deliveries matching no organization (`"unmatched"`).
    Unmatched,
    /// Deliveries ignored by the webhook handler (`"ignored"`).
    Ignored,
    /// Both unmatched and ignored (`"both"`).
    Both,
}

/// An operation of the root console on stored `RevenueCat` webhook deliveries.
#[cfg(feature = "billing")]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RootBillingAdminOp {
    /// `GET /root/organizations/{organizationId}/revenuecat-events`
    ListOrganizationRevenuecatEvents {
        /// Whose.
        organization_id: String,
        /// Opaque pagination cursor.
        cursor: Option<String>,
        /// Page size (`1..=200`).
        limit: Option<u32>,
    },
    /// `GET /root/reports/revenuecat-events`
    ListRevenuecatEventsReport {
        /// Opaque pagination cursor.
        cursor: Option<String>,
        /// Page size (`1..=200`).
        limit: Option<u32>,
        /// Which ones.
        disposition: Option<RootRevenuecatDisposition>,
    },
}

/// Runs an operation of the root console and returns the checked answer.
///
/// # Errors
/// Returns `403 root_access_required` if `!ctx.is_root`, or [`SyncError`] on
/// invalid parameters, HTTP failure, or a malformed answer.
pub fn root_admin<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    ctx: RootAdminContext,
    client: &mut SyncHttpClient<'_, H, K>,
    op: &RootAdminOp,
) -> Result<Value, SyncError> {
    ctx.require_root()?;
    root_request(op)?.send(client)
}

/// Runs a `RevenueCat` operation of the root console and returns the checked answer.
///
/// # Errors
/// Like [`root_admin`].
#[cfg(feature = "billing")]
pub fn root_billing_admin<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    ctx: RootAdminContext,
    client: &mut SyncHttpClient<'_, H, K>,
    op: &RootBillingAdminOp,
) -> Result<Value, SyncError> {
    ctx.require_root()?;
    root_billing_request(op)?.send(client)
}

fn root_request(op: &RootAdminOp) -> Result<RootRequest, SyncError> {
    Ok(match op {
        RootAdminOp::ListIdentities(query) => identities_request(query)?,
        RootAdminOp::GetIdentity { user_id } => {
            RootRequest::get(identity_path(user_id, "")?, &answers::IDENTITY_DETAIL)
        }
        RootAdminOp::ListIdentityOrganizations { user_id } => RootRequest::get(
            identity_path(user_id, "/organizations")?,
            &answers::IDENTITY_ORGANIZATIONS,
        ),
        RootAdminOp::ListOrganizations(query) => {
            let request = RootRequest::get("/root/organizations", &answers::ORGANIZATIONS);
            search_organizations(request, query)?
        }
        RootAdminOp::GetOrganization { organization_id } => RootRequest::get(
            organization_path(organization_id, "")?,
            &answers::ORGANIZATION_DETAIL,
        ),
        RootAdminOp::ListOrganizationIdentities {
            organization_id,
            cursor,
            limit,
        } => {
            let path = organization_path(organization_id, "/identities")?;
            check_limit(*limit, "organization identities")?;
            RootRequest::get(path, &answers::ORGANIZATION_IDENTITIES)
                .page(cursor.as_deref(), *limit)
        }
        RootAdminOp::GetOrganizationDataUsage { organization_id } => RootRequest::get(
            organization_path(organization_id, "/data-usage")?,
            &answers::DATA_USAGE,
        ),
        RootAdminOp::ListDataUsageReport(query) => {
            let request = RootRequest::get("/root/reports/data-usage", &answers::DATA_USAGE_REPORT);
            search_organizations(request, query)?
        }
        RootAdminOp::ListPendingBlobDeletions(query) => pending_blobs_request(query)?,
        RootAdminOp::GetOpsHealthReport => {
            RootRequest::get("/root/reports/ops-health", &answers::OPS_HEALTH)
        }
        RootAdminOp::ListJobs => RootRequest::get("/root/jobs", &answers::JOBS),
        RootAdminOp::ListJobRuns { job_id, query } => {
            validate_root_job_id(job_id)?;
            check_limit(query.limit, "job runs")?;
            RootRequest::get(format!("/root/jobs/{job_id}/runs"), &answers::JOB_RUNS)
                .page(query.cursor.as_deref(), query.limit)
                .text("status", query.status.map(job_run_status))
        }
        RootAdminOp::GetJobRun { job_id, run_id } => {
            validate_root_job_id(job_id)?;
            validate_path_segment(run_id, "runId")?;
            RootRequest::get(
                format!("/root/jobs/{job_id}/runs/{run_id}"),
                &answers::JOB_RUN_DETAIL,
            )
        }
        RootAdminOp::ListAuditEvents(query) => audit_events_request(query)?,
        RootAdminOp::SuspendIdentity { user_id } => suspension(HttpMethod::Put, user_id)?,
        RootAdminOp::LiftIdentitySuspension { user_id } => suspension(HttpMethod::Delete, user_id)?,
    })
}

#[cfg(feature = "billing")]
fn root_billing_request(op: &RootBillingAdminOp) -> Result<RootRequest, SyncError> {
    Ok(match op {
        RootBillingAdminOp::ListOrganizationRevenuecatEvents {
            organization_id,
            cursor,
            limit,
        } => {
            let path = organization_path(organization_id, "/revenuecat-events")?;
            check_limit(*limit, "organization revenuecat events")?;
            RootRequest::get(path, &ORGANIZATION_REVENUECAT_EVENTS).page(cursor.as_deref(), *limit)
        }
        RootBillingAdminOp::ListRevenuecatEventsReport {
            cursor,
            limit,
            disposition,
        } => {
            check_limit(*limit, "revenuecat report")?;
            let disposition = disposition.map(|disposition| match disposition {
                RootRevenuecatDisposition::Unmatched => "unmatched",
                RootRevenuecatDisposition::Ignored => "ignored",
                RootRevenuecatDisposition::Both => "both",
            });
            RootRequest::get("/root/reports/revenuecat-events", &REVENUECAT_REPORT)
                .page(cursor.as_deref(), *limit)
                .text("disposition", disposition)
        }
    })
}

fn identities_request(query: &RootIdentitiesQuery) -> Result<RootRequest, SyncError> {
    check_limit(query.limit, "identities")?;
    if let Some(fingerprint) = query.fingerprint.as_deref() {
        let is_hex = fingerprint
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'));
        if !(8..=64).contains(&fingerprint.len()) || !is_hex {
            return Err(SyncError::protocol(
                "root identities fingerprint must be 8..=64 lowercase hex chars",
            ));
        }
    }
    if let Some(user_id) = query.user_id.as_deref() {
        require_uuid_v4(user_id, "userId")?;
    }
    let root_only = query
        .root_only
        .map(|root_only| if root_only { "true" } else { "false" });
    Ok(RootRequest::get("/root/identities", &answers::IDENTITIES)
        .text("cursor", query.cursor.as_deref())
        .text("fingerprint", query.fingerprint.as_deref())
        .limit(query.limit)
        .text("rootOnly", root_only)
        .text("userId", query.user_id.as_deref()))
}

fn pending_blobs_request(query: &RootPendingBlobDeletionsQuery) -> Result<RootRequest, SyncError> {
    validate_pending_blob_deletions_query(&PendingBlobDeletionsQuery {
        cursor: query.cursor.clone(),
        limit: query.limit,
    })?;
    let organization_id = query.organization_id.as_deref();
    if let Some(organization_id) = organization_id {
        require_uuid_v4(organization_id, "organizationId")?;
    }
    Ok(RootRequest::get(
        "/root/blobs/pending-deletion",
        &answers::PENDING_BLOB_DELETIONS,
    )
    .page(query.cursor.as_deref(), query.limit)
    .text("organizationId", organization_id))
}

fn audit_events_request(query: &RootAuditEventsQuery) -> Result<RootRequest, SyncError> {
    check_limit(query.limit, "audit events")?;
    let subject_id = query.subject_id.as_deref();
    if let Some(subject_id) = subject_id {
        require_uuid_v4(subject_id, "subjectId")?;
    }
    Ok(
        RootRequest::get("/root/audit-events", &answers::AUDIT_EVENTS)
            .page(query.cursor.as_deref(), query.limit)
            .text("subjectId", subject_id),
    )
}

fn suspension(method: HttpMethod, user_id: &str) -> Result<RootRequest, SyncError> {
    let path = identity_path(user_id, "/suspension")?;
    Ok(RootRequest::new(
        method,
        path,
        &answers::IDENTITY_SUSPENSION,
    ))
}

const fn job_run_status(filter: RootJobRunFilter) -> &'static str {
    match filter {
        RootJobRunFilter::Running => "running",
        RootJobRunFilter::Succeeded => "succeeded",
        RootJobRunFilter::Failed => "failed",
    }
}

fn identity_path(user_id: &str, rest: &str) -> Result<String, SyncError> {
    require_uuid_v4(user_id, "userId")?;
    Ok(format!("/root/identities/{user_id}{rest}"))
}

fn organization_path(organization_id: &str, rest: &str) -> Result<String, SyncError> {
    require_uuid_v4(organization_id, "organizationId")?;
    Ok(format!("/root/organizations/{organization_id}{rest}"))
}

fn require_uuid_v4(value: &str, label: &str) -> Result<(), SyncError> {
    if is_uuid_v4(value) {
        Ok(())
    } else {
        Err(SyncError::Protocol(format!(
            "root {label} must be a UUIDv4"
        )))
    }
}

fn check_limit(limit: Option<u32>, label: &str) -> Result<(), SyncError> {
    match limit {
        Some(limit) if !(1..=200).contains(&limit) => Err(SyncError::Protocol(format!(
            "root {label} limit {limit} must be in 1..=200"
        ))),
        _ => Ok(()),
    }
}

fn search_organizations(
    request: RootRequest,
    query: &RootOrganizationsQuery,
) -> Result<RootRequest, SyncError> {
    check_limit(query.limit, "organizations")?;
    let search = query.search.as_deref();
    if search.is_some_and(|search| search.chars().count() > 200) {
        return Err(SyncError::protocol(
            "root organizations search exceeds 200 chars",
        ));
    }
    Ok(request
        .page(query.cursor.as_deref(), query.limit)
        .text("search", search))
}
