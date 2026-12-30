//! End-to-end Rust tests for stateful `EngineContainerService` CRUD, folder
//! search, primary document, device-first mutations, and recovery folders.

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_proto::engine::v1::{
    BootstrapLocalRootContainerRequest, BootstrapLocalRootContainerResponse,
    CancelContainerMoveRequest, CancelContainerMoveResponse, ContainerSyncState,
    CreateChildContainerRequest, CreateChildContainerResponse,
    DiscardBlockedContainerCreateRequest, DiscardBlockedContainerCreateResponse,
    DiscardRecoveryFolderRequest, DiscardRecoveryFolderResponse, EnsureSystemContainerRequest,
    EnsureSystemContainerResponse, ExplorerSliceParams, GetContainerRequest, GetContainerResponse,
    GetSliceSnapshotRequest, GetSliceSnapshotResponse, ListContainersRequest,
    ListContainersResponse, ListRecoveryFoldersRequest, ListRecoveryFoldersResponse,
    MoveContainerRequest, MoveContainerResponse, OrganizationIdFilter, RenameContainerRequest,
    RenameContainerResponse, SetContainerIconRequest, SetContainerIconResponse,
    SetContainerPrimaryDocumentRequest, SetContainerPrimaryDocumentResponse,
    UpsertContainerRequest, UpsertContainerResponse, get_slice_snapshot_request,
    get_slice_snapshot_response,
};
use tearleads_proto::v1::ErrorCode;

use crate::commands::dispatch_engine_command_with_state;
use crate::host_bridge::HostStoragePort;
use crate::tests_proto_dispatch::ProtoHarness;

#[path = "tests_proto_local_copies.rs"]
mod local_copies;

const GET_SLICE: &str = "tearleads.engine.v1.EngineSliceService/GetSliceSnapshot";

pub(crate) type TestRes<T = ()> = Result<T, Box<dyn std::error::Error>>;

pub(crate) fn ctr_rpc(op: &str) -> String {
    format!("tearleads.engine.v1.EngineContainerService/{op}")
}

pub(crate) fn run_json_cmd(
    h: &mut ProtoHarness,
    method: &str,
    params: &Value,
) -> Result<Value, String> {
    let req = json!({ "method": method, "params": params }).to_string();
    let resp_bytes = dispatch_engine_command_with_state(&h.host, &mut h.state, req.as_bytes());
    let resp: Value = serde_json::from_slice(&resp_bytes).map_err(|e| e.to_string())?;
    if resp.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(format!("{method} failed: {resp}"));
    }
    Ok(resp)
}

pub(crate) fn boot_root(
    h: &mut ProtoHarness,
    id: &str,
    org: &str,
) -> TestRes<BootstrapLocalRootContainerResponse> {
    h.call(
        &ctr_rpc("BootstrapLocalRootContainer"),
        &BootstrapLocalRootContainerRequest {
            container_id: Some(id.to_owned()),
            organization_id: Some(org.to_owned()),
            runtime_peer_seed: Some("seed-ctr".to_owned()),
            user_id: Some("user-1".to_owned()),
        },
    )
}

pub(crate) fn create_child(
    h: &mut ProtoHarness,
    parent: &str,
    org: &str,
    id: &str,
    name: &str,
    defer_remote_sync: bool,
) -> TestRes<CreateChildContainerResponse> {
    let mut req = CreateChildContainerRequest::default();
    req.parent_id = parent.to_owned();
    req.organization_id = Some(org.to_owned());
    req.name = name.to_owned();
    req.icon = Some("lucide:briefcase".to_owned());
    req.container_id = Some(id.to_owned());
    req.defer_remote_sync = defer_remote_sync;
    req.runtime_peer_seed = "seed-ctr".to_owned();
    req.user_id = Some("u-1".to_owned());
    h.call(&ctr_rpc("CreateChildContainer"), &req)
}

pub(crate) fn ensure_trash(h: &mut ProtoHarness, parent: &str, org: &str) -> TestRes<String> {
    let mut req = EnsureSystemContainerRequest::default();
    req.parent_id = parent.to_owned();
    req.organization_id = org.to_owned();
    req.system_slot = "trash".to_owned();
    req.name = "Trash".to_owned();
    req.defer_remote_sync = true;
    req.runtime_peer_seed = "seed-ctr".to_owned();
    let res: EnsureSystemContainerResponse = h.call(&ctr_rpc("EnsureSystemContainer"), &req)?;
    assert!(res.created);
    Ok(res.container.ok_or("missing trash")?.id)
}

