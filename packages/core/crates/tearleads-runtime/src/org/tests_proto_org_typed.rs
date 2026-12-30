//! Tests for typed `org.proto` (`category_breakdown`) and typed OSS
//! `RemoteRootAdminRequest` Protobuf handlers.

#[path = "tests_org_view.rs"]
mod tests_org_view;

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::org_ops::{
    OrganizationDataUsageSnapshot, save_org_data_usage_snapshot,
};
use tearleads_client::repos::org_read_model::{
    ApplyOrgReadModelInput, ApplyOrgReadModelOutcome, OrgContainerGrantRow,
    OrgContainerGrantSubject, OrgDirectoryUserRow, OrgDirectoryUserStatus, OrgGroupRow,
    OrgReadModelMode, OrgReadModelStateRow, apply_org_read_model_response,
};
use tearleads_client::repos::own_device_labels::{OwnDeviceLabelRecord, replace_own_device_labels};
use tearleads_proto::engine::v1::{
    GetOrgReadModelRequest, GetOrgReadModelResponse, OrgDeviceDocumentUsageCategory,
    RemoteRootAdminRequest, RemoteRootAdminResponse, RemoteWorkflowKind,
    ResolveDisplayIdentitiesRequest, ResolveDisplayIdentitiesResponse, RootAdminOperation,
    SyncDeliverHttpResponseRequest, SyncDeliverHttpResponseResponse, SyncHttpHeader,
    SyncHttpMethod, host_effect, sync_workflow_result,
};
use tearleads_proto::v1::ErrorCode;

use crate::containers::tests_proto_containers::{TestRes, boot_root};
use crate::host_bridge::HostStoragePort;
use crate::sync::tests_proto_sync_remote::init_authed_sync;
use crate::tests_proto_dispatch::ProtoHarness;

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

#[test]
fn remote_root_admin_fails_closed_for_non_root_and_dispatches_for_root() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    init_authed_sync(&mut h)?;

    let rpc = "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteRootAdmin";
    let mut denied_req = RemoteRootAdminRequest::default();
    denied_req.is_root = false;
    denied_req.operation = RootAdminOperation::ListJobs.into();
    let denied: RemoteRootAdminResponse = h.call(rpc, &denied_req)?;
    let denied_status = denied.status.ok_or("expected denied status")?;
    assert!(
        denied_status.effects.is_empty(),
        "non-root call must emit zero HTTP effects"
    );
    let Some(sync_workflow_result::Result::RemoteWorkflow(root_wf)) =
        denied_status.last_workflow_result.and_then(|w| w.result)
    else {
        return Err("expected denied RemoteWorkflow result".into());
    };
    assert_eq!(root_wf.kind, i32::from(RemoteWorkflowKind::RemoteRootAdmin));
    assert!(!root_wf.ok);
    assert_eq!(root_wf.status, Some(403));
    assert_eq!(root_wf.error_code.as_deref(), Some("root_access_required"));

    let mut allow_req = RemoteRootAdminRequest::default();
    allow_req.is_root = true;
    allow_req.operation = RootAdminOperation::ListJobs.into();
    let started: RemoteRootAdminResponse = h.call(rpc, &allow_req)?;
    let send_http = started
        .status
        .as_ref()
        .and_then(|s| {
            s.effects.iter().find_map(|e| match &e.effect {
                Some(host_effect::Effect::SendHttp(http)) => Some(http),
                _ => None,
            })
        })
        .ok_or("expected SendHttp effect for listJobs")?;
    assert_eq!(send_http.method, i32::from(SyncHttpMethod::Get));
    assert!(send_http.url.ends_with("/root/jobs"));

    let deliver = SyncDeliverHttpResponseRequest {
        request_id: send_http.request_id,
        status: 200,
        headers: vec![SyncHttpHeader {
            name: "content-type".to_owned(),
            value: "application/json".to_owned(),
        }],
        body: br#"{"generatedAt":"2026-04-01T00:00:00.000Z","jobs":[]}"#.to_vec(),
    };
    let done: SyncDeliverHttpResponseResponse = h.call(
        "tearleads.engine.v1.EngineSyncService/SyncDeliverHttpResponse",
        &deliver,
    )?;
    let Some(sync_workflow_result::Result::RemoteWorkflow(jobs_wf)) = done
        .status
        .and_then(|s| s.last_workflow_result)
        .and_then(|w| w.result)
    else {
        return Err("expected listJobs RemoteWorkflow result".into());
    };
    assert!(jobs_wf.ok);
    assert_eq!(jobs_wf.operation, "listJobs");
    let parsed: Value = serde_json::from_str(jobs_wf.data_json.as_deref().ok_or("missing data")?)?;
    assert_eq!(parsed["jobs"], json!([]));
    Ok(())
}

