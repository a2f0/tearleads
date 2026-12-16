//! End-to-end Rust tests for stateful `EngineContainerService` local and remote
//! `DeleteContainer`, `PurgeContainer`, and `EmptyTrash` RPCs returning typed
//! `SyncStatus` with raw binary `HostEffect` items.

use serde_json::json;
use tearleads_client::repos::containers::get_container;
use tearleads_proto::engine::v1::{
    DeleteContainerRequest, DeleteContainerResponse, EmptyTrashRequest, EmptyTrashResponse,
    PurgeContainerRequest, PurgeContainerResponse, SyncHttpMethod, SyncLifecycle,
    UpsertContainerRequest, UpsertContainerResponse, delete_container_response,
    empty_trash_response, host_effect, purge_container_response,
};
use tearleads_proto::v1::ErrorCode;

use crate::host_bridge::HostStoragePort;
use crate::tests_live_sync_fixtures::LiveActor;
use crate::tests_proto_containers::{
    TestRes, boot_root, create_child, ctr_rpc, ensure_trash, run_json_cmd,
};
use crate::tests_proto_dispatch::ProtoHarness;

#[test]
fn proto_containers_local_delete_purge_and_empty_trash() -> TestRes {
    let mut h = ProtoHarness::open_migrated()?;
    let _ = boot_root(&mut h, "root-dp", "org-dp")?;
    let _ = create_child(&mut h, "root-dp", "org-dp", "ctr-local", "Local", true)?;

    let del_local: DeleteContainerResponse = h.call(
        &ctr_rpc("DeleteContainer"),
        &DeleteContainerRequest {
            container_id: "ctr-local".to_owned(),
            required_ancestor_id: None,
        },
    )?;
    assert!(matches!(
        del_local.outcome,
        Some(delete_container_response::Outcome::Local(ref r)) if r.deleted && r.container_id == "ctr-local"
    ));

    let trash_id = ensure_trash(&mut h, "root-dp", "org-dp")?;
    let _ = create_child(&mut h, &trash_id, "org-dp", "ctr-trash-item", "Item", true)?;
    let emptied: EmptyTrashResponse = h.call(
        &ctr_rpc("EmptyTrash"),
        &EmptyTrashRequest {
            trash_container_id: trash_id.clone(),
        },
    )?;
    assert!(matches!(
        emptied.outcome,
        Some(empty_trash_response::Outcome::Local(ref r))
            if r.root_container_id == trash_id && r.deleted_container_ids == vec!["ctr-trash-item"]
    ));

    let purged: PurgeContainerResponse = h.call(
        &ctr_rpc("PurgeContainer"),
        &PurgeContainerRequest {
            container_id: trash_id.clone(),
        },
    )?;
    assert!(matches!(
        purged.outcome,
        Some(purge_container_response::Outcome::Local(ref r))
            if r.root_container_id == trash_id && r.deleted_container_ids == vec![trash_id.clone()]
    ));
    Ok(())
}

#[test]
fn proto_containers_remote_delete_returns_typed_sync_status() -> TestRes {
    let mut h = ProtoHarness::open_migrated()?;
    let _ = boot_root(&mut h, "root-rm", "org-rm")?;
    let _: UpsertContainerResponse = h.call(
        &ctr_rpc("UpsertContainer"),
        &UpsertContainerRequest {
            id: "ctr-remote-del".to_owned(),
            organization_id: "org-rm".to_owned(),
            parent_id: Some("root-rm".to_owned()),
            metadata_document_id: Some("meta-remote-del".to_owned()),
            display_name: Some("Synced Folder".to_owned()),
            effective_access_level: Some("admin".to_owned()),
            root_lane_member: Some(false),
            server_created_at: Some("2026-12-15T00:00:00.000Z".to_owned()),
            server_updated_at: Some("2026-12-15T00:00:00.000Z".to_owned()),
            ..UpsertContainerRequest::default()
        },
    )?;
    let uninit_msg = h.expect_err_message(
        &ctr_rpc("DeleteContainer"),
        &DeleteContainerRequest {
            container_id: "ctr-remote-del".to_owned(),
            required_ancestor_id: None,
        },
        ErrorCode::InvalidArgument,
    )?;
    assert!(
        uninit_msg.contains("sync_not_initialized"),
        "got: {uninit_msg}"
    );

    let sync_init =
        json!({ "apiOrigin": "https://api.example", "userId": "u-1", "deviceId": "dev-1" });
    run_json_cmd(&mut h, "syncInit", &sync_init)?;
    let unauth_msg = h.expect_err_message(
        &ctr_rpc("DeleteContainer"),
        &DeleteContainerRequest {
            container_id: "ctr-remote-del".to_owned(),
            required_ancestor_id: None,
        },
        ErrorCode::InvalidArgument,
    )?;
    assert!(
        unauth_msg.contains("sync_unauthenticated"),
        "got: {unauth_msg}"
    );

    let sess = json!({ "userId": "u-1", "token": "tok-1", "issuedAtMs": 1_775_044_800_000_u64 });
    run_json_cmd(&mut h, "syncSetSession", &sess)?;
    let del_remote: DeleteContainerResponse = h.call(
        &ctr_rpc("DeleteContainer"),
        &DeleteContainerRequest {
            container_id: "ctr-remote-del".to_owned(),
            required_ancestor_id: Some("root-rm".to_owned()),
        },
    )?;
    let Some(delete_container_response::Outcome::RemoteSyncStatus(status)) = del_remote.outcome
    else {
        return Err("expected remote SyncStatus outcome".into());
    };
    assert_eq!(status.lifecycle, i32::from(SyncLifecycle::Active));
    assert!(status.authenticated && status.pending_http_request_id.is_some());
    let send_http = status
        .effects
        .iter()
        .find_map(|e| match &e.effect {
            Some(host_effect::Effect::SendHttp(http)) => Some(http),
            _ => None,
        })
        .ok_or("expected SendHttp effect")?;
    assert_eq!(send_http.method, i32::from(SyncHttpMethod::Delete));
    assert!(send_http.url.contains("/containers/ctr-remote-del"));
    assert!(get_container(&mut HostStoragePort::new(&h.host), "ctr-remote-del")?.is_some());
    Ok(())
}

