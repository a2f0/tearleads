//! Shared binary Protobuf RPC test helpers used across `tearleads-runtime` unit tests.

use std::collections::HashMap;

use serde_json::Value;
use tearleads_proto::Message as _;
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1::{ErrorCode, ErrorResponse, RpcRequest, RpcResponse, rpc_response};

use crate::host_bridge::EngineHostCallbacks;
use crate::proto_dispatch::dispatch_engine_proto_owned_with_state;
use crate::session_state::WasmEngineState;

/// Calls the engine through binary Protobuf RPC, returning the raw `RpcResponse`.
pub(crate) fn call_proto_raw<Req: tearleads_proto::Message>(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    method: &str,
    request: &Req,
) -> Result<RpcResponse, Box<dyn std::error::Error>> {
    let envelope = RpcRequest {
        method: method.to_owned(),
        payload: request.encode_to_vec(),
    };
    let bytes = dispatch_engine_proto_owned_with_state(host, state, envelope.encode_to_vec());
    Ok(RpcResponse::decode(bytes.as_slice())?)
}

/// Calls the engine through binary Protobuf RPC, as production hosts do.
pub(crate) fn call_proto<
    Req: tearleads_proto::Message,
    Resp: tearleads_proto::Message + Default,
>(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    method: &str,
    request: &Req,
) -> Result<Resp, Box<dyn std::error::Error>> {
    let resp = call_proto_raw(host, state, method, request)?;
    match &resp.result {
        Some(rpc_response::Result::Payload(bytes)) => Ok(Resp::decode(bytes.as_slice())?),
        Some(rpc_response::Result::Error(err)) => {
            Err(format!("unexpected RPC error ({}): {}", err.code, err.message).into())
        }
        None => Err("empty RPC response".into()),
    }
}

/// Calls the engine through binary Protobuf RPC and returns the structured error.
pub(crate) fn call_proto_err<Req: tearleads_proto::Message>(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    method: &str,
    request: &Req,
) -> ErrorResponse {
    let resp = call_proto_raw(host, state, method, request).expect("decode RPC response");
    match &resp.result {
        Some(rpc_response::Result::Error(err)) => err.clone(),
        other => panic!("expected RPC error for {method}, got {other:?}"),
    }
}

/// Asserts that a Protobuf `ErrorResponse` carries both `code` and `[tag]` prefix.
pub(crate) fn assert_proto_err_tag(err: &ErrorResponse, code: ErrorCode, tag: &str) {
    assert_eq!(err.code, i32::from(code), "unexpected error: {err:?}");
    let prefix = format!("[{tag}]");
    assert!(
        err.message.starts_with(&prefix),
        "expected tag {prefix} in error message, got: {}",
        err.message
    );
}

/// Calls a Protobuf RPC and asserts it fails with `code` and `[tag]`.
pub(crate) fn assert_proto_cmd_err_tag<Req: tearleads_proto::Message>(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    method: &str,
    request: &Req,
    code: ErrorCode,
    tag: &str,
) {
    let err = call_proto_err(host, state, method, request);
    assert_proto_err_tag(&err, code, tag);
}

/// Steps the sync runtime over Protobuf RPC and returns its `SyncStatus`.
pub(crate) fn sync_step_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
) -> pb::SyncStatus {
    let resp: pb::SyncStepResponse = call_proto(
        host,
        state,
        "tearleads.engine.v1.EngineSyncService/SyncStep",
        &pb::SyncStepRequest {},
    )
    .expect("syncStep proto RPC");
    resp.status.expect("sync status")
}

/// Returns the first `SendHttpEffect` emitted in `status.effects`, if any.
pub(crate) fn find_send_http_effect(status: &pb::SyncStatus) -> Option<&pb::SendHttpEffect> {
    status.effects.iter().find_map(|eff| match &eff.effect {
        Some(pb::host_effect::Effect::SendHttp(http)) => Some(http),
        _ => None,
    })
}

