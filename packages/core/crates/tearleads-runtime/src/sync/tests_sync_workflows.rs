#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::documents::replace_document_container_links;
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1::ErrorCode;

use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::test_host::{
    NativeCallbackHost, assert_proto_err_tag, call_proto_err, call_proto_ok, delete_document_proto,
    deliver_http_json_proto, last_remote_workflow_result, queue_doc_sync_proto, remote_auth_proto,
    save_note_proto, set_org_sync_pause_proto, setup_sync_host, sync_deliver_http_error_proto,
    sync_logout_proto, sync_status_proto, sync_step_proto, upsert_container_proto,
};

fn list_sessions(host: &NativeCallbackHost, state: &mut WasmEngineState) -> pb::SyncStatus {
    let mut req = pb::RemoteAuthWorkflowRequest::default();
    req.set_operation(pb::RemoteAuthWorkflowOperation::ListSessions);
    remote_auth_proto(host, state, &req)
}

fn read_folder_err(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    id: &str,
) -> tearleads_proto::v1::ErrorResponse {
    let mut req = pb::RemoteContainerMutationRequest::default();
    req.set_operation(pb::RemoteContainerMutationOperation::ReadFolderAccess);
    req.container_id = Some(id.to_owned());
    call_proto_err(
        host,
        state,
        "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteContainerMutation",
        &req,
    )
}

/// Answers the read `request_id`: nobody is signed in.
fn answer_sessions(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    request_id: u64,
) -> pb::SyncStatus {
    deliver_http_json_proto(host, state, request_id, 200, &json!({ "sessions": [] }))
}

fn setup_authenticated_sync() -> (NativeCallbackHost, WasmEngineState) {
    setup_sync_host("u-1", "d-1", Some("tok-1"))
}

fn setup_paused_and_active_orgs() -> (NativeCallbackHost, WasmEngineState) {
    let (host, mut state) = setup_authenticated_sync();
    for (id, org) in [("ctr-paused", "org-paused"), ("ctr-active", "org-active")] {
        upsert_container_proto(&host, &mut state, id, org, None);
    }
    set_org_sync_pause_proto(&host, &mut state, "org-paused", true);
    (host, state)
}

#[test]
fn concurrent_reads_stale_request_error_delivery_and_one_shot_result() {
    let (host, mut state) = setup_authenticated_sync();

    let started = list_sessions(&host, &mut state);
    let req_id = started.pending_http_request_id.unwrap();

    // A second read starts beside it and settles on its own.
    let beside = list_sessions(&host, &mut state);
    let beside_req = req_id + 1;
    assert_eq!(
        beside.active_foreground_workflow_ids,
        vec![req_id, beside_req]
    );
    let beside_err =
        sync_deliver_http_error_proto(&host, &mut state, beside_req, "network timeout");
    assert_eq!(
        last_remote_workflow_result(&beside_err).request_id,
        Some(beside_req)
    );

    // Stale/mismatched requestId is ignored without completing the in-flight op.
    let mismatched = sync_deliver_http_error_proto(&host, &mut state, req_id + 999, "wrong-id");
    assert_eq!(mismatched.pending_http_request_id, Some(req_id));
    assert!(mismatched.last_workflow_result.is_none());

    // Valid HTTP delivery returns one-shot workflow result, then clears immediately.
    let delivered = answer_sessions(&host, &mut state, req_id);
    let delivered_wf = last_remote_workflow_result(&delivered);
    assert_eq!(
        delivered_wf.kind,
        i32::from(pb::RemoteWorkflowKind::RemoteAuthWorkflow)
    );
    assert!(delivered_wf.ok);
    assert!(
        sync_status_proto(&host, &mut state)
            .last_workflow_result
            .is_none()
    );

    // HTTP error delivery completes the workflow with ok=false and clears in-flight state.
    let failing = list_sessions(&host, &mut state);
    let failing_req = failing.pending_http_request_id.unwrap();
    let failed = sync_deliver_http_error_proto(&host, &mut state, failing_req, "network timeout");
    let failed_wf = last_remote_workflow_result(&failed);
    assert_eq!(
        failed_wf.kind,
        i32::from(pb::RemoteWorkflowKind::RemoteAuthWorkflow)
    );
    assert!(!failed_wf.ok);
    assert!(failed.pending_http_request_id.is_none());
}

