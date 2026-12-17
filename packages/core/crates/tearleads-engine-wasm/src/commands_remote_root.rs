//! Step-driven OSS Root Admin workflow dispatcher (`remoteRootAdmin`) covering
//! all 16 OSS `/root/*` endpoints behind fail-closed [`RootAdminContext`] gating.

use serde_json::Value;
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::root::{
    self, RootAdminContext, RootAuditEventsQuery, RootIdentitiesQuery, RootJobRunsQuery,
    RootOrganizationsQuery, RootPendingBlobDeletionsQuery,
};
use tearleads_engine::sync::SyncError;

use crate::commands_remote_org::parse_validated_json_body;
use crate::host_bridge::FixedClock;
use crate::sync_effects::StepHttpPort;

/// Parsed `/root/*` operation dispatch parameters.
#[derive(Debug)]
pub(crate) enum RootAdminOp {
    ListIdentities(RootIdentitiesQuery),
    GetIdentity {
        user_id: String,
    },
    ListIdentityOrganizations {
        user_id: String,
    },
    ListOrganizations(RootOrganizationsQuery),
    GetOrganization {
        organization_id: String,
    },
    ListOrganizationIdentities {
        organization_id: String,
        cursor: Option<String>,
        limit: Option<u32>,
    },
    GetOrganizationDataUsage {
        organization_id: String,
    },
    ListDataUsageReport(RootOrganizationsQuery),
    ListPendingBlobDeletions(RootPendingBlobDeletionsQuery),
    GetOpsHealthReport,
    ListJobs,
    ListJobRuns {
        job_id: String,
        query: RootJobRunsQuery,
    },
    GetJobRun {
        job_id: String,
        run_id: String,
    },
    ListAuditEvents(RootAuditEventsQuery),
    SuspendIdentity {
        user_id: String,
    },
    LiftIdentitySuspension {
        user_id: String,
    },
}

/// Parsed `remoteRootAdmin` specification carrying caller root context.
#[derive(Debug)]
pub(crate) struct RootAdminSpec {
    pub(crate) is_root: bool,
    pub(crate) op: RootAdminOp,
}

impl RootAdminSpec {
    pub(crate) const fn operation_name(&self) -> &'static str {
        match &self.op {
            RootAdminOp::ListIdentities(_) => "listIdentities",
            RootAdminOp::GetIdentity { .. } => "getIdentity",
            RootAdminOp::ListIdentityOrganizations { .. } => "listIdentityOrganizations",
            RootAdminOp::ListOrganizations(_) => "listOrganizations",
            RootAdminOp::GetOrganization { .. } => "getOrganization",
            RootAdminOp::ListOrganizationIdentities { .. } => "listOrganizationIdentities",
            RootAdminOp::GetOrganizationDataUsage { .. } => "getOrganizationDataUsage",
            RootAdminOp::ListDataUsageReport(_) => "listDataUsageReport",
            RootAdminOp::ListPendingBlobDeletions(_) => "listPendingBlobDeletions",
            RootAdminOp::GetOpsHealthReport => "getOpsHealthReport",
            RootAdminOp::ListJobs => "listJobs",
            RootAdminOp::ListJobRuns { .. } => "listJobRuns",
            RootAdminOp::GetJobRun { .. } => "getJobRun",
            RootAdminOp::ListAuditEvents(_) => "listAuditEvents",
            RootAdminOp::SuspendIdentity { .. } => "suspendIdentity",
            RootAdminOp::LiftIdentitySuspension { .. } => "liftIdentitySuspension",
        }
    }
}

/// Executes a root admin endpoint against dynamic port trait objects, running
/// full `tearleads-engine` root-context gating, path/query validation, and
/// response schema verification before returning the validated JSON payload.
pub(crate) fn execute_root_admin(
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    spec: &RootAdminSpec,
    last_ok_body: Option<&[u8]>,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let ctx = RootAdminContext::new(spec.is_root);
    match &spec.op {
        RootAdminOp::ListIdentities(q) => {
            let _ = root::root_list_identities(ctx, client, q)?;
        }
        RootAdminOp::GetIdentity { user_id } => {
            let _ = root::root_get_identity(ctx, client, user_id)?;
        }
        RootAdminOp::ListIdentityOrganizations { user_id } => {
            let _ = root::root_list_identity_organizations(ctx, client, user_id)?;
        }
        RootAdminOp::ListOrganizations(q) => {
            let _ = root::root_list_organizations(ctx, client, q)?;
        }
        RootAdminOp::GetOrganization { organization_id } => {
            let _ = root::root_get_organization(ctx, client, organization_id)?;
        }
        RootAdminOp::ListOrganizationIdentities {
            organization_id,
            cursor,
            limit,
        } => {
            let _ = root::root_list_organization_identities(
                ctx,
                client,
                organization_id,
                cursor.as_deref(),
                *limit,
            )?;
        }
        RootAdminOp::GetOrganizationDataUsage { organization_id } => {
            let _ = root::root_get_organization_data_usage(ctx, client, organization_id)?;
        }
        RootAdminOp::ListDataUsageReport(q) => {
            let _ = root::root_list_data_usage_report(ctx, client, q)?;
        }
        RootAdminOp::ListPendingBlobDeletions(q) => {
            let _ = root::root_list_pending_blob_deletions(ctx, client, q)?;
        }
        RootAdminOp::GetOpsHealthReport => {
            let _ = root::root_get_ops_health_report(ctx, client)?;
        }
        RootAdminOp::ListJobs => {
            let _ = root::root_list_jobs(ctx, client)?;
        }
        RootAdminOp::ListJobRuns { job_id, query } => {
            let _ = root::root_list_job_runs(ctx, client, job_id, query)?;
        }
        RootAdminOp::GetJobRun { job_id, run_id } => {
            let _ = root::root_get_job_run(ctx, client, job_id, run_id)?;
        }
        RootAdminOp::ListAuditEvents(q) => {
            let _ = root::root_list_audit_events(ctx, client, q)?;
        }
        RootAdminOp::SuspendIdentity { user_id } => {
            let _ = root::root_suspend_identity(ctx, client, user_id)?;
        }
        RootAdminOp::LiftIdentitySuspension { user_id } => {
            let _ = root::root_lift_identity_suspension(ctx, client, user_id)?;
        }
    }
    Ok((parse_validated_json_body(last_ok_body)?, Vec::new()))
}