/// Delivers a JSON HTTP response to the sync runtime over Protobuf RPC.
pub(crate) fn deliver_http_json_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    request_id: u64,
    status: u32,
    body: &Value,
) -> pb::SyncStatus {
    let resp: pb::SyncDeliverHttpResponseResponse = call_proto(
        host,
        state,
        "tearleads.engine.v1.EngineSyncService/SyncDeliverHttpResponse",
        &pb::SyncDeliverHttpResponseRequest {
            request_id,
            status,
            headers: vec![pb::SyncHttpHeader {
                name: "content-type".to_owned(),
                value: "application/json".to_owned(),
            }],
            body: serde_json::to_vec(body).expect("serialize test HTTP JSON body"),
        },
    )
    .expect("syncDeliverHttpResponse proto RPC");
    resp.status.expect("sync status")
}

/// Extracts the settled `RemoteWorkflowResult` from `status.last_workflow_result`.
pub(crate) fn last_remote_workflow_result(status: &pb::SyncStatus) -> &pb::RemoteWorkflowResult {
    match status
        .last_workflow_result
        .as_ref()
        .and_then(|res| res.result.as_ref())
    {
        Some(pb::sync_workflow_result::Result::RemoteWorkflow(wf)) => wf,
        other => panic!("expected RemoteWorkflow result, got {other:?}"),
    }
}

pub(crate) fn install_blob_key_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    blob_key: &[u8],
    blob_namespace: &str,
) {
    let _: pb::InstallBlobKeyResponse = call_proto(
        host,
        state,
        "tearleads.engine.v1.EngineSystemService/InstallBlobKey",
        &pb::InstallBlobKeyRequest {
            blob_key: blob_key.to_vec(),
            blob_namespace: blob_namespace.to_owned(),
            allow_local_seeding: false,
        },
    )
    .expect("installBlobKey proto RPC");
}

pub(crate) fn write_blob_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    storage_key: &str,
    data: &[u8],
) {
    let _: pb::WriteBlobResponse = call_proto(
        host,
        state,
        "tearleads.engine.v1.EngineBlobService/WriteBlob",
        &pb::WriteBlobRequest {
            storage_key: storage_key.to_owned(),
            data: data.to_vec(),
            encryption: None,
        },
    )
    .expect("writeBlob proto RPC");
}

pub(crate) fn read_blob_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    storage_key: &str,
) -> Option<Vec<u8>> {
    let resp: pb::ReadBlobResponse = call_proto(
        host,
        state,
        "tearleads.engine.v1.EngineBlobService/ReadBlob",
        &pb::ReadBlobRequest {
            storage_key: storage_key.to_owned(),
            encryption: None,
        },
    )
    .expect("readBlob proto RPC");
    resp.data.clone()
}

pub(crate) fn upsert_container_req_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    req: &pb::UpsertContainerRequest,
) {
    let _: pb::UpsertContainerResponse = call_proto(
        host,
        state,
        "tearleads.engine.v1.EngineContainerService/UpsertContainer",
        req,
    )
    .expect("upsertContainer proto RPC");
}

pub(crate) fn upsert_container_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    id: &str,
    organization_id: &str,
    display_name: Option<&str>,
) {
    upsert_container_req_proto(
        host,
        state,
        &pb::UpsertContainerRequest {
            id: id.to_owned(),
            organization_id: organization_id.to_owned(),
            display_name: display_name.map(str::to_owned),
            ..Default::default()
        },
    );
}

pub(crate) fn set_container_primary_doc_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    container_id: &str,
    document_id: Option<&str>,
    peer_seed: &str,
) -> pb::ProjectionContainerNode {
    let resp: pb::SetContainerPrimaryDocumentResponse = call_proto(
        host,
        state,
        "tearleads.engine.v1.EngineContainerService/SetContainerPrimaryDocument",
        &pb::SetContainerPrimaryDocumentRequest {
            container_id: container_id.to_owned(),
            document_id: document_id.map(str::to_owned),
            runtime_peer_seed: peer_seed.to_owned(),
            user_id: None,
        },
    )
    .expect("setContainerPrimaryDocument proto RPC");
    resp.container.expect("container")
}