#[test]
fn proto_containers_crud_and_search() -> TestRes {
    let mut h = ProtoHarness::open_migrated()?;
    let boot1 = boot_root(&mut h, "root-p1", "org-p1")?;
    assert_eq!(boot1.container_id, "root-p1");
    assert!(boot1.created);
    let rev_after_boot = h.slice_rev("explorer")?.unwrap_or(0);
    assert!(rev_after_boot > 1);
    assert!(!boot_root(&mut h, "root-p1", "org-p1")?.created);
    assert_eq!(h.slice_rev("explorer")?, Some(rev_after_boot));

    let upserted: UpsertContainerResponse = h.call(
        &ctr_rpc("UpsertContainer"),
        &UpsertContainerRequest {
            id: "child-p1".to_owned(),
            organization_id: "org-p1".to_owned(),
            parent_id: Some("root-p1".to_owned()),
            display_name: Some("Engineering Docs".to_owned()),
            icon: Some("lucide:folder".to_owned()),
            effective_access_level: Some("admin".to_owned()),
            root_lane_member: Some(false),
            ..UpsertContainerRequest::default()
        },
    )?;
    assert_eq!(upserted.id, "child-p1");

    let got: GetContainerResponse = h.call(
        &ctr_rpc("GetContainer"),
        &GetContainerRequest {
            id: "child-p1".to_owned(),
        },
    )?;
    let summary = got.container.ok_or("expected child")?;
    assert_eq!(summary.display_name.as_deref(), Some("Engineering Docs"));
    assert_eq!(summary.sync_state, i32::from(ContainerSyncState::LocalOnly));

    let listed: ListContainersResponse = h.call(
        &ctr_rpc("ListContainers"),
        &ListContainersRequest {
            organization_id: Some("org-p1".to_owned()),
        },
    )?;
    assert_eq!(listed.containers.len(), 2);
    h.expect_err(
        &ctr_rpc("ListContainers"),
        &ListContainersRequest {
            organization_id: Some(String::new()),
        },
        ErrorCode::InvalidArgument,
    )?;

    let explorer = |limit| {
        let params = ExplorerSliceParams {
            organization_id: None,
            container_id: None,
            search_query: Some("Engineering".to_owned()),
            limit: Some(limit),
        };
        GetSliceSnapshotRequest {
            params: Some(get_slice_snapshot_request::Params::Explorer(params)),
        }
    };
    let found: GetSliceSnapshotResponse = h.call(GET_SLICE, &explorer(10))?;
    let Some(get_slice_snapshot_response::State::Explorer(found)) = found.state else {
        return Err("expected the explorer".into());
    };
    assert_eq!(found.search_container_ids, vec!["child-p1"]);
    h.expect_err(GET_SLICE, &explorer(0), ErrorCode::InvalidArgument)?;
    Ok(())
}

#[test]
fn proto_containers_rename_icon_and_primary_document() -> TestRes {
    let mut h = ProtoHarness::open_migrated()?;
    let _ = boot_root(&mut h, "root-m1", "org-m1")?;
    let child = create_child(&mut h, "root-m1", "org-m1", "ctr-proj", "Projects", false)?;
    assert!(child.intent_enqueued);

    let renamed: RenameContainerResponse = h.call(
        &ctr_rpc("RenameContainer"),
        &RenameContainerRequest {
            container_id: "ctr-proj".to_owned(),
            name: "Active Projects".to_owned(),
            runtime_peer_seed: "seed-ctr".to_owned(),
            user_id: None,
        },
    )?;
    assert_eq!(
        renamed.container.ok_or("missing")?.name.as_deref(),
        Some("Active Projects")
    );

    let iconed: SetContainerIconResponse = h.call(
        &ctr_rpc("SetContainerIcon"),
        &SetContainerIconRequest {
            container_id: "ctr-proj".to_owned(),
            icon: Some("lucide:star".to_owned()),
            runtime_peer_seed: "seed-ctr".to_owned(),
            user_id: None,
        },
    )?;
    assert_eq!(
        iconed.container.ok_or("missing")?.icon.as_deref(),
        Some("lucide:star")
    );

    run_json_cmd(
        &mut h,
        "saveDocument",
        &json!({
            "localId": "doc-readme", "documentId": "srv-readme",
            "containerId": "ctr-proj", "organizationId": "org-m1",
            "runtimePeerSeed": "seed-ctr", "text": "Overview\n\nBody.",
        }),
    )?;
    let primary: SetContainerPrimaryDocumentResponse = h.call(
        &ctr_rpc("SetContainerPrimaryDocument"),
        &SetContainerPrimaryDocumentRequest {
            container_id: "ctr-proj".to_owned(),
            document_id: Some("srv-readme".to_owned()),
            runtime_peer_seed: "seed-ctr".to_owned(),
            user_id: None,
        },
    )?;
    assert_eq!(
        primary
            .container
            .ok_or("missing")?
            .primary_document_id
            .as_deref(),
        Some("srv-readme")
    );
    Ok(())
}