#[test]
fn paused_organization_refuses_step_driven_sync_workflows_and_logout_clears() {
    let (host, mut state) = setup_paused_and_active_orgs();
    let ctr_refused = read_folder_err(&host, &mut state, "ctr-paused");
    assert_proto_err_tag(&ctr_refused, ErrorCode::InvalidArgument, "org_sync_paused");

    save_note_proto(
        &host,
        &mut state,
        "doc-paused-resolved",
        "ctr-paused",
        "seed-p",
        "in paused org",
    );
    // Neither this document is synced, nor one whose organization is not known.
    for document_id in ["doc-paused-resolved", "doc-unresolved"] {
        queue_doc_sync_proto(&host, &mut state, document_id, document_id);
    }
    let stepped = sync_step_proto(&host, &mut state);
    assert_eq!(stepped.pending_document_syncs.len(), 0);

    let logged_out = sync_logout_proto(&host, &mut state);
    assert!(logged_out.last_workflow_result.is_none());
}

#[test]
fn pause_gate_blocks_mixed_keys_and_allows_unpaused_org_docs() {
    let (host, mut state) = setup_paused_and_active_orgs();
    save_note_proto(
        &host,
        &mut state,
        "doc-active-only",
        "ctr-active",
        "seed-p",
        "in active org",
    );
    // Only the keys to check it with are missing here.
    let active_allowed = read_folder_err(&host, &mut state, "ctr-active");
    assert_proto_err_tag(&active_allowed, ErrorCode::Internal, "sync_error");
    // One whose organization is not known may be of the paused one.
    for refused in ["ctr-paused", "ctr-unknown"] {
        let err = read_folder_err(&host, &mut state, refused);
        assert_proto_err_tag(&err, ErrorCode::InvalidArgument, "org_sync_paused");
    }

    // Mixed-key adversarial case: local_id -> active org, server document_id -> paused org.
    // Must stay blocked (never fail open via &&).
    {
        let mut storage = HostStoragePort::new(&host);
        replace_document_container_links(
            &mut storage,
            "loc-mixed",
            &["ctr-active"],
            "2026-04-01T00:00:00Z",
        )
        .unwrap();
        replace_document_container_links(
            &mut storage,
            "srv-mixed",
            &["ctr-paused"],
            "2026-04-01T00:00:00Z",
        )
        .unwrap();
    }
    for (local_id, document_id) in [
        ("doc-active-only", "doc-active-only"),
        ("loc-mixed", "srv-mixed"),
    ] {
        queue_doc_sync_proto(&host, &mut state, local_id, document_id);
    }
    let stepped = sync_step_proto(&host, &mut state);
    let pairs: Vec<(&str, &str)> = stepped
        .pending_document_syncs
        .iter()
        .map(|p| (p.local_id.as_str(), p.document_id.as_str()))
        .collect();
    assert_eq!(pairs, vec![("doc-active-only", "doc-active-only")]);
}

#[test]
fn delete_document_prevalidates_blob_store_and_prunes_pending_syncs() {
    let (host, mut state) = setup_authenticated_sync();
    save_note_proto(&host, &mut state, "doc-keep", "ctr-1", "s1", "keep");

    // No blob key installed -> purgeBlobs fails BEFORE deleting SQLite row.
    let failed = call_proto_err(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineDocumentService/DeleteDocument",
        &pb::DeleteDocumentRequest {
            local_id: "doc-keep".to_owned(),
            force: true,
            purge_blobs: true,
            ..Default::default()
        },
    );
    assert_proto_err_tag(&failed, ErrorCode::InvalidArgument, "invalid_params");
    assert!(
        failed.message.contains("blob encryption key"),
        "unexpected error: {}",
        failed.message
    );

    let read: pb::ReadDocumentResponse = call_proto_ok(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineDocumentService/ReadDocument",
        &pb::ReadDocumentRequest {
            local_id: "doc-keep".to_owned(),
        },
    );
    assert_eq!(read.local_id, "doc-keep");

    queue_doc_sync_proto(&host, &mut state, "doc-keep", "srv-keep");
    let stepped = sync_step_proto(&host, &mut state);
    assert_eq!(stepped.pending_document_syncs.len(), 1);

    let deleted = delete_document_proto(&host, &mut state, "doc-keep", true, false);
    assert!(deleted.deleted);
    assert_eq!(
        sync_status_proto(&host, &mut state)
            .pending_document_syncs
            .len(),
        0
    );
}