fn open_authed_remote_trash_harness() -> Result<(ProtoHarness, String), Box<dyn std::error::Error>>
{
    let mut h = ProtoHarness::open_migrated()?;
    let _ = boot_root(&mut h, "root-rp", "org-rp")?;
    let _: UpsertContainerResponse = h.call(
        &ctr_rpc("UpsertContainer"),
        &UpsertContainerRequest {
            id: "ctr-trash-remote".to_owned(),
            organization_id: "org-rp".to_owned(),
            parent_id: Some("root-rp".to_owned()),
            system_slot: Some("trash".to_owned()),
            metadata_document_id: Some("meta-trash-remote".to_owned()),
            display_name: Some("Trash".to_owned()),
            effective_access_level: Some("admin".to_owned()),
            root_lane_member: Some(false),
            server_created_at: Some("2026-12-15T00:00:00.000Z".to_owned()),
            server_updated_at: Some("2026-12-15T00:00:00.000Z".to_owned()),
            ..UpsertContainerRequest::default()
        },
    )?;
    let _: UpsertContainerResponse = h.call(
        &ctr_rpc("UpsertContainer"),
        &UpsertContainerRequest {
            id: "ctr-item-remote".to_owned(),
            organization_id: "org-rp".to_owned(),
            parent_id: Some("ctr-trash-remote".to_owned()),
            metadata_document_id: Some("meta-item-remote".to_owned()),
            display_name: Some("Trashed Item".to_owned()),
            effective_access_level: Some("admin".to_owned()),
            root_lane_member: Some(false),
            server_created_at: Some("2026-12-15T00:00:00.000Z".to_owned()),
            server_updated_at: Some("2026-12-15T00:00:00.000Z".to_owned()),
            ..UpsertContainerRequest::default()
        },
    )?;
    let sync_init =
        json!({ "apiOrigin": "https://api.example", "userId": "u-1", "deviceId": "dev-1" });
    run_json_cmd(&mut h, "syncInit", &sync_init)?;
    let sess = json!({ "userId": "u-1", "token": "tok-1", "issuedAtMs": 1_775_044_800_000_u64 });
    run_json_cmd(&mut h, "syncSetSession", &sess)?;
    let actor = LiveActor::new(0x55, "org-rp", "u-1", "dev-1");
    run_json_cmd(
        &mut h,
        "syncInstallCredentials",
        &actor.credentials_json("seed-rp"),
    )?;
    Ok((h, "ctr-trash-remote".to_owned()))
}

#[test]
fn proto_containers_remote_purge_and_empty_trash_return_typed_sync_status() -> TestRes {
    let (mut h1, trash_id) = open_authed_remote_trash_harness()?;
    let purged: PurgeContainerResponse = h1.call(
        &ctr_rpc("PurgeContainer"),
        &PurgeContainerRequest {
            container_id: "ctr-item-remote".to_owned(),
        },
    )?;
    let Some(purge_container_response::Outcome::RemoteSyncStatus(purge_status)) = purged.outcome
    else {
        return Err("expected PurgeContainer RemoteSyncStatus outcome".into());
    };
    assert_eq!(purge_status.lifecycle, i32::from(SyncLifecycle::Active));
    assert!(
        purge_status.pending_http_request_id.is_some()
            && purge_status
                .effects
                .iter()
                .any(|e| matches!(e.effect, Some(host_effect::Effect::SendHttp(_))))
    );

    let (mut h2, _) = open_authed_remote_trash_harness()?;
    let emptied: EmptyTrashResponse = h2.call(
        &ctr_rpc("EmptyTrash"),
        &EmptyTrashRequest {
            trash_container_id: trash_id,
        },
    )?;
    let Some(empty_trash_response::Outcome::RemoteSyncStatus(empty_status)) = emptied.outcome
    else {
        return Err("expected EmptyTrash RemoteSyncStatus outcome".into());
    };
    assert_eq!(empty_status.lifecycle, i32::from(SyncLifecycle::Active));
    assert!(
        empty_status.pending_http_request_id.is_some()
            && empty_status
                .effects
                .iter()
                .any(|e| matches!(e.effect, Some(host_effect::Effect::SendHttp(_))))
    );
    Ok(())
}
