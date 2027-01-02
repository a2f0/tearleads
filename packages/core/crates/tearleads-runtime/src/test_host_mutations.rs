//! Protobuf test helpers for container, document, session, and system RPCs.

use std::collections::HashMap;

use serde_json::Value;
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
};
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1::ErrorResponse;

use crate::host_bridge::EngineHostCallbacks;
use crate::session_state::WasmEngineState;
use crate::test_host_sync::{CTR_SVC, DOC_SVC, REMOTE_SVC, SYNC_SVC, rpc_res, status_rpc};

const SYS_SVC: &str = "tearleads.engine.v1.EngineSystemService";
const SESS_SVC: &str = "tearleads.engine.v1.EngineDocumentSessionService";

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
            rpc_res(host, state, CTR_SVC, $rpc, &req)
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
    rpc_res(host, state, DOC_SVC, "PurgeDocument", &req)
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

/// A change of a folder or note, queued at `at` and not tried yet.
pub(crate) fn pending_intent(
    id: &str,
    (lane, intent_type): (LocalIntentLane, &str),
    subject_id: &str,
    target_container_id: &str,
    at: &str,
) -> LocalIntentRecord {
    LocalIntentRecord {
        id: id.to_owned(),
        lane,
        intent_type: intent_type.to_owned(),
        subject_id: subject_id.to_owned(),
        local_id: None,
        target_container_id: target_container_id.to_owned(),
        source_container_id: None,
        replace_linked_containers: false,
        remote_container_id: None,
        remote_metadata_document_id: None,
        remote_metadata_access_state_hash: None,
        sync_status: LocalIntentSyncStatus::Pending,
        hold: LocalIntentHold::None,
        failure_code: None,
        last_error: None,
        last_attempted_at: None,
        created_at: at.to_owned(),
        updated_at: at.to_owned(),
    }
}

pub(crate) fn migrate_schema_proto(host: &dyn EngineHostCallbacks, state: &mut WasmEngineState) {
    let _: pb::MigrateSchemaResponse = rpc_res(
        host,
        state,
        SYS_SVC,
        "MigrateSchema",
        &pb::MigrateSchemaRequest {},
    )
    .expect("migrate_schema_proto");
}

pub(crate) fn install_blob_key_res_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    blob_key: &[u8],
    blob_namespace: &str,
    allow_local_seeding: bool,
) -> Result<pb::InstallBlobKeyResponse, ErrorResponse> {
    let mut req = pb::InstallBlobKeyRequest::default();
    req.blob_key = blob_key.to_vec();
    blob_namespace.clone_into(&mut req.blob_namespace);
    req.allow_local_seeding = allow_local_seeding;
    rpc_res(host, state, SYS_SVC, "InstallBlobKey", &req)
}

pub(crate) fn move_container_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    container_id: &str,
    target_parent_id: &str,
) -> Result<pb::MoveContainerResponse, ErrorResponse> {
    let mut req = pb::MoveContainerRequest::default();
    container_id.clone_into(&mut req.container_id);
    target_parent_id.clone_into(&mut req.target_parent_id);
    rpc_res(host, state, CTR_SVC, "MoveContainer", &req)
}

pub(crate) fn create_child_req(
    parent_id: &str,
    organization_id: Option<&str>,
    name: &str,
    runtime_peer_seed: &str,
) -> pb::CreateChildContainerRequest {
    let mut req = pb::CreateChildContainerRequest::default();
    parent_id.clone_into(&mut req.parent_id);
    req.organization_id = organization_id.map(str::to_owned);
    name.clone_into(&mut req.name);
    runtime_peer_seed.clone_into(&mut req.runtime_peer_seed);
    req
}

pub(crate) fn create_child_container_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    req: &pb::CreateChildContainerRequest,
) -> Result<pb::CreateChildContainerResponse, ErrorResponse> {
    rpc_res(host, state, CTR_SVC, "CreateChildContainer", req)
}

pub(crate) fn create_child_id_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    parent_id: &str,
    organization_id: Option<&str>,
    name: &str,
    runtime_peer_seed: &str,
) -> String {
    let req = create_child_req(parent_id, organization_id, name, runtime_peer_seed);
    create_child_container_proto(host, state, &req)
        .unwrap_or_else(|err| panic!("create_child_id_proto({name}) failed: {err:?}"))
        .container
        .expect("created child container")
        .id
}

