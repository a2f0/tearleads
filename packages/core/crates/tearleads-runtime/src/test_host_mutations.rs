//! Protobuf test helpers for container/document delete, purge, and Trash RPCs.

use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1::ErrorResponse;

use crate::host_bridge::EngineHostCallbacks;
use crate::session_state::WasmEngineState;
use crate::test_host_proto::call_proto_result;

const CTR_SVC: &str = "tearleads.engine.v1.EngineContainerService";
const DOC_SVC: &str = "tearleads.engine.v1.EngineDocumentService";

fn call_rpc<Req, Resp>(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    svc: &str,
    rpc: &str,
    req: &Req,
) -> Result<Resp, ErrorResponse>
where
    Req: tearleads_proto::Message,
    Resp: tearleads_proto::Message + Default,
{
    call_proto_result(host, state, &format!("{svc}/{rpc}"), req)
}

#[derive(Clone, Debug)]
pub(crate) enum PurgeRpc {
    EmptyTrash {
        trash_container_id: String,
        continuation: Option<String>,
    },
    PurgeContainer {
        container_id: String,
        continuation: Option<String>,
    },
    DeleteContainer {
        container_id: String,
        required_ancestor_id: Option<String>,
    },
    PurgeDocument {
        local_id: String,
        document_id: Option<String>,
        expected_container_id: Option<String>,
        expected_trash_id: Option<String>,
    },
}

impl PurgeRpc {
    pub(crate) fn empty_trash(trash_container_id: &str) -> Self {
        Self::empty_trash_cont(trash_container_id, None)
    }

    pub(crate) fn empty_trash_cont(trash_container_id: &str, continuation: Option<&str>) -> Self {
        Self::EmptyTrash {
            trash_container_id: trash_container_id.to_owned(),
            continuation: continuation.map(str::to_owned),
        }
    }

    pub(crate) fn purge_container(container_id: &str) -> Self {
        Self::purge_container_cont(container_id, None)
    }

    pub(crate) fn purge_container_cont(container_id: &str, continuation: Option<&str>) -> Self {
        Self::PurgeContainer {
            container_id: container_id.to_owned(),
            continuation: continuation.map(str::to_owned),
        }
    }

    pub(crate) fn delete_container(container_id: &str) -> Self {
        Self::DeleteContainer {
            container_id: container_id.to_owned(),
            required_ancestor_id: None,
        }
    }

    pub(crate) fn delete_container_under(container_id: &str, required_ancestor_id: &str) -> Self {
        Self::DeleteContainer {
            container_id: container_id.to_owned(),
            required_ancestor_id: Some(required_ancestor_id.to_owned()),
        }
    }

    pub(crate) fn purge_doc(local_id: &str, document_id: Option<&str>) -> Self {
        Self::PurgeDocument {
            local_id: local_id.to_owned(),
            document_id: document_id.map(str::to_owned),
            expected_container_id: None,
            expected_trash_id: None,
        }
    }

    pub(crate) fn purge_doc_in(
        local_id: &str,
        document_id: Option<&str>,
        expected_container_id: &str,
        expected_trash_id: &str,
    ) -> Self {
        Self::PurgeDocument {
            local_id: local_id.to_owned(),
            document_id: document_id.map(str::to_owned),
            expected_container_id: Some(expected_container_id.to_owned()),
            expected_trash_id: Some(expected_trash_id.to_owned()),
        }
    }
}

pub(crate) fn delete_container_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    container_id: &str,
    required_ancestor_id: Option<&str>,
) -> Result<pb::DeleteContainerResponse, ErrorResponse> {
    let mut req = pb::DeleteContainerRequest::default();
    container_id.clone_into(&mut req.container_id);
    req.required_ancestor_id = required_ancestor_id.map(str::to_owned);
    call_rpc(host, state, CTR_SVC, "DeleteContainer", &req)
}

pub(crate) fn purge_container_res_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    container_id: &str,
    continuation: Option<&str>,
) -> Result<pb::PurgeContainerResponse, ErrorResponse> {
    let mut req = pb::PurgeContainerRequest::default();
    container_id.clone_into(&mut req.container_id);
    req.continuation = continuation.map(str::to_owned);
    call_rpc(host, state, CTR_SVC, "PurgeContainer", &req)
}

