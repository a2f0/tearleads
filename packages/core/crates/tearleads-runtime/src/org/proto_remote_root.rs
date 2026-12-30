//! Typed Protobuf decoder for `tearleads.engine.v1.RemoteRootAdminRequest`.

use tearleads_engine::admin::root::{
    RootAuditEventsQuery, RootIdentitiesQuery, RootJobRunFilter, RootJobRunsQuery,
    RootOrganizationsQuery, RootPendingBlobDeletionsQuery,
};
use tearleads_proto::engine::v1::{
    RemoteRootAdminRequest, RootAdminOperation, RootJobRunStatusFilter,
};

use crate::org::commands_remote_root::{RootAdminOp, RootAdminSpec};
use crate::proto_dispatch::{EngineProtoError, require_opt_non_empty, validate_opt_non_empty};

fn decode_opt_owned(value: Option<&str>, field: &str) -> Result<Option<String>, EngineProtoError> {
    Ok(validate_opt_non_empty(value, field)?.map(str::to_owned))
}

fn decode_root_orgs_query(
    request: &RemoteRootAdminRequest,
) -> Result<RootOrganizationsQuery, EngineProtoError> {
    Ok(RootOrganizationsQuery {
        cursor: decode_opt_owned(request.cursor.as_deref(), "cursor")?,
        limit: request.limit,
        search: decode_opt_owned(request.search.as_deref(), "search")?,
    })
}

fn decode_root_job_run_status(raw: i32) -> Result<Option<RootJobRunFilter>, EngineProtoError> {
    match RootJobRunStatusFilter::try_from(raw) {
        Ok(RootJobRunStatusFilter::Unspecified) => Ok(None),
        Ok(RootJobRunStatusFilter::Running) => Ok(Some(RootJobRunFilter::Running)),
        Ok(RootJobRunStatusFilter::Succeeded) => Ok(Some(RootJobRunFilter::Succeeded)),
        Ok(RootJobRunStatusFilter::Failed) => Ok(Some(RootJobRunFilter::Failed)),
        Err(_) => Err(EngineProtoError::invalid_argument(format!(
            "unknown root job run status '{raw}'"
        ))),
    }
}

fn decode_root_admin_op(
    op: RootAdminOperation,
    request: &RemoteRootAdminRequest,
) -> Result<RootAdminOp, EngineProtoError> {
    match op {
        RootAdminOperation::Unspecified => Err(EngineProtoError::invalid_argument(
            "missing required 'operation' on RemoteRootAdminRequest",
        )),
        RootAdminOperation::ListIdentities => {
            Ok(RootAdminOp::ListIdentities(RootIdentitiesQuery {
                cursor: decode_opt_owned(request.cursor.as_deref(), "cursor")?,
                fingerprint: decode_opt_owned(request.fingerprint.as_deref(), "fingerprint")?,
                limit: request.limit,
                root_only: request.root_only,
                user_id: decode_opt_owned(request.user_id.as_deref(), "userId")?,
            }))
        }
        RootAdminOperation::GetIdentity => Ok(RootAdminOp::GetIdentity {
            user_id: require_opt_non_empty(request.user_id.as_deref(), "userId")?.to_owned(),
        }),
        RootAdminOperation::ListIdentityOrganizations => {
            Ok(RootAdminOp::ListIdentityOrganizations {
                user_id: require_opt_non_empty(request.user_id.as_deref(), "userId")?.to_owned(),
            })
        }
        RootAdminOperation::ListOrganizations => Ok(RootAdminOp::ListOrganizations(
            decode_root_orgs_query(request)?,
        )),
        RootAdminOperation::GetOrganization => Ok(RootAdminOp::GetOrganization {
            organization_id: require_opt_non_empty(
                request.organization_id.as_deref(),
                "organizationId",
            )?
            .to_owned(),
        }),
        RootAdminOperation::ListOrganizationIdentities => {
            Ok(RootAdminOp::ListOrganizationIdentities {
                organization_id: require_opt_non_empty(
                    request.organization_id.as_deref(),
                    "organizationId",
                )?
                .to_owned(),
                cursor: decode_opt_owned(request.cursor.as_deref(), "cursor")?,
                limit: request.limit,
            })
        }
        RootAdminOperation::GetOrganizationDataUsage => Ok(RootAdminOp::GetOrganizationDataUsage {
            organization_id: require_opt_non_empty(
                request.organization_id.as_deref(),
                "organizationId",
            )?
            .to_owned(),
        }),
        RootAdminOperation::ListDataUsageReport => Ok(RootAdminOp::ListDataUsageReport(
            decode_root_orgs_query(request)?,
        )),
        RootAdminOperation::ListPendingBlobDeletions => Ok(RootAdminOp::ListPendingBlobDeletions(
            RootPendingBlobDeletionsQuery {
                cursor: decode_opt_owned(request.cursor.as_deref(), "cursor")?,
                limit: request.limit,
                organization_id: decode_opt_owned(
                    request.organization_id.as_deref(),
                    "organizationId",
                )?,
            },
        )),
        RootAdminOperation::GetOpsHealthReport => Ok(RootAdminOp::GetOpsHealthReport),
        RootAdminOperation::ListJobs => Ok(RootAdminOp::ListJobs),
        RootAdminOperation::ListJobRuns => Ok(RootAdminOp::ListJobRuns {
            job_id: require_opt_non_empty(request.job_id.as_deref(), "jobId")?.to_owned(),
            query: RootJobRunsQuery {
                cursor: decode_opt_owned(request.cursor.as_deref(), "cursor")?,
                limit: request.limit,
                status: decode_root_job_run_status(request.status)?,
            },
        }),
        RootAdminOperation::GetJobRun => Ok(RootAdminOp::GetJobRun {
            job_id: require_opt_non_empty(request.job_id.as_deref(), "jobId")?.to_owned(),
            run_id: require_opt_non_empty(request.run_id.as_deref(), "runId")?.to_owned(),
        }),
        RootAdminOperation::ListAuditEvents => {
            Ok(RootAdminOp::ListAuditEvents(RootAuditEventsQuery {
                cursor: decode_opt_owned(request.cursor.as_deref(), "cursor")?,
                limit: request.limit,
                subject_id: decode_opt_owned(request.subject_id.as_deref(), "subjectId")?,
            }))
        }
        RootAdminOperation::SuspendIdentity => Ok(RootAdminOp::SuspendIdentity {
            user_id: require_opt_non_empty(request.user_id.as_deref(), "userId")?.to_owned(),
        }),
        RootAdminOperation::LiftIdentitySuspension => Ok(RootAdminOp::LiftIdentitySuspension {
            user_id: require_opt_non_empty(request.user_id.as_deref(), "userId")?.to_owned(),
        }),
    }
}

pub(crate) fn decode_remote_root_admin_request(
    request: &RemoteRootAdminRequest,
) -> Result<RootAdminSpec, EngineProtoError> {
    let operation = RootAdminOperation::try_from(request.operation).map_err(|_| {
        EngineProtoError::invalid_argument(format!(
            "unknown RemoteRootAdminRequest operation '{}'",
            request.operation
        ))
    })?;
    let op = decode_root_admin_op(operation, request)?;
    Ok(RootAdminSpec {
        is_root: request.is_root,
        op,
    })
}