macro_rules! session_rpc {
    ($res_fn:ident, $ok_fn:ident, $rpc:literal, $req:ty, $resp:ty) => {
        pub(crate) fn $res_fn(
            host: &dyn EngineHostCallbacks,
            state: &mut WasmEngineState,
            req: &$req,
        ) -> Result<pb::DocumentSessionSnapshot, ErrorResponse> {
            let resp: $resp = rpc_res(host, state, SESS_SVC, $rpc, req)?;
            Ok(resp.snapshot.expect("session snapshot"))
        }

        pub(crate) fn $ok_fn(
            host: &dyn EngineHostCallbacks,
            state: &mut WasmEngineState,
            req: &$req,
        ) -> pb::DocumentSessionSnapshot {
            $res_fn(host, state, req)
                .unwrap_or_else(|err| panic!(concat!($rpc, "({}) failed: {:?}"), req.local_id, err))
        }
    };
}

session_rpc!(
    open_session_res_proto,
    open_session_proto,
    "OpenDocumentSession",
    pb::OpenDocumentSessionRequest,
    pb::OpenDocumentSessionResponse
);
session_rpc!(
    apply_session_req_res_proto,
    apply_session_req_proto,
    "ApplyDocumentSessionEdit",
    pb::ApplyDocumentSessionEditRequest,
    pb::ApplyDocumentSessionEditResponse
);

pub(crate) fn batch_edit(
    edits: Vec<pb::document_session_edit::Edit>,
) -> pb::document_session_edit::Edit {
    pb::document_session_edit::Edit::Batch(pb::BatchSessionEdit {
        edits: edits
            .into_iter()
            .map(|e| pb::DocumentSessionEdit { edit: Some(e) })
            .collect(),
    })
}

pub(crate) fn patch_fields_edit(pairs: &[(&str, Option<&str>)]) -> pb::document_session_edit::Edit {
    let patch: HashMap<String, pb::NullableStringValue> = pairs
        .iter()
        .map(|(k, v)| {
            (
                (*k).to_owned(),
                pb::NullableStringValue {
                    value: v.map(str::to_owned),
                },
            )
        })
        .collect();
    pb::document_session_edit::Edit::PatchFields(pb::PatchFieldsSessionEdit { patch })
}

pub(crate) fn upsert_row_edit(
    row_id: &str,
    fields: &[(&str, &str)],
    replace_all_fields: bool,
) -> pb::document_session_edit::Edit {
    pb::document_session_edit::Edit::UpsertRow(pb::UpsertRowSessionEdit {
        row_id: row_id.to_owned(),
        fields: fields
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect(),
        replace_all_fields,
        user_id: None,
        at: None,
    })
}

pub(crate) fn delete_row_edit(row_id: &str) -> pb::document_session_edit::Edit {
    pb::document_session_edit::Edit::DeleteRow(pb::DeleteRowSessionEdit {
        row_id: row_id.to_owned(),
    })
}

pub(crate) fn remove_attachments_edit(slot_ids: &[&str]) -> pb::document_session_edit::Edit {
    pb::document_session_edit::Edit::RemoveAttachments(pb::RemoveAttachmentsSessionEdit {
        slot_ids: slot_ids.iter().map(|s| (*s).to_owned()).collect(),
    })
}

pub(crate) fn relink_document_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    req: &pb::RelinkDocumentRequest,
) -> Result<pb::RelinkDocumentResponse, ErrorResponse> {
    rpc_res(host, state, DOC_SVC, "RelinkDocument", req)
}

pub(crate) fn relink_req(local_id: &str) -> pb::RelinkDocumentRequest {
    pb::RelinkDocumentRequest {
        local_id: Some(local_id.to_owned()),
        ..Default::default()
    }
}

pub(crate) fn relink_links_req(
    local_id: &str,
    add: &[&str],
    remove: &[&str],
) -> pb::RelinkDocumentRequest {
    let mut req = relink_req(local_id);
    req.add_container_ids = add.iter().map(|s| (*s).to_owned()).collect();
    req.remove_container_ids = remove.iter().map(|s| (*s).to_owned()).collect();
    req
}

pub(crate) fn relink_move_req(local_id: &str, from: &str, to: &str) -> pb::RelinkDocumentRequest {
    let mut req = relink_links_req(local_id, &[to], &[from]);
    req.target_container_id = Some(to.to_owned());
    req
}

pub(crate) fn relink_replace_req(
    local_id: &str,
    source: Option<&str>,
    target: &str,
) -> pb::RelinkDocumentRequest {
    let mut req = relink_req(local_id);
    req.source_container_id = source.map(str::to_owned);
    req.target_container_id = Some(target.to_owned());
    req.replace_linked_containers = true;
    req
}