/// A directory in which every time and hash differs from the others.
fn stored_read_model() -> ApplyOrgReadModelInput {
    let organization_id = "org-stored".to_owned();
    ApplyOrgReadModelInput {
        organization_id: organization_id.clone(),
        requester_user_id: "alice".to_owned(),
        is_org_admin: true,
        requested_cursor: None,
        mode: OrgReadModelMode::Snapshot,
        state: OrgReadModelStateRow {
            organization_id: organization_id.clone(),
            organization_state_version: 1,
            organization_key_epoch: 1,
            organization_member_count: 1,
            organization_key_fingerprint: "organization-key".to_owned(),
            organization_state_hash: "organization-hash".to_owned(),
            member_group_id: "members".to_owned(),
            member_group_state_hash: "members-hash".to_owned(),
            profile_document_id: None,
            cursor: "cursor-1".to_owned(),
            updated_at: "2026-04-09T00:00:00.000Z".to_owned(),
        },
        directory_users: Some(vec![OrgDirectoryUserRow {
            organization_id: organization_id.clone(),
            user_id: "alice".to_owned(),
            sort_order: 0,
            signing_key_fingerprint: "signing-key".to_owned(),
            encapsulation_key_fingerprint: "encapsulation-key".to_owned(),
            user_key_epoch: None,
            is_personal_organization_owner: false,
            created_at: "2026-04-01T00:00:00.000Z".to_owned(),
            status: OrgDirectoryUserStatus::Active,
            profile_document_id: None,
            joined_at: "2026-04-02T00:00:00.000Z".to_owned(),
            updated_at: "2026-04-03T00:00:00.000Z".to_owned(),
            disabled_at: None,
            disabled_by_user_id: None,
            leave_request: None,
            two_factor_required: false,
        }]),
        groups: Some(vec![OrgGroupRow {
            organization_id: organization_id.clone(),
            group_id: "engineers".to_owned(),
            sort_order: 0,
            name: "Engineers".to_owned(),
            created_at: "2026-04-04T00:00:00.000Z".to_owned(),
            is_builtin: false,
            verified_state: None,
            members_state_hash: None,
        }]),
        replaced_memberships: Vec::new(),
        deleted_group_ids: Vec::new(),
        grants: Some(vec![OrgContainerGrantRow {
            organization_id,
            container_id: "folder".to_owned(),
            subject: OrgContainerGrantSubject::User {
                id: "alice".to_owned(),
                signing_key_fingerprint: None,
            },
            sort_order: 0,
            access_level: "admin".to_owned(),
            created_at: "2026-04-05T00:00:00.000Z".to_owned(),
            depth: 0,
            is_builtin: false,
            metadata_access_epoch: 7,
            metadata_access_state_hash: "access-hash".to_owned(),
            metadata_document_id: Some("folder-metadata".to_owned()),
            parent_id: None,
            updated_at: "2026-04-06T00:00:00.000Z".to_owned(),
        }]),
    }
}

#[test]
fn the_read_model_sends_what_is_stored_of_members_groups_and_grants() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    let applied =
        apply_org_read_model_response(&mut HostStoragePort::new(&h.host), &stored_read_model())?;
    assert_eq!(applied, ApplyOrgReadModelOutcome::Applied);

    let response: GetOrgReadModelResponse = h.call(
        "tearleads.engine.v1.EngineOrgService/GetOrgReadModel",
        &GetOrgReadModelRequest {
            organization_id: "org-stored".to_owned(),
            requester_user_id: Some("alice".to_owned()),
        },
    )?;

    let model = response.read_model.ok_or("no read model")?;
    let user = model.directory_users.first().ok_or("no user")?;
    assert_eq!(user.created_at, "2026-04-01T00:00:00.000Z");
    assert_eq!(user.joined_at.as_deref(), Some("2026-04-02T00:00:00.000Z"));
    let group = model.groups.first().ok_or("no group")?;
    assert_eq!(group.created_at, "2026-04-04T00:00:00.000Z");
    let grant = model.grants.first().ok_or("no grant")?;
    assert_eq!(grant.created_at, "2026-04-05T00:00:00.000Z");
    assert_eq!(grant.updated_at, "2026-04-06T00:00:00.000Z");
    assert_eq!(grant.metadata_access_epoch, 7);
    assert_eq!(grant.metadata_access_state_hash, "access-hash");
    assert_eq!(
        grant.metadata_document_id.as_deref(),
        Some("folder-metadata")
    );
    Ok(())
}