pub(crate) fn save_document_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    req: &pb::SaveDocumentRequest,
) -> pb::SaveDocumentResponse {
    call_proto(
        host,
        state,
        "tearleads.engine.v1.EngineDocumentService/SaveDocument",
        req,
    )
    .expect("saveDocument proto RPC")
}

pub(crate) fn save_note_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    local_id: &str,
    container_id: &str,
    peer_seed: &str,
    text: &str,
) {
    let _ = save_document_proto(
        host,
        state,
        &save_doc_proto_req(
            local_id,
            peer_seed,
            Some(container_id),
            None,
            None,
            Some(text),
        ),
    );
}

pub(crate) fn set_org_sync_pause_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    organization_id: &str,
    paused: bool,
) {
    let _: pb::SetOrgSyncPauseResponse = call_proto(
        host,
        state,
        "tearleads.engine.v1.EngineOrgService/SetOrgSyncPause",
        &pb::SetOrgSyncPauseRequest {
            organization_id: organization_id.to_owned(),
            paused,
            resume_nonce: None,
        },
    )
    .expect("setOrgSyncPause proto RPC");
}

pub(crate) fn delete_document_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    local_id: &str,
    force: bool,
    purge_blobs: bool,
) -> pb::DeleteDocumentResponse {
    call_proto(
        host,
        state,
        "tearleads.engine.v1.EngineDocumentService/DeleteDocument",
        &pb::DeleteDocumentRequest {
            local_id: local_id.to_owned(),
            force,
            purge_blobs,
            ..Default::default()
        },
    )
    .expect("deleteDocument proto RPC")
}

pub(crate) fn record_blob_thumbnail_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    storage_key: &str,
    status: pb::BlobThumbnailStatus,
    mime_type: Option<&str>,
    renderer_version: Option<u32>,
) -> pb::RecordBlobThumbnailResponse {
    call_proto(
        host,
        state,
        "tearleads.engine.v1.EngineThumbnailService/RecordBlobThumbnail",
        &pb::RecordBlobThumbnailRequest {
            storage_key: storage_key.to_owned(),
            status: status.into(),
            mime_type: mime_type.map(str::to_owned),
            renderer_version,
        },
    )
    .expect("recordBlobThumbnail proto RPC")
}

pub(crate) fn get_blob_thumbnail_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    storage_key: &str,
) -> Option<pb::BlobThumbnailEntry> {
    let resp: pb::GetBlobThumbnailResponse = call_proto(
        host,
        state,
        "tearleads.engine.v1.EngineThumbnailService/GetBlobThumbnail",
        &pb::GetBlobThumbnailRequest {
            storage_key: storage_key.to_owned(),
        },
    )
    .expect("getBlobThumbnail proto RPC");
    resp.thumbnail
}

pub(crate) fn get_container_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    id: &str,
) -> Option<pb::ContainerSummary> {
    let resp: pb::GetContainerResponse = call_proto(
        host,
        state,
        "tearleads.engine.v1.EngineContainerService/GetContainer",
        &pb::GetContainerRequest { id: id.to_owned() },
    )
    .expect("getContainer proto RPC");
    resp.container
}

pub(crate) fn list_slice_revisions_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
) -> Vec<pb::SliceRevisionEntry> {
    let resp: pb::ListSliceRevisionsResponse = call_proto(
        host,
        state,
        "tearleads.engine.v1.EngineSliceService/ListSliceRevisions",
        &pb::ListSliceRevisionsRequest {},
    )
    .expect("listSliceRevisions proto RPC");
    resp.revisions
}