pub(crate) fn upsert_synced_ctr_req(
    id: &str,
    org_id: &str,
    parent_id: Option<&str>,
    display_name: Option<&str>,
    server_created_at: Option<&str>,
) -> pb::UpsertContainerRequest {
    let mut req = pb::UpsertContainerRequest::default();
    id.clone_into(&mut req.id);
    org_id.clone_into(&mut req.organization_id);
    req.parent_id = parent_id.map(str::to_owned);
    req.display_name = display_name.map(str::to_owned);
    req.effective_access_level = Some("admin".to_owned());
    req.server_created_at = server_created_at.map(str::to_owned);
    req
}

pub(crate) fn upsert_synced_container_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    id: &str,
    org_id: &str,
    parent_id: Option<&str>,
    display_name: Option<&str>,
    server_created_at: Option<&str>,
) {
    let req = upsert_synced_ctr_req(id, org_id, parent_id, display_name, server_created_at);
    crate::test_host_proto::upsert_container_req_proto(host, state, &req);
}

macro_rules! sync_status_rpcs {
    ($( $fn_name:ident $( / $res_name:ident )? => $rpc:literal : $req:ident -> $resp:ident ; )+) => {
        $(
            pub(crate) fn $fn_name(
                host: &dyn EngineHostCallbacks,
                state: &mut WasmEngineState,
                req: &pb::$req,
            ) -> pb::SyncStatus {
                status_rpc(host, state, SYNC_SVC, $rpc, req, |r: pb::$resp| r.status)
            }
            $(
                pub(crate) fn $res_name(
                    host: &dyn EngineHostCallbacks,
                    state: &mut WasmEngineState,
                    req: &pb::$req,
                ) -> Result<pb::$resp, ErrorResponse> {
                    rpc_res(host, state, SYNC_SVC, $rpc, req)
                }
            )?
        )+
    };
}

sync_status_rpcs! {
    sync_set_session_req_proto => "SyncSetSession": SyncSetSessionRequest -> SyncSetSessionResponse;
    sync_refresh_root_lane_proto => "SyncRefreshRootLane": SyncRefreshRootLaneRequest -> SyncRefreshRootLaneResponse;
    sync_install_credentials_proto / sync_install_credentials_res_proto => "SyncInstallCredentials": SyncInstallCredentialsRequest -> SyncInstallCredentialsResponse;
    sync_request_doc_proto => "SyncRequestDocumentSync": SyncRequestDocumentSyncRequest -> SyncRequestDocumentSyncResponse;
    sync_request_crawl_req_proto => "SyncRequestCrawl": SyncRequestCrawlRequest -> SyncRequestCrawlResponse;
    sync_deliver_http_error_req_proto => "SyncDeliverHttpError": SyncDeliverHttpErrorRequest -> SyncDeliverHttpErrorResponse;
}

pub(crate) fn sync_reset_crawl_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
) -> pb::SyncStatus {
    let req = pb::SyncRequestCrawlRequest {
        reset_backoff: true,
        ..Default::default()
    };
    sync_request_crawl_req_proto(host, state, &req)
}

pub(crate) fn save_doc_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    local_id: &str,
    doc_ctr_org: (Option<&str>, Option<&str>, Option<&str>),
    seed_text: (&str, &str),
) {
    let mut req = crate::test_host_proto::save_doc_proto_req(
        local_id,
        seed_text.0,
        doc_ctr_org.1,
        doc_ctr_org.2,
        None,
        Some(seed_text.1),
    );
    req.document_id = doc_ctr_org.0.map(str::to_owned);
    let _ = crate::test_host_proto::save_document_proto(host, state, &req);
}

pub(crate) fn save_user_note_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    local_id: &str,
    ctr_org: (Option<&str>, Option<&str>),
    seed_user_text: (&str, &str, &str),
) {
    let mut req = crate::test_host_proto::save_doc_proto_req(
        local_id,
        seed_user_text.0,
        ctr_org.0,
        ctr_org.1,
        Some("note"),
        Some(seed_user_text.2),
    );
    req.user_id = Some(seed_user_text.1.to_owned());
    let _ = crate::test_host_proto::save_document_proto(host, state, &req);
}

pub(crate) fn remote_container_mutation_res_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    req: &pb::RemoteContainerMutationRequest,
) -> Result<pb::SyncStatus, ErrorResponse> {
    let resp: pb::RemoteContainerMutationResponse =
        rpc_res(host, state, REMOTE_SVC, "RemoteContainerMutation", req)?;
    Ok(resp.status.expect("remote container mutation status"))
}