#[test]
fn org_service_resolves_display_identities_and_read_model_display_names() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    let mut rm = stored_read_model();
    if let Some(users) = rm.directory_users.as_mut()
        && let Some(first) = users.first_mut()
    {
        first.profile_document_id = Some("doc-alice-profile".to_owned());
    }
    let applied = apply_org_read_model_response(&mut HostStoragePort::new(&h.host), &rm)?;
    assert_eq!(applied, ApplyOrgReadModelOutcome::Applied);

    {
        let mut storage = HostStoragePort::new(&h.host);
        let roster_slot = tearleads_core::keying::container::derive_organization_roster_profile_container_system_slot(
            "org-stored",
        )?;
        storage.exec(&SqlQuery {
            sql: r#"INSERT INTO "containers" (
                 id, organization_id, parent_id, system_slot, effective_access_level,
                 root_lane_member, local_created_at, local_updated_at
               ) VALUES ('ctr-roster', 'org-stored', NULL, ?1, 'read', 1, '2026-04-01T00:00:00Z', '2026-04-01T00:00:00Z')"#
                .to_owned(),
            bindings: vec![SqlValue::Text(roster_slot)],
        })?;
        storage.exec(&SqlQuery {
            sql: r#"INSERT INTO "document_projection" (
                 local_id, document_id, container_id, organization_id, document_kind,
                 title, updated_at
               ) VALUES (?1, ?2, 'ctr-roster', ?3, 'contact', ?4, ?5)"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text("org-profile:org-stored:alice".to_owned()),
                SqlValue::Text("doc-alice-profile".to_owned()),
                SqlValue::Text("org-stored".to_owned()),
                SqlValue::Text("Alice Lovelace".to_owned()),
                SqlValue::Text("2026-04-03T00:00:00.000Z".to_owned()),
            ],
        })?;
        replace_own_device_labels(
            &mut storage,
            "https://api.tearleads.test",
            "bob",
            &[OwnDeviceLabelRecord {
                identity_trust_domain: "https://api.tearleads.test".to_owned(),
                user_id: "bob".to_owned(),
                device_id: "11111111-1111-4111-8111-111111111111".to_owned(),
                label: Some("Work Laptop".to_owned()),
                descriptor_json: None,
                updated_at: "2026-04-03T00:00:00.000Z".to_owned(),
            }],
        )?;
    }

    let read_model_resp: GetOrgReadModelResponse = h.call(
        "tearleads.engine.v1.EngineOrgService/GetOrgReadModel",
        &GetOrgReadModelRequest {
            organization_id: "org-stored".to_owned(),
            requester_user_id: Some("bob".to_owned()),
        },
    )?;
    let user = read_model_resp
        .read_model
        .ok_or("no read model")?
        .directory_users
        .into_iter()
        .next()
        .ok_or("no directory user")?;
    assert_eq!(user.display_name.as_deref(), Some("Alice Lovelace"));

    let resolved: ResolveDisplayIdentitiesResponse = h.call(
        "tearleads.engine.v1.EngineOrgService/ResolveDisplayIdentities",
        &ResolveDisplayIdentitiesRequest {
            organization_id: Some("org-stored".to_owned()),
            identity_trust_domain: Some("https://api.tearleads.test".to_owned()),
            requester_user_id: Some("bob".to_owned()),
            user_ids: vec!["alice".to_owned(), "bob".to_owned()],
            device_ids: vec![
                format!(
                    "device:11111111-1111-4111-8111-111111111111:{}",
                    "a".repeat(64)
                ),
                "root".to_owned(),
            ],
        },
    )?;
    assert_eq!(resolved.users.len(), 2);
    assert_eq!(
        resolved.users[0].display_name.as_deref(),
        Some("Alice Lovelace")
    );
    assert_eq!(resolved.users[0].fallback_label, "Alice Lovelace");
    assert!(!resolved.users[0].is_self);
    assert_eq!(resolved.users[1].fallback_label, "You");
    assert!(resolved.users[1].is_self);

    assert_eq!(resolved.devices.len(), 2);
    assert_eq!(
        resolved.devices[0].device_label.as_deref(),
        Some("Work Laptop")
    );
    assert_eq!(resolved.devices[1].fallback_label, "Root key");
    Ok(())
}