pub(crate) fn search_documents_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    req: &pb::SearchDocumentsRequest,
) -> pb::SearchDocumentsResponse {
    call_proto(
        host,
        state,
        "tearleads.engine.v1.EngineQueryService/SearchDocuments",
        req,
    )
    .expect("searchDocuments proto RPC")
}

pub(crate) fn nullable_fields(pairs: &[(&str, &str)]) -> HashMap<String, pb::NullableStringValue> {
    pairs
        .iter()
        .map(|(k, v)| {
            (
                (*k).to_owned(),
                pb::NullableStringValue {
                    value: Some((*v).to_owned()),
                },
            )
        })
        .collect()
}

/// Builds a `SaveDocumentRequest` for `EngineDocumentService/SaveDocument` tests.
pub(crate) fn save_doc_proto_req(
    local_id: &str,
    runtime_peer_seed: &str,
    container_id: Option<&str>,
    organization_id: Option<&str>,
    document_kind: Option<&str>,
    text: Option<&str>,
) -> pb::SaveDocumentRequest {
    let mut req = pb::SaveDocumentRequest::default();
    local_id.clone_into(&mut req.local_id);
    runtime_peer_seed.clone_into(&mut req.runtime_peer_seed);
    req.container_id = container_id.map(str::to_owned);
    req.organization_id = organization_id.map(str::to_owned);
    req.document_kind = document_kind.map(str::to_owned);
    req.text = text.map(str::to_owned);
    req
}

/// Builds a `DocumentAttachmentInput` for Protobuf `SaveDocument` tests.
pub(crate) fn attachment_input_proto(
    slot_id: &str,
    storage_key: Option<&str>,
    blob_id: Option<&str>,
    name: &str,
    mime_type: Option<&str>,
    byte_length: u64,
    content_sha256: &str,
) -> pb::DocumentAttachmentInput {
    pb::DocumentAttachmentInput {
        slot_id: slot_id.to_owned(),
        storage_key: storage_key.map(str::to_owned),
        blob_id: blob_id.map(str::to_owned),
        name: name.to_owned(),
        mime_type: mime_type.map(str::to_owned),
        byte_length,
        content_sha256: content_sha256.to_owned(),
    }
}

/// Inputs for [`upsert_and_save_note_proto`].
pub(crate) struct SeedFolderNote<'a> {
    pub(crate) container_id: &'a str,
    pub(crate) display_name: &'a str,
    pub(crate) local_id: &'a str,
    pub(crate) document_id: &'a str,
    pub(crate) runtime_peer_seed: &'a str,
    pub(crate) text: &'a str,
}

/// Upserts a writable root-lane folder and saves a synced note inside it via Protobuf.
pub(crate) fn upsert_and_save_note_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    spec: &SeedFolderNote<'_>,
    attachments: Vec<pb::DocumentAttachmentInput>,
) -> Result<pb::SaveDocumentResponse, Box<dyn std::error::Error>> {
    let _: pb::UpsertContainerResponse = call_proto(
        host,
        state,
        "tearleads.engine.v1.EngineContainerService/UpsertContainer",
        &pb::UpsertContainerRequest {
            id: spec.container_id.to_owned(),
            organization_id: "org-1".to_owned(),
            display_name: Some(spec.display_name.to_owned()),
            effective_access_level: Some("write".to_owned()),
            root_lane_member: Some(true),
            ..pb::UpsertContainerRequest::default()
        },
    )?;
    let mut req = save_doc_proto_req(
        spec.local_id,
        spec.runtime_peer_seed,
        Some(spec.container_id),
        Some("org-1"),
        Some("note"),
        Some(spec.text),
    );
    req.document_id = Some(spec.document_id.to_owned());
    req.effective_access_level = Some("write".to_owned());
    req.attachments = attachments;
    call_proto(
        host,
        state,
        "tearleads.engine.v1.EngineDocumentService/SaveDocument",
        &req,
    )
}
