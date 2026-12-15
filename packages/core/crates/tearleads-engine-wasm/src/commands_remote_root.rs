//! Step-driven Root Admin workflow dispatcher (`remoteRootAdmin`) covering all
//! 18 `/root/*` endpoints behind fail-closed [`RootAdminContext`] gating.

use serde_json::Value;
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::root::{
    RootAdminContext, RootAuditEventsQuery, RootIdentitiesQuery, RootJobRunFilter,
    RootJobRunsQuery, RootOrganizationsQuery, RootPendingBlobDeletionsQuery, root_get_identity,
    root_get_job_run, root_get_ops_health_report, root_get_organization,
    root_get_organization_data_usage, root_lift_identity_suspension, root_list_audit_events,
    root_list_data_usage_report, root_list_identities, root_list_identity_organizations,
    root_list_job_runs, root_list_jobs, root_list_organization_identities, root_list_organizations,
    root_list_pending_blob_deletions, root_suspend_identity,
};
#[cfg(feature = "billing")]
use tearleads_engine::admin::root::{
    RootRevenuecatDisposition, root_list_organization_revenuecat_events,
    root_list_revenuecat_events_report,
};
use tearleads_engine::sync::SyncError;

use crate::commands::{opt_str, req_str};
use crate::commands_remote_org::parse_validated_json_body;
use crate::host_bridge::FixedClock;
use crate::remote_tape::{opt_bool_tri, opt_u32};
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
    #[cfg(feature = "billing")]
    ListOrganizationRevenuecatEvents {
        organization_id: String,
        cursor: Option<String>,
        limit: Option<u32>,
    },
    #[cfg(feature = "billing")]
    ListRevenuecatEventsReport {
        cursor: Option<String>,
        limit: Option<u32>,
        disposition: Option<RootRevenuecatDisposition>,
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
            #[cfg(feature = "billing")]
            RootAdminOp::ListOrganizationRevenuecatEvents { .. } => {
                "listOrganizationRevenuecatEvents"
            }
            #[cfg(feature = "billing")]
            RootAdminOp::ListRevenuecatEventsReport { .. } => "listRevenuecatEventsReport",
            RootAdminOp::ListAuditEvents(_) => "listAuditEvents",
            RootAdminOp::SuspendIdentity { .. } => "suspendIdentity",
            RootAdminOp::LiftIdentitySuspension { .. } => "liftIdentitySuspension",
        }
    }
}

#[inline(never)]
fn parse_orgs_query(params: &Value) -> Result<RootOrganizationsQuery, (&'static str, String)> {
    Ok(RootOrganizationsQuery {
        cursor: opt_str(params, "cursor")?.map(str::to_owned),
        limit: opt_u32(params, "limit")?,
        search: opt_str(params, "search")?.map(str::to_owned),
    })
}

#[inline(never)]
fn parse_root_ops_and_audit_op(
    operation: &str,
    params: &Value,
) -> Result<RootAdminOp, (&'static str, String)> {
    match operation {
        "getOpsHealthReport" => Ok(RootAdminOp::GetOpsHealthReport),
        "listJobs" => Ok(RootAdminOp::ListJobs),
        "listJobRuns" => {
            let status = match opt_str(params, "status")? {
                None => None,
                Some("running") => Some(RootJobRunFilter::Running),
                Some("succeeded") => Some(RootJobRunFilter::Succeeded),
                Some("failed") => Some(RootJobRunFilter::Failed),
                Some(other) => {
                    return Err((
                        "invalid_params",
                        format!("unknown root job run status '{other}'"),
                    ));
                }
            };
            Ok(RootAdminOp::ListJobRuns {
                job_id: req_str(params, "jobId")?.to_owned(),
                query: RootJobRunsQuery {
                    cursor: opt_str(params, "cursor")?.map(str::to_owned),
                    limit: opt_u32(params, "limit")?,
                    status,
                },
            })
        }
        "getJobRun" => Ok(RootAdminOp::GetJobRun {
            job_id: req_str(params, "jobId")?.to_owned(),
            run_id: req_str(params, "runId")?.to_owned(),
        }),
        #[cfg(feature = "billing")]
        "listOrganizationRevenuecatEvents" => Ok(RootAdminOp::ListOrganizationRevenuecatEvents {
            organization_id: req_str(params, "organizationId")?.to_owned(),
            cursor: opt_str(params, "cursor")?.map(str::to_owned),
            limit: opt_u32(params, "limit")?,
        }),
        #[cfg(feature = "billing")]
        "listRevenuecatEventsReport" => {
            let disposition = match opt_str(params, "disposition")? {
                None => None,
                Some("unmatched") => Some(RootRevenuecatDisposition::Unmatched),
                Some("ignored") => Some(RootRevenuecatDisposition::Ignored),
                Some("both") => Some(RootRevenuecatDisposition::Both),
                Some(other) => {
                    return Err((
                        "invalid_params",
                        format!("unknown revenuecat disposition '{other}'"),
                    ));
                }
            };
            Ok(RootAdminOp::ListRevenuecatEventsReport {
                cursor: opt_str(params, "cursor")?.map(str::to_owned),
                limit: opt_u32(params, "limit")?,
                disposition,
            })
        }
        "listAuditEvents" => Ok(RootAdminOp::ListAuditEvents(RootAuditEventsQuery {
            cursor: opt_str(params, "cursor")?.map(str::to_owned),
            limit: opt_u32(params, "limit")?,
            subject_id: opt_str(params, "subjectId")?.map(str::to_owned),
        })),
        "suspendIdentity" => Ok(RootAdminOp::SuspendIdentity {
            user_id: req_str(params, "userId")?.to_owned(),
        }),
        "liftIdentitySuspension" => Ok(RootAdminOp::LiftIdentitySuspension {
            user_id: req_str(params, "userId")?.to_owned(),
        }),
        other => Err((
            "invalid_params",
            format!("unknown remoteRootAdmin operation '{other}'"),
        )),
    }
}