pub(crate) fn empty_trash_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    trash_container_id: &str,
    continuation: Option<&str>,
) -> Result<pb::EmptyTrashResponse, ErrorResponse> {
    let mut req = pb::EmptyTrashRequest::default();
    trash_container_id.clone_into(&mut req.trash_container_id);
    req.continuation = continuation.map(str::to_owned);
    call_rpc(host, state, CTR_SVC, "EmptyTrash", &req)
}

pub(crate) fn purge_document_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    local_id: &str,
    document_id: Option<&str>,
    expected_container_id: Option<&str>,
    expected_trash_id: Option<&str>,
) -> Result<pb::PurgeDocumentResponse, ErrorResponse> {
    let mut req = pb::PurgeDocumentRequest::default();
    local_id.clone_into(&mut req.local_id);
    req.document_id = document_id.map(str::to_owned);
    req.expected_container_id = expected_container_id.map(str::to_owned);
    req.expected_trash_id = expected_trash_id.map(str::to_owned);
    call_rpc(host, state, DOC_SVC, "PurgeDocument", &req)
}

pub(crate) fn start_purge_rpc_res_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    rpc: &PurgeRpc,
) -> Result<pb::SyncStatus, ErrorResponse> {
    match rpc {
        PurgeRpc::EmptyTrash {
            trash_container_id,
            continuation,
        } => {
            let resp = empty_trash_proto(host, state, trash_container_id, continuation.as_deref())?;
            match resp.outcome {
                Some(pb::empty_trash_response::Outcome::RemoteSyncStatus(status)) => Ok(status),
                other => panic!("expected remote EmptyTrash sync status, got {other:?}"),
            }
        }
        PurgeRpc::PurgeContainer {
            container_id,
            continuation,
        } => {
            let resp =
                purge_container_res_proto(host, state, container_id, continuation.as_deref())?;
            match resp.outcome {
                Some(pb::purge_container_response::Outcome::RemoteSyncStatus(status)) => Ok(status),
                other => panic!("expected remote PurgeContainer sync status, got {other:?}"),
            }
        }
        PurgeRpc::DeleteContainer {
            container_id,
            required_ancestor_id,
        } => {
            let resp =
                delete_container_proto(host, state, container_id, required_ancestor_id.as_deref())?;
            match resp.outcome {
                Some(pb::delete_container_response::Outcome::RemoteSyncStatus(status)) => {
                    Ok(status)
                }
                other => panic!("expected remote DeleteContainer sync status, got {other:?}"),
            }
        }
        PurgeRpc::PurgeDocument {
            local_id,
            document_id,
            expected_container_id,
            expected_trash_id,
        } => {
            let resp = purge_document_proto(
                host,
                state,
                local_id,
                document_id.as_deref(),
                expected_container_id.as_deref(),
                expected_trash_id.as_deref(),
            )?;
            match resp.outcome {
                Some(pb::purge_document_response::Outcome::RemoteSyncStatus(status)) => Ok(status),
                other => panic!("expected remote PurgeDocument sync status, got {other:?}"),
            }
        }
    }
}

pub(crate) fn start_purge_rpc_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    rpc: &PurgeRpc,
) -> pb::SyncStatus {
    start_purge_rpc_res_proto(host, state, rpc)
        .unwrap_or_else(|err| panic!("start_purge_rpc_proto({rpc:?}) failed: {err:?}"))
}

pub(crate) fn expect_local_purge_doc(
    resp: pb::PurgeDocumentResponse,
) -> pb::LocalPurgeDocumentResult {
    match resp.outcome {
        Some(pb::purge_document_response::Outcome::Local(local)) => local,
        other => panic!("expected local PurgeDocument result, got {other:?}"),
    }
}

pub(crate) fn expect_local_purge_ctr(
    resp: pb::PurgeContainerResponse,
) -> pb::LocalPurgeContainerResult {
    match resp.outcome {
        Some(pb::purge_container_response::Outcome::Local(local)) => local,
        other => panic!("expected local PurgeContainer result, got {other:?}"),
    }
}

pub(crate) fn expect_local_empty_trash(
    resp: pb::EmptyTrashResponse,
) -> pb::LocalPurgeContainerResult {
    match resp.outcome {
        Some(pb::empty_trash_response::Outcome::Local(local)) => local,
        other => panic!("expected local EmptyTrash result, got {other:?}"),
    }
}
