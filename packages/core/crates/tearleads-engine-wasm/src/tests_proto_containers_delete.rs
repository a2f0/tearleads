//! End-to-end Rust tests for stateful `EngineContainerService` local and remote
//! `DeleteContainer`, `PurgeContainer`, and `EmptyTrash` RPCs returning typed
//! `SyncStatus` with raw binary `HostEffect` items.

use serde_json::json;
use tearleads_client::repos::containers::get_container;
use tearleads_proto::engine::v1::{
    DeleteContainerRequest, DeleteContainerResponse, EmptyTrashRequest, EmptyTrashResponse,
    PurgeContainerRequest, PurgeContainerResponse, RemoteWorkflowKind, SyncHttpMethod,
    SyncLifecycle, UpsertContainerRequest, UpsertContainerResponse,
    container_projection_result_item, delete_container_response, empty_trash_response, host_effect,
    purge_container_response, sync_workflow_result,
};
use tearleads_proto::v1::ErrorCode;

use crate::host_bridge::HostStoragePort;
use crate::proto_sync_status::encode_workflow_result;
use crate::remote_tape_codec::{
    encode_diverged_result, encode_remote_workflow_result, encode_remote_workflow_result_flagged,
};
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
            continuation: None,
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
            continuation: None,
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
    let without_keys = h.expect_err_message(
        &ctr_rpc("DeleteContainer"),
        &DeleteContainerRequest {
            container_id: "ctr-remote-del".to_owned(),
            required_ancestor_id: None,
        },
        ErrorCode::InvalidArgument,
    )?;
    assert!(
        without_keys.contains("sync_credentials_missing"),
        "got: {without_keys}"
    );

    let actor = LiveActor::new(0x55, "org-rm", "u-1", "dev-1");
    let credentials = actor.credentials_json("seed-rm");
    run_json_cmd(&mut h, "syncInstallCredentials", &credentials)?;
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
    // The signature names the folder's place, so that is read first.
    assert_eq!(send_http.method, i32::from(SyncHttpMethod::Post));
    let read = "/containers/writer-projections/query";
    assert!(send_http.url.ends_with(read), "{}", send_http.url);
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
            continuation: None,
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
            continuation: None,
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