#[test]
fn proto_containers_move_cancel_and_discard_blocked() -> TestRes {
    let mut h = ProtoHarness::open_migrated()?;
    let _ = boot_root(&mut h, "root-m2", "org-m2")?;
    let _ = create_child(&mut h, "root-m2", "org-m2", "ctr-blocked", "Blocked", false)?;
    let trash_id = ensure_trash(&mut h, "root-m2", "org-m2")?;

    let _: UpsertContainerResponse = h.call(
        &ctr_rpc("UpsertContainer"),
        &UpsertContainerRequest {
            id: "ctr-synced".to_owned(),
            organization_id: "org-m2".to_owned(),
            parent_id: Some("root-m2".to_owned()),
            metadata_document_id: Some("meta-synced".to_owned()),
            display_name: Some("Synced".to_owned()),
            effective_access_level: Some("admin".to_owned()),
            server_created_at: Some("2026-12-15T00:00:00.000Z".to_owned()),
            server_updated_at: Some("2026-12-15T00:00:00.000Z".to_owned()),
            ..UpsertContainerRequest::default()
        },
    )?;
    let moved: MoveContainerResponse = h.call(
        &ctr_rpc("MoveContainer"),
        &MoveContainerRequest {
            container_id: "ctr-synced".to_owned(),
            target_parent_id: trash_id,
        },
    )?;
    assert!(moved.moved && moved.intent_enqueued);
    assert_eq!(moved.previous_parent_id, "root-m2");

    let cancelled: CancelContainerMoveResponse = h.call(
        &ctr_rpc("CancelContainerMove"),
        &CancelContainerMoveRequest {
            container_id: "ctr-synced".to_owned(),
        },
    )?;
    assert!(cancelled.cancelled);
    assert_eq!(cancelled.restored_parent_id.as_deref(), Some("root-m2"));

    {
        let mut storage = HostStoragePort::new(&h.host);
        let _ = storage.exec(&SqlQuery {
            sql: r#"UPDATE "local_intents" SET sync_status = 'blocked' WHERE subject_id = ?1"#
                .to_owned(),
            bindings: vec![SqlValue::Text("ctr-blocked".to_owned())],
        })?;
    }
    let discarded: DiscardBlockedContainerCreateResponse = h.call(
        &ctr_rpc("DiscardBlockedContainerCreate"),
        &DiscardBlockedContainerCreateRequest {
            container_id: "ctr-blocked".to_owned(),
        },
    )?;
    assert!(discarded.discarded);
    Ok(())
}

#[test]
fn proto_containers_recovery_folders_filter_and_discard() -> TestRes {
    let mut h = ProtoHarness::open_migrated()?;
    {
        let mut storage = HostStoragePort::new(&h.host);
        let _ = storage.exec(&SqlQuery {
            sql: r#"INSERT INTO "dormant_container_metadata" (container_id, organization_id, retained_at)
                    VALUES ('ctr-dormant', 'org-other', '2026-12-16T00:00:00.000Z')"#
                .to_owned(),
            bindings: Vec::new(),
        })?;
    }
    let none_selected: ListRecoveryFoldersResponse = h.call(
        &ctr_rpc("ListRecoveryFolders"),
        &ListRecoveryFoldersRequest::default(),
    )?;
    assert_eq!(none_selected.recovery_folders.len(), 0);

    let current_org: ListRecoveryFoldersResponse = h.call(
        &ctr_rpc("ListRecoveryFolders"),
        &ListRecoveryFoldersRequest {
            current_organization_id: Some("org-other".to_owned()),
            accessible_organizations: None,
        },
    )?;
    assert_eq!(current_org.recovery_folders.len(), 1);
    let rev = current_org.recovery_folders[0].revision.clone();

    let hidden: ListRecoveryFoldersResponse = h.call(
        &ctr_rpc("ListRecoveryFolders"),
        &ListRecoveryFoldersRequest {
            current_organization_id: None,
            accessible_organizations: Some(OrganizationIdFilter {
                organization_ids: vec!["org-other".to_owned()],
            }),
        },
    )?;
    assert_eq!(hidden.recovery_folders.len(), 0);

    let detached: ListRecoveryFoldersResponse = h.call(
        &ctr_rpc("ListRecoveryFolders"),
        &ListRecoveryFoldersRequest {
            current_organization_id: None,
            accessible_organizations: Some(OrganizationIdFilter {
                organization_ids: vec!["org-mine".to_owned()],
            }),
        },
    )?;
    assert_eq!(detached.recovery_folders.len(), 1);

    let rev_before = h.slice_rev("explorer")?.unwrap_or(0);
    let bad_disc: DiscardRecoveryFolderResponse = h.call(
        &ctr_rpc("DiscardRecoveryFolder"),
        &DiscardRecoveryFolderRequest {
            container_id: "ctr-dormant".to_owned(),
            organization_id: "org-other".to_owned(),
            expected_revision: "stale-rev".to_owned(),
        },
    )?;
    assert!(!bad_disc.discarded);
    assert_eq!(h.slice_rev("explorer")?, Some(rev_before));

    let disc: DiscardRecoveryFolderResponse = h.call(
        &ctr_rpc("DiscardRecoveryFolder"),
        &DiscardRecoveryFolderRequest {
            container_id: "ctr-dormant".to_owned(),
            organization_id: "org-other".to_owned(),
            expected_revision: rev,
        },
    )?;
    assert!(disc.discarded);
    assert_eq!(h.slice_rev("explorer")?, Some(rev_before + 1));
    Ok(())
}