pub(crate) fn read_access_req(is_document: bool, id: &str) -> pb::RemoteContainerMutationRequest {
    let mut req = pb::RemoteContainerMutationRequest::default();
    if is_document {
        req.operation = pb::RemoteContainerMutationOperation::ReadDocumentAccess as i32;
        req.document_id = Some(id.to_owned());
    } else {
        req.operation = pb::RemoteContainerMutationOperation::ReadFolderAccess as i32;
        req.container_id = Some(id.to_owned());
    }
    req
}

pub(crate) fn read_folder_access_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    container_id: &str,
) -> pb::SyncStatus {
    let req = read_access_req(false, container_id);
    crate::test_host_sync::remote_container_mutation_proto(host, state, &req)
}

pub(crate) fn read_document_access_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    document_id: &str,
) -> pb::SyncStatus {
    let req = read_access_req(true, document_id);
    crate::test_host_sync::remote_container_mutation_proto(host, state, &req)
}

pub(crate) fn share_container_req(
    author: pb::SyncAuthorCredentials,
    container_id: &str,
    subject_id: &str,
    access_level: &str,
) -> pb::RemoteContainerMutationRequest {
    let mut req = pb::RemoteContainerMutationRequest::default();
    req.operation = pb::RemoteContainerMutationOperation::Share as i32;
    req.author = Some(author);
    req.container_id = Some(container_id.to_owned());
    req.subject_id = Some(subject_id.to_owned());
    req.access_level = Some(access_level.to_owned());
    req
}

pub(crate) fn revoke_container_req(
    author: pb::SyncAuthorCredentials,
    container_id: &str,
    subject_id: &str,
) -> pb::RemoteContainerMutationRequest {
    let mut req = pb::RemoteContainerMutationRequest::default();
    req.operation = pb::RemoteContainerMutationOperation::Revoke as i32;
    req.author = Some(author);
    req.container_id = Some(container_id.to_owned());
    req.subject_id = Some(subject_id.to_owned());
    req
}

pub(crate) fn sync_status_res_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
) -> Result<pb::GetSyncStatusResponse, ErrorResponse> {
    rpc_res(
        host,
        state,
        SYNC_SVC,
        "GetSyncStatus",
        &pb::GetSyncStatusRequest {},
    )
}

pub(crate) fn sync_install_enrolled_creds_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    org_id: &str,
    user_id: &str,
    runtime_peer_seed: &str,
) -> pb::SyncStatus {
    let mut author = pb::SyncAuthorCredentials::default();
    org_id.clone_into(&mut author.organization_id);
    user_id.clone_into(&mut author.signer_user_id);
    author.use_enrolled_device_signer = true;
    let mut req = pb::SyncInstallCredentialsRequest::default();
    req.author = Some(author);
    runtime_peer_seed.clone_into(&mut req.runtime_peer_seed);
    sync_install_credentials_proto(host, state, &req)
}

pub(crate) fn sync_refresh_root_req(
    confirm_root_child_listing: bool,
    organization_id: Option<&str>,
) -> pb::SyncRefreshRootLaneRequest {
    pb::SyncRefreshRootLaneRequest {
        confirm_root_child_listing,
        include_active_root_child_lane: false,
        organization_id: organization_id.map(str::to_owned),
        clear_principal_policy_caches: false,
    }
}

pub(crate) fn sync_start_session_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    origin_user_dev: (&str, &str, &str),
    token_ms_ticket: (&str, u64, Option<&str>),
) -> pb::SyncStatus {
    let (origin, user_id, device_id) = origin_user_dev;
    let (token, issued_at_ms, ws_ticket) = token_ms_ticket;
    let _ = crate::test_host_sync::sync_init_origin_proto(
        host, state, origin, None, user_id, device_id,
    );
    crate::test_host_sync::sync_set_session_proto(
        host,
        state,
        user_id,
        token,
        issued_at_ms,
        ws_ticket,
    )
}

pub(crate) fn find_proto_http(status: &pb::SyncStatus) -> Option<(u64, String, String, Value)> {
    let req = crate::test_host_proto::find_send_http_effect(status)?;
    let method = match req.method() {
        pb::SyncHttpMethod::Get => "GET",
        pb::SyncHttpMethod::Post => "POST",
        pb::SyncHttpMethod::Put => "PUT",
        pb::SyncHttpMethod::Patch => "PATCH",
        pb::SyncHttpMethod::Delete => "DELETE",
        pb::SyncHttpMethod::Unspecified => "",
    };
    Some((
        req.request_id,
        method.to_owned(),
        req.url.clone(),
        decode_send_http_body(req),
    ))
}