#[test]
fn proto_sync_status_encode_remote_workflow_results() -> TestRes {
    let ok_val = encode_remote_workflow_result_flagged(
        "containerDeletePurge",
        "deleteContainer",
        Some(11),
        true,
        json!({ "deleted": true }),
        true,
    );
    let Some(sync_workflow_result::Result::RemoteWorkflow(rw_ok)) =
        encode_workflow_result(&ok_val).and_then(|r| r.result)
    else {
        return Err("expected RemoteWorkflow ok".into());
    };
    assert_eq!(
        rw_ok.kind,
        i32::from(RemoteWorkflowKind::ContainerDeletePurge)
    );
    assert!(
        rw_ok.ok && rw_ok.request_id == Some(11) && rw_ok.sensitive_result_available == Some(true)
    );
    assert_eq!(rw_ok.operation, "deleteContainer");
    assert_eq!(rw_ok.data_json.as_deref(), Some(r#"{"deleted":true}"#));

    let err_val = encode_remote_workflow_result(
        "remoteAuthWorkflow",
        "login",
        Some(12),
        false,
        json!({ "error": "bad sig", "status": 401, "errorCode": "unauthorized" }),
    );
    let Some(sync_workflow_result::Result::RemoteWorkflow(rw_err)) =
        encode_workflow_result(&err_val).and_then(|r| r.result)
    else {
        return Err("expected RemoteWorkflow err".into());
    };
    assert!(!rw_err.ok && rw_err.status == Some(401));
    assert_eq!(rw_err.error.as_deref(), Some("bad sig"));
    assert_eq!(rw_err.error_code.as_deref(), Some("unauthorized"));

    let div_val = encode_diverged_result(
        "remoteOrgWorkflow",
        "invite",
        Some(13),
        "tape mismatch",
        true,
    );
    let Some(sync_workflow_result::Result::RemoteWorkflow(rw_div)) =
        encode_workflow_result(&div_val).and_then(|r| r.result)
    else {
        return Err("expected diverged RemoteWorkflow".into());
    };
    assert!(!rw_div.ok && rw_div.server_may_have_committed == Some(true));
    assert_eq!(
        rw_div.error_code.as_deref(),
        Some("replay_diverged_outcome_unknown")
    );
    assert_eq!(rw_div.error.as_deref(), Some("tape mismatch"));
    Ok(())
}

#[test]
fn proto_sync_status_encode_query_and_pull_workflow_results() -> TestRes {
    let pull_val = json!({
        "kind": "documentPullPage", "requestId": 14, "ok": true,
        "response": {
            "documentId": "doc-1", "commitLsn": "0/20", "commitLsnTracked": true,
            "acceptedOutgoingUpdateIds": ["u-1"], "updates": [{"id": "u-2"}],
            "contentKeyBundles": [{"epoch": 1}],
            "pullPage": { "hasMore": true, "nextCursor": "c-2", "throughUpdateCount": 2, "throughUpdateId": "u-2" },
        },
    });
    let Some(sync_workflow_result::Result::DocumentPullPage(pull)) =
        encode_workflow_result(&pull_val).and_then(|r| r.result)
    else {
        return Err("expected DocumentPullPage".into());
    };
    let resp = pull.response.ok_or("missing pull response")?;
    assert!(
        pull.ok && pull.request_id == 14 && resp.document_id == "doc-1" && resp.commit_lsn_tracked
    );
    assert_eq!(resp.accepted_outgoing_update_ids, vec!["u-1"]);
    assert_eq!(
        resp.pull_page.ok_or("missing page")?.next_cursor.as_deref(),
        Some("c-2")
    );

    let purge_val = json!({
        "kind": "purgeProofFetch", "requestId": 15, "ok": true,
        "documentId": "doc-p", "proof": { "verified": true },
    });
    let Some(sync_workflow_result::Result::PurgeProofFetch(pp)) =
        encode_workflow_result(&purge_val).and_then(|r| r.result)
    else {
        return Err("expected PurgeProofFetch".into());
    };
    assert!(pp.ok && pp.document_id == "doc-p" && pp.proof_json.is_some());

    let proj_val = json!({
        "kind": "containerProjectionsQuery", "requestId": 16, "ok": true,
        "results": [
            { "containerId": "c-ok", "kind": "projection", "projection": { "id": "c-ok" } },
            { "containerId": "c-err", "kind": "failure", "failure": { "status": 403, "code": "FORBIDDEN", "error": "denied" } },
        ],
    });
    let Some(sync_workflow_result::Result::ContainerProjectionsQuery(cp)) =
        encode_workflow_result(&proj_val).and_then(|r| r.result)
    else {
        return Err("expected ContainerProjectionsQuery".into());
    };
    assert_eq!(cp.results.len(), 2);
    let first = cp.results.first().ok_or("missing first")?;
    let second = cp.results.get(1).ok_or("missing second")?;
    assert!(matches!(
        first.item,
        Some(container_projection_result_item::Item::Projection(_))
    ));
    assert!(matches!(
        second.item,
        Some(container_projection_result_item::Item::Failure(ref f)) if f.status == 403
    ));

    let att_val = json!({
        "kind": "documentAttachmentsList", "requestId": 17, "ok": true,
        "documentId": "doc-a", "attachments": [{ "blobId": "b-1" }],
    });
    let Some(sync_workflow_result::Result::DocumentAttachmentsList(att)) =
        encode_workflow_result(&att_val).and_then(|r| r.result)
    else {
        return Err("expected DocumentAttachmentsList".into());
    };
    assert!(att.ok && att.document_id == "doc-a" && att.attachments_json.len() == 1);
    Ok(())
}
