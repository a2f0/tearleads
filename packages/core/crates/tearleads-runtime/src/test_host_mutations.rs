//! Protobuf test helpers for container/document delete, purge, and Trash RPCs.

use serde_json::Value;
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

macro_rules! ctr_opt_rpc {
    ($fn_name:ident, $rpc:literal, $req:ty, $resp:ty, $id_field:ident, $opt_field:ident) => {
        pub(crate) fn $fn_name(
            host: &dyn EngineHostCallbacks,
            state: &mut WasmEngineState,
            id: &str,
            opt: Option<&str>,
        ) -> Result<$resp, ErrorResponse> {
            let mut req = <$req>::default();
            id.clone_into(&mut req.$id_field);
            req.$opt_field = opt.map(str::to_owned);
            call_rpc(host, state, CTR_SVC, $rpc, &req)
        }
    };
}

ctr_opt_rpc!(
    delete_container_proto,
    "DeleteContainer",
    pb::DeleteContainerRequest,
    pb::DeleteContainerResponse,
    container_id,
    required_ancestor_id
);
ctr_opt_rpc!(
    purge_container_res_proto,
    "PurgeContainer",
    pb::PurgeContainerRequest,
    pb::PurgeContainerResponse,
    container_id,
    continuation
);
ctr_opt_rpc!(
    empty_trash_proto,
    "EmptyTrash",
    pb::EmptyTrashRequest,
    pb::EmptyTrashResponse,
    trash_container_id,
    continuation
);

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

macro_rules! expect_outcome {
    ($expr:expr, $pat:path, $label:literal) => {
        match $expr {
            Some($pat(value)) => value,
            other => panic!(concat!("expected ", $label, ", got {:?}"), other),
        }
    };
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
        } => Ok(expect_outcome!(
            empty_trash_proto(host, state, trash_container_id, continuation.as_deref())?.outcome,
            pb::empty_trash_response::Outcome::RemoteSyncStatus,
            "remote EmptyTrash sync status"
        )),
        PurgeRpc::PurgeContainer {
            container_id,
            continuation,
        } => Ok(expect_outcome!(
            purge_container_res_proto(host, state, container_id, continuation.as_deref())?.outcome,
            pb::purge_container_response::Outcome::RemoteSyncStatus,
            "remote PurgeContainer sync status"
        )),
        PurgeRpc::DeleteContainer {
            container_id,
            required_ancestor_id,
        } => Ok(expect_outcome!(
            delete_container_proto(host, state, container_id, required_ancestor_id.as_deref())?
                .outcome,
            pb::delete_container_response::Outcome::RemoteSyncStatus,
            "remote DeleteContainer sync status"
        )),
        PurgeRpc::PurgeDocument {
            local_id,
            document_id,
            expected_container_id,
            expected_trash_id,
        } => Ok(expect_outcome!(
            purge_document_proto(
                host,
                state,
                local_id,
                document_id.as_deref(),
                expected_container_id.as_deref(),
                expected_trash_id.as_deref(),
            )?
            .outcome,
            pb::purge_document_response::Outcome::RemoteSyncStatus,
            "remote PurgeDocument sync status"
        )),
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

pub(crate) fn decode_send_http_body(req: &pb::SendHttpEffect) -> Value {
    req.body
        .as_deref()
        .map_or(Value::Null, |bytes| serde_json::from_slice(bytes).unwrap())
}

pub(crate) fn expect_local_purge_doc(
    resp: pb::PurgeDocumentResponse,
) -> pb::LocalPurgeDocumentResult {
    expect_outcome!(
        resp.outcome,
        pb::purge_document_response::Outcome::Local,
        "local PurgeDocument result"
    )
}

pub(crate) fn expect_local_purge_ctr(
    resp: pb::PurgeContainerResponse,
) -> pb::LocalPurgeContainerResult {
    expect_outcome!(
        resp.outcome,
        pb::purge_container_response::Outcome::Local,
        "local PurgeContainer result"
    )
}

pub(crate) fn expect_local_empty_trash(
    resp: pb::EmptyTrashResponse,
) -> pb::LocalPurgeContainerResult {
    expect_outcome!(
        resp.outcome,
        pb::empty_trash_response::Outcome::Local,
        "local EmptyTrash result"
    )
}