/// Parses and validates `remoteRootAdmin` command parameters.
pub(crate) fn parse_root_admin_spec(
    params: &Value,
) -> Result<RootAdminSpec, (&'static str, String)> {
    let is_root = params
        .get("isRoot")
        .and_then(Value::as_bool)
        .ok_or_else(|| {
            crate::cmd_errors::err_msg("invalid_params", "'isRoot' must be a boolean")
        })?;
    let op = match req_str(params, "operation")? {
        "listIdentities" => RootAdminOp::ListIdentities(RootIdentitiesQuery {
            cursor: opt_str(params, "cursor")?.map(str::to_owned),
            fingerprint: opt_str(params, "fingerprint")?.map(str::to_owned),
            limit: opt_u32(params, "limit")?,
            root_only: opt_bool_tri(params, "rootOnly")?,
            user_id: opt_str(params, "userId")?.map(str::to_owned),
        }),
        "getIdentity" => RootAdminOp::GetIdentity {
            user_id: req_str(params, "userId")?.to_owned(),
        },
        "listIdentityOrganizations" => RootAdminOp::ListIdentityOrganizations {
            user_id: req_str(params, "userId")?.to_owned(),
        },
        "listOrganizations" => RootAdminOp::ListOrganizations(parse_orgs_query(params)?),
        "getOrganization" => RootAdminOp::GetOrganization {
            organization_id: req_str(params, "organizationId")?.to_owned(),
        },
        "listOrganizationIdentities" => RootAdminOp::ListOrganizationIdentities {
            organization_id: req_str(params, "organizationId")?.to_owned(),
            cursor: opt_str(params, "cursor")?.map(str::to_owned),
            limit: opt_u32(params, "limit")?,
        },
        "getOrganizationDataUsage" => RootAdminOp::GetOrganizationDataUsage {
            organization_id: req_str(params, "organizationId")?.to_owned(),
        },
        "listDataUsageReport" => RootAdminOp::ListDataUsageReport(parse_orgs_query(params)?),
        "listPendingBlobDeletions" => {
            RootAdminOp::ListPendingBlobDeletions(RootPendingBlobDeletionsQuery {
                cursor: opt_str(params, "cursor")?.map(str::to_owned),
                limit: opt_u32(params, "limit")?,
                organization_id: opt_str(params, "organizationId")?.map(str::to_owned),
            })
        }
        other => parse_root_ops_and_audit_op(other, params)?,
    };
    Ok(RootAdminSpec { is_root, op })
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
            let _ = root_list_identities(ctx, client, q)?;
        }
        RootAdminOp::GetIdentity { user_id } => {
            let _ = root_get_identity(ctx, client, user_id)?;
        }
        RootAdminOp::ListIdentityOrganizations { user_id } => {
            let _ = root_list_identity_organizations(ctx, client, user_id)?;
        }
        RootAdminOp::ListOrganizations(q) => {
            let _ = root_list_organizations(ctx, client, q)?;
        }
        RootAdminOp::GetOrganization { organization_id } => {
            let _ = root_get_organization(ctx, client, organization_id)?;
        }
        RootAdminOp::ListOrganizationIdentities {
            organization_id,
            cursor,
            limit,
        } => {
            let _ = root_list_organization_identities(
                ctx,
                client,
                organization_id,
                cursor.as_deref(),
                *limit,
            )?;
        }
        RootAdminOp::GetOrganizationDataUsage { organization_id } => {
            let _ = root_get_organization_data_usage(ctx, client, organization_id)?;
        }
        RootAdminOp::ListDataUsageReport(q) => {
            let _ = root_list_data_usage_report(ctx, client, q)?;
        }
        RootAdminOp::ListPendingBlobDeletions(q) => {
            let _ = root_list_pending_blob_deletions(ctx, client, q)?;
        }
        RootAdminOp::GetOpsHealthReport => {
            let _ = root_get_ops_health_report(ctx, client)?;
        }
        RootAdminOp::ListJobs => {
            let _ = root_list_jobs(ctx, client)?;
        }
        RootAdminOp::ListJobRuns { job_id, query } => {
            let _ = root_list_job_runs(ctx, client, job_id, query)?;
        }
        RootAdminOp::GetJobRun { job_id, run_id } => {
            let _ = root_get_job_run(ctx, client, job_id, run_id)?;
        }
        #[cfg(feature = "billing")]
        RootAdminOp::ListOrganizationRevenuecatEvents {
            organization_id,
            cursor,
            limit,
        } => {
            let _ = root_list_organization_revenuecat_events(
                ctx,
                client,
                organization_id,
                cursor.as_deref(),
                *limit,
            )?;
        }
        #[cfg(feature = "billing")]
        RootAdminOp::ListRevenuecatEventsReport {
            cursor,
            limit,
            disposition,
        } => {
            let _ = root_list_revenuecat_events_report(
                ctx,
                client,
                cursor.as_deref(),
                *limit,
                *disposition,
            )?;
        }
        RootAdminOp::ListAuditEvents(q) => {
            let _ = root_list_audit_events(ctx, client, q)?;
        }
        RootAdminOp::SuspendIdentity { user_id } => {
            let _ = root_suspend_identity(ctx, client, user_id)?;
        }
        RootAdminOp::LiftIdentitySuspension { user_id } => {
            let _ = root_lift_identity_suspension(ctx, client, user_id)?;
        }
    }
    Ok((parse_validated_json_body(last_ok_body)?, Vec::new()))
}
