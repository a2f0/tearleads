//! Tests for typed `org.proto` (`category_breakdown`) and typed OSS
//! `RemoteRootAdminRequest` Protobuf handlers.

use serde_json::json;
use tearleads_client::repos::org_ops::{
    OrganizationDataUsageSnapshot, save_org_data_usage_snapshot,
};
use tearleads_proto::engine::v1::{
    GetOrgReadModelRequest, GetOrgReadModelResponse, OrgDeviceDocumentUsageCategory,
    RemoteRootAdminRequest, RootAdminOperation,
};
use tearleads_proto::v1::ErrorCode;

use crate::host_bridge::HostStoragePort;
use crate::tests_proto_containers::{TestRes, boot_root};
use crate::tests_proto_dispatch::ProtoHarness;
use crate::tests_proto_sync_remote::init_authed_sync;

#[test]
fn org_service_typed_category_breakdown_round_trips() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    let _ = boot_root(&mut h, "root-typed-org", "org-typed")?;

    save_org_data_usage_snapshot(
        &mut HostStoragePort::new(&h.host),
        &OrganizationDataUsageSnapshot {
            organization_id: "org-typed".to_owned(),
            requester_user_id: "user-1".to_owned(),
            projection_version: 1,
            blob_count: 2,
            blob_byte_length: 1024,
            document_byte_length: 512,
            document_count: 3,
            document_update_count: 7,
            total_byte_length: 1536,
            category_breakdown_json: json!([
                { "category": "user", "byteLength": 512, "documentCount": 3, "updateCount": 7 },
                { "category": "rosterProfiles", "byteLength": 64, "documentCount": 1, "updateCount": 1 }
            ])
            .to_string(),
            refreshed_at: "2026-07-01T00:00:00.000Z".to_owned(),
        },
    )?;
    let rm: GetOrgReadModelResponse = h.call(
        "tearleads.engine.v1.EngineOrgService/GetOrgReadModel",
        &GetOrgReadModelRequest {
            organization_id: "org-typed".to_owned(),
            requester_user_id: Some("user-1".to_owned()),
        },
    )?;
    let usage = rm
        .read_model
        .and_then(|model| model.data_usage)
        .ok_or("expected data_usage in OrgReadModel")?;
    assert_eq!(usage.category_breakdown.len(), 2);
    assert_eq!(
        usage.category_breakdown[0].category,
        OrgDeviceDocumentUsageCategory::User as i32
    );
    assert_eq!(usage.category_breakdown[0].byte_length, 512);
    assert_eq!(usage.category_breakdown[0].document_count, 3);
    assert_eq!(usage.category_breakdown[0].update_count, 7);
    assert_eq!(
        usage.category_breakdown[1].category,
        OrgDeviceDocumentUsageCategory::RosterProfiles as i32
    );
    Ok(())
}

#[test]
fn remote_root_admin_validates_typed_operation_and_required_fields() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    init_authed_sync(&mut h)?;

    let rpc = "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteRootAdmin";
    h.expect_err(
        rpc,
        &RemoteRootAdminRequest::default(),
        ErrorCode::InvalidArgument,
    )?;

    let mut missing_user = RemoteRootAdminRequest::default();
    missing_user.is_root = true;
    missing_user.operation = RootAdminOperation::GetIdentity.into();
    h.expect_err(rpc, &missing_user, ErrorCode::InvalidArgument)?;

    let mut missing_run = RemoteRootAdminRequest::default();
    missing_run.is_root = true;
    missing_run.operation = RootAdminOperation::GetJobRun.into();
    missing_run.job_id = Some("job-1".to_owned());
    h.expect_err(rpc, &missing_run, ErrorCode::InvalidArgument)?;

    let mut bad_status = RemoteRootAdminRequest::default();
    bad_status.is_root = true;
    bad_status.operation = RootAdminOperation::ListJobRuns.into();
    bad_status.job_id = Some("job-1".to_owned());
    bad_status.status = 99;
    h.expect_err(rpc, &bad_status, ErrorCode::InvalidArgument)?;
    Ok(())
}
