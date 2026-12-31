//! Shared sync & remote-workflow binary Protobuf RPC test helpers.

use std::collections::HashMap;

use serde_json::{Value, json};
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1::{ErrorResponse, IdentityKeyPairs};

use crate::host_bridge::EngineHostCallbacks;
use crate::session_state::WasmEngineState;
use crate::test_host_proto::{
    call_proto_ok, call_proto_result, deliver_http_json_proto, find_send_http_effect,
    sync_step_proto,
};

pub(crate) const SYNC_SVC: &str = "tearleads.engine.v1.EngineSyncService";
const REMOTE_SVC: &str = "tearleads.engine.v1.EngineRemoteWorkflowService";
pub(crate) const CTR_SVC: &str = "tearleads.engine.v1.EngineContainerService";
pub(crate) const DOC_SVC: &str = "tearleads.engine.v1.EngineDocumentService";

pub(crate) fn rpc_res<Req: tearleads_proto::Message, Resp: tearleads_proto::Message + Default>(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    svc: &str,
    rpc: &str,
    req: &Req,
) -> Result<Resp, ErrorResponse> {
    call_proto_result(host, state, &format!("{svc}/{rpc}"), req)
}

pub(crate) fn status_rpc<Req, Resp>(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    svc: &str,
    rpc: &str,
    req: &Req,
    extract: fn(Resp) -> Option<pb::SyncStatus>,
) -> pb::SyncStatus
where
    Req: tearleads_proto::Message,
    Resp: tearleads_proto::Message + Default,
{
    let method = format!("{svc}/{rpc}");
    extract(call_proto_ok(host, state, &method, req)).expect("sync status")
}

pub(crate) fn open_identity_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    signing_public_key: &[u8],
    signing_secret_key: &[u8],
    encapsulation_public_key: &[u8],
    encapsulation_secret_key: &[u8],
) -> pb::OpenIdentityResponse {
    let key_pairs = IdentityKeyPairs {
        signing_public_key: signing_public_key.to_vec(),
        signing_secret_key: signing_secret_key.to_vec(),
        encapsulation_public_key: encapsulation_public_key.to_vec(),
        encapsulation_secret_key: encapsulation_secret_key.to_vec(),
    };
    call_proto_ok(
        host,
        state,
        "tearleads.engine.v1.EngineIdentityService/OpenIdentity",
        &pb::OpenIdentityRequest {
            key_pairs: Some(key_pairs),
        },
    )
}

macro_rules! remote_status_rpc {
    ($fn_name:ident, $rpc:literal, $req:ident, $resp:ident) => {
        pub(crate) fn $fn_name(
            host: &dyn EngineHostCallbacks,
            state: &mut WasmEngineState,
            req: &pb::$req,
        ) -> pb::SyncStatus {
            status_rpc(host, state, REMOTE_SVC, $rpc, req, |r: pb::$resp| r.status)
        }
    };
}

remote_status_rpc!(
    remote_auth_proto,
    "RemoteAuthWorkflow",
    RemoteAuthWorkflowRequest,
    RemoteAuthWorkflowResponse
);
remote_status_rpc!(
    remote_org_proto,
    "RemoteOrgWorkflow",
    RemoteOrgWorkflowRequest,
    RemoteOrgWorkflowResponse
);
remote_status_rpc!(
    remote_container_mutation_proto,
    "RemoteContainerMutation",
    RemoteContainerMutationRequest,
    RemoteContainerMutationResponse
);

pub(crate) fn take_remote_result_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    workflow_id: u64,
    claim_token: &str,
) -> pb::TakeRemoteWorkflowResultResponse {
    call_proto_ok(
        host,
        state,
        &format!("{REMOTE_SVC}/TakeRemoteWorkflowResult"),
        &pb::TakeRemoteWorkflowResultRequest {
            workflow_id,
            claim_token: claim_token.to_owned(),
        },
    )
}

pub(crate) fn sync_init_origin_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    api_origin: &str,
    app_kind: Option<&str>,
    user_id: &str,
    device_id: &str,
) -> pb::SyncStatus {
    let req = pb::SyncInitRequest {
        api_origin: api_origin.to_owned(),
        app_kind: app_kind.map(str::to_owned),
        user_id: user_id.to_owned(),
        device_id: device_id.to_owned(),
        transparency_trust_manifest_json: None,
        loro_lifetime: None,
    };
    status_rpc(
        host,
        state,
        SYNC_SVC,
        "SyncInit",
        &req,
        |r: pb::SyncInitResponse| r.status,
    )
}

pub(crate) fn sync_set_session_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    user_id: &str,
    token: &str,
    issued_at_ms: u64,
    ws_ticket: Option<&str>,
) -> pb::SyncStatus {
    let req = pb::SyncSetSessionRequest {
        user_id: user_id.to_owned(),
        token: token.to_owned(),
        issued_at_ms,
        login_ws_ticket: ws_ticket.map(|t| pb::SyncLoginWsTicket {
            ticket: t.to_owned(),
            issued_at_ms,
        }),
    };
    status_rpc(
        host,
        state,
        SYNC_SVC,
        "SyncSetSession",
        &req,
        |r: pb::SyncSetSessionResponse| r.status,
    )
}

pub(crate) fn sync_status_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
) -> pb::SyncStatus {
    status_rpc(
        host,
        state,
        SYNC_SVC,
        "GetSyncStatus",
        &pb::GetSyncStatusRequest {},
        |r: pb::GetSyncStatusResponse| r.status,
    )
}

pub(crate) fn sync_logout_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
) -> pb::SyncStatus {
    sync_logout_with_revoke_proto(host, state, None)
}

pub(crate) fn sync_request_crawl_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    parent_id: Option<&str>,
    container_id: Option<&str>,
) -> pb::SyncStatus {
    let req = pb::SyncRequestCrawlRequest {
        parent_id: parent_id.map(str::to_owned),
        container_id: container_id.map(str::to_owned),
        ..Default::default()
    };
    status_rpc(
        host,
        state,
        SYNC_SVC,
        "SyncRequestCrawl",
        &req,
        |r: pb::SyncRequestCrawlResponse| r.status,
    )
}

pub(crate) fn sync_on_ws_open_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
) -> pb::SyncStatus {
    status_rpc(
        host,
        state,
        SYNC_SVC,
        "SyncOnWsOpen",
        &pb::SyncOnWsOpenRequest {},
        |r: pb::SyncOnWsOpenResponse| r.status,
    )
}

pub(crate) fn sync_on_ws_frame_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    text: &str,
) -> pb::SyncStatus {
    let req = pb::SyncOnWsFrameRequest {
        text: text.to_owned(),
    };
    status_rpc(
        host,
        state,
        SYNC_SVC,
        "SyncOnWsFrame",
        &req,
        |r: pb::SyncOnWsFrameResponse| r.status,
    )
}

macro_rules! sync_field_rpc {
    ($fn_name:ident, $arg:ident : $arg_ty:ty, $rpc:literal, $req:ident, $resp:ident) => {
        pub(crate) fn $fn_name(
            host: &dyn EngineHostCallbacks,
            state: &mut WasmEngineState,
            $arg: $arg_ty,
        ) -> pb::SyncStatus {
            status_rpc(
                host,
                state,
                SYNC_SVC,
                $rpc,
                &pb::$req { $arg },
                |r: pb::$resp| r.status,
            )
        }
    };
}

sync_field_rpc!(
    sync_on_ws_close_proto,
    code: Option<u32>,
    "SyncOnWsClose",
    SyncOnWsCloseRequest,
    SyncOnWsCloseResponse
);
sync_field_rpc!(
    sync_on_timer_proto,
    timer_id: u64,
    "SyncOnTimer",
    SyncOnTimerRequest,
    SyncOnTimerResponse
);
sync_field_rpc!(
    sync_logout_with_revoke_proto,
    revoke_session: Option<bool>,
    "SyncLogout",
    SyncLogoutRequest,
    SyncLogoutResponse
);
sync_field_rpc!(
    sync_set_online_proto,
    online: bool,
    "SyncSetOnline",
    SyncSetOnlineRequest,
    SyncSetOnlineResponse
);

pub(crate) fn deliver_http_raw_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    request_id: u64,
    status: u32,
    body: Vec<u8>,
) -> pb::SyncStatus {
    let req = pb::SyncDeliverHttpResponseRequest {
        request_id,
        status,
        headers: Vec::new(),
        body,
    };
    status_rpc(
        host,
        state,
        SYNC_SVC,
        "SyncDeliverHttpResponse",
        &req,
        |r: pb::SyncDeliverHttpResponseResponse| r.status,
    )
}

pub(crate) fn sync_deliver_http_error_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    request_id: u64,
    message: &str,
) -> pb::SyncStatus {
    let req = pb::SyncDeliverHttpErrorRequest {
        request_id,
        message: message.to_owned(),
        response_rejected: false,
    };
    status_rpc(
        host,
        state,
        SYNC_SVC,
        "SyncDeliverHttpError",
        &req,
        |r: pb::SyncDeliverHttpErrorResponse| r.status,
    )
}

pub(crate) fn sync_install_basic_author_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    runtime_peer_seed: &str,
    org_id: &str,
    user_id: &str,
    device_id: &str,
    signing_keypair: (&[u8], &[u8]),
) {
    let (verify_key, secret_key) = signing_keypair;
    let mut req = pb::SyncInstallCredentialsRequest::default();
    req.runtime_peer_seed = runtime_peer_seed.to_owned();
    req.author = Some(pb::SyncAuthorCredentials {
        organization_id: org_id.to_owned(),
        signer_user_id: user_id.to_owned(),
        signer_device_id: Some(device_id.to_owned()),
        use_enrolled_device_signer: false,
        signer_public_key: Some(verify_key.to_vec()),
        signer_secret_key: Some(secret_key.to_vec()),
        use_open_root_identity: false,
        root_signing_key_fingerprint: None,
    });
    req.caller_keys = Some(pb::SyncCallerUnwrapKeys {
        user_secret_keys_by_fingerprint: HashMap::new(),
        group_secret_keys_by_epoch_id: HashMap::new(),
        use_open_root_identity: false,
        root_signing_key_fingerprint: None,
    });
    let _: pb::SyncInstallCredentialsResponse = call_proto_ok(
        host,
        state,
        &format!("{SYNC_SVC}/SyncInstallCredentials"),
        &req,
    );
}

pub(crate) fn require_send_http_effect(status: &pb::SyncStatus) -> &pb::SendHttpEffect {
    find_send_http_effect(status).expect("expected sendHttp effect")
}

pub(crate) fn find_send_http_by_url<'a>(
    status: &'a pb::SyncStatus,
    needle: &str,
) -> Option<&'a pb::SendHttpEffect> {
    status.effects.iter().find_map(|eff| match &eff.effect {
        Some(pb::host_effect::Effect::SendHttp(http)) if http.url.contains(needle) => Some(http),
        _ => None,
    })
}

pub(crate) fn list_security_incidents_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
) -> Vec<pb::SecurityIncidentSummary> {
    call_proto_ok::<_, pb::ListSecurityIncidentsResponse>(
        host,
        state,
        "tearleads.engine.v1.EngineOrgService/ListSecurityIncidents",
        &pb::ListSecurityIncidentsRequest { limit: None },
    )
    .incidents
}

pub(crate) fn record_security_incident_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    code: &str,
    operation: &str,
    object_kind: &str,
    object_id: Option<&str>,
    organization_id: Option<&str>,
) {
    let _: pb::RecordSecurityIncidentResponse = call_proto_ok(
        host,
        state,
        "tearleads.engine.v1.EngineOrgService/RecordSecurityIncident",
        &pb::RecordSecurityIncidentRequest {
            code: code.to_owned(),
            operation: operation.to_owned(),
            object_kind: object_kind.to_owned(),
            object_id: object_id.map(str::to_owned),
            organization_id: organization_id.map(str::to_owned),
            trust_domain: None,
            evidence_hashes: HashMap::new(),
            detected_at: None,
            last_detected_at: None,
            occurrence_count: None,
        },
    );
}

fn query_empty<Req, Resp, Out>(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    rpc: &str,
    extract: fn(Resp) -> Out,
) -> Out
where
    Req: tearleads_proto::Message + Default,
    Resp: tearleads_proto::Message + Default,
{
    let method = format!("tearleads.engine.v1.EngineQueryService/{rpc}");
    extract(call_proto_ok(host, state, &method, &Req::default()))
}

pub(crate) fn list_download_history_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
) -> Vec<pb::CompletedDownloadItem> {
    query_empty::<pb::ListDownloadHistoryRequest, pb::ListDownloadHistoryResponse, _>(
        host,
        state,
        "ListDownloadHistory",
        |r| r.items,
    )
}

pub(crate) fn clear_download_history_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
) -> bool {
    query_empty::<pb::ClearDownloadHistoryRequest, pb::ClearDownloadHistoryResponse, _>(
        host,
        state,
        "ClearDownloadHistory",
        |r| r.cleared,
    )
}

pub(crate) fn find_send_ws_text_effect(status: &pb::SyncStatus) -> Option<&str> {
    status.effects.iter().find_map(|eff| match &eff.effect {
        Some(pb::host_effect::Effect::SendWebSocket(ws)) => match &ws.frame {
            Some(pb::send_web_socket_effect::Frame::Text(text)) => Some(text.as_str()),
            _ => None,
        },
        _ => None,
    })
}

pub(crate) fn send_known_containers_ack_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    send_text: &str,
) -> pb::SyncStatus {
    let decl: Value = serde_json::from_str(send_text).expect("valid known_containers JSON");
    let ack = json!({
        "type": "known_containers_ack",
        "declarationId": decl["declarationId"],
        "containerIds": decl["containerIds"],
    });
    sync_on_ws_frame_proto(host, state, &ack.to_string())
}

pub(crate) fn acknowledge_ws_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
) -> pb::SyncStatus {
    let _ = sync_request_crawl_proto(host, state, None, None);
    let mut step = sync_step_proto(host, state);
    if let Some(http) = find_send_http_by_url(&step, "/auth/ws-ticket") {
        let req_id = http.request_id;
        step = deliver_http_json_proto(host, state, req_id, 200, &json!({ "ticket": "ws-t1" }));
    }
    let open = sync_on_ws_open_proto(host, state);
    let send_text = if let Some(text) = find_send_ws_text_effect(&open) {
        text.to_owned()
    } else {
        let crawl_id = open
            .pending_http_request_id
            .or(step.pending_http_request_id)
            .unwrap_or_else(|| panic!("no crawl http: open={open:?} step={step:?}"));
        let done = deliver_http_json_proto(
            host,
            state,
            crawl_id,
            200,
            &json!({ "results": [{
                "laneId": "root",
                "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": Value::Null },
            }] }),
        );
        find_send_ws_text_effect(&done)
            .unwrap_or_else(|| panic!("no sendWebSocket: done={done:?} open={open:?}"))
            .to_owned()
    };
    send_known_containers_ack_proto(host, state, &send_text)
}

pub(crate) fn find_scheduled_timer_effect(status: &pb::SyncStatus) -> Option<(u64, u64)> {
    status.effects.iter().find_map(|eff| match &eff.effect {
        Some(pb::host_effect::Effect::ScheduleTimer(t)) => Some((t.timer_id, t.delay_ms)),
        _ => None,
    })
}

pub(crate) fn parse_workflow_data_json(wf: &pb::RemoteWorkflowResult) -> Value {
    serde_json::from_str(wf.data_json.as_deref().expect("workflow data_json"))
        .expect("valid workflow data JSON")
}

pub(crate) fn clear_session_proto(host: &dyn EngineHostCallbacks, state: &mut WasmEngineState) {
    let _: pb::ClearSessionResponse = call_proto_ok(
        host,
        state,
        "tearleads.engine.v1.EngineSystemService/ClearSession",
        &pb::ClearSessionRequest {},
    );
}

pub(crate) fn bootstrap_local_root_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    container_id: Option<&str>,
    runtime_peer_seed: Option<&str>,
) -> String {
    let mut req = pb::BootstrapLocalRootContainerRequest::default();
    req.container_id = container_id.map(str::to_owned);
    req.runtime_peer_seed = runtime_peer_seed.map(str::to_owned);
    let resp: pb::BootstrapLocalRootContainerResponse = call_proto_ok(
        host,
        state,
        "tearleads.engine.v1.EngineContainerService/BootstrapLocalRootContainer",
        &req,
    );
    resp.container_id
}

pub(crate) fn set_container_icon_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    container_id: &str,
    icon: Option<&str>,
    runtime_peer_seed: &str,
    user_id: Option<&str>,
) -> pb::ProjectionContainerNode {
    let mut req = pb::SetContainerIconRequest::default();
    container_id.clone_into(&mut req.container_id);
    req.icon = icon.map(str::to_owned);
    runtime_peer_seed.clone_into(&mut req.runtime_peer_seed);
    req.user_id = user_id.map(str::to_owned);
    call_proto_ok::<_, pb::SetContainerIconResponse>(
        host,
        state,
        "tearleads.engine.v1.EngineContainerService/SetContainerIcon",
        &req,
    )
    .container
    .expect("set_container_icon container")
}

pub(crate) fn discard_blocked_container_create_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    container_id: &str,
) -> Result<bool, ErrorResponse> {
    call_proto_result::<_, pb::DiscardBlockedContainerCreateResponse>(
        host,
        state,
        "tearleads.engine.v1.EngineContainerService/DiscardBlockedContainerCreate",
        &pb::DiscardBlockedContainerCreateRequest {
            container_id: container_id.to_owned(),
        },
    )
    .map(|resp| resp.discarded)
}

pub(crate) fn set_identity_account_binding_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    trust_domain: &str,
    user_id: &str,
    keys: (&[u8], &[u8]),
    provenance: pb::IdentityPinProvenance,
) {
    let _: pb::SetIdentityAccountBindingResponse = call_proto_ok(
        host,
        state,
        "tearleads.engine.v1.EngineOrgService/SetIdentityAccountBinding",
        &pb::SetIdentityAccountBindingRequest {
            identity_trust_domain: trust_domain.to_owned(),
            user_id: user_id.to_owned(),
            signing_public_key: keys.0.to_vec(),
            encapsulation_public_key: keys.1.to_vec(),
            provenance: provenance as i32,
            first_seen_at: None,
        },
    );
}

macro_rules! result_rpcs {
    ($( $fn_name:ident($svc:expr, $rpc:literal, $req:ident $( { $field:ident } )?) -> $resp:ident; )*) => {
        $( result_rpcs!(@one $fn_name, $svc, $rpc, $req $( { $field } )?, $resp); )*
    };
    (@one $fn_name:ident, $svc:expr, $rpc:literal, $req:ident, $resp:ident) => {
        pub(crate) fn $fn_name(
            host: &dyn EngineHostCallbacks,
            state: &mut WasmEngineState,
            req: &pb::$req,
        ) -> Result<pb::$resp, ErrorResponse> {
            rpc_res(host, state, $svc, $rpc, req)
        }
    };
    (@one $fn_name:ident, $svc:expr, $rpc:literal, $req:ident { $field:ident }, $resp:ident) => {
        pub(crate) fn $fn_name(
            host: &dyn EngineHostCallbacks,
            state: &mut WasmEngineState,
            id: &str,
        ) -> Result<pb::$resp, ErrorResponse> {
            rpc_res(host, state, $svc, $rpc, &pb::$req { $field: id.to_owned() })
        }
    };
}

result_rpcs! {
    restore_document_content_proto(DOC_SVC, "RestoreDocumentContent", RestoreDocumentContentRequest) -> RestoreDocumentContentResponse;
    ensure_system_container_proto(CTR_SVC, "EnsureSystemContainer", EnsureSystemContainerRequest) -> EnsureSystemContainerResponse;
    cancel_container_move_proto(CTR_SVC, "CancelContainerMove", CancelContainerMoveRequest { container_id }) -> CancelContainerMoveResponse;
    read_document_proto(DOC_SVC, "ReadDocument", ReadDocumentRequest { local_id }) -> ReadDocumentResponse;
}

pub(crate) fn clear_remote_sync_state_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    organization_id: &str,
    now_iso: Option<&str>,
    replacement: Option<pb::RemoteSyncStateReplacement>,
) -> Result<pb::ClearRemoteSyncStateResponse, ErrorResponse> {
    let req = pb::ClearRemoteSyncStateRequest {
        organization_id: organization_id.to_owned(),
        now_iso: now_iso.map(str::to_owned),
        replacement,
    };
    rpc_res(host, state, SYNC_SVC, "ClearRemoteSyncState", &req)
}

pub(crate) fn rename_container_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    container_id: &str,
    name: &str,
    runtime_peer_seed: &str,
    user_id: Option<&str>,
) -> Result<pb::ProjectionContainerNode, ErrorResponse> {
    let mut req = pb::RenameContainerRequest::default();
    container_id.clone_into(&mut req.container_id);
    name.clone_into(&mut req.name);
    runtime_peer_seed.clone_into(&mut req.runtime_peer_seed);
    req.user_id = user_id.map(str::to_owned);
    let resp: pb::RenameContainerResponse = rpc_res(host, state, CTR_SVC, "RenameContainer", &req)?;
    Ok(resp.container.expect("rename_container container"))
}

pub(crate) fn list_pending_writes_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    limit: Option<u32>,
) -> pb::ListPendingWritesResponse {
    call_proto_ok(
        host,
        state,
        "tearleads.engine.v1.EngineQueryService/ListPendingWrites",
        &pb::ListPendingWritesRequest {
            limit,
            with_leavers: false,
        },
    )
}

pub(crate) fn ensure_system_container_req(
    parent_id: &str,
    organization_id: &str,
    system_slot: &str,
    name: &str,
    runtime_peer_seed: &str,
    defer_remote_sync: bool,
) -> pb::EnsureSystemContainerRequest {
    let mut req = pb::EnsureSystemContainerRequest::default();
    parent_id.clone_into(&mut req.parent_id);
    organization_id.clone_into(&mut req.organization_id);
    system_slot.clone_into(&mut req.system_slot);
    name.clone_into(&mut req.name);
    runtime_peer_seed.clone_into(&mut req.runtime_peer_seed);
    req.defer_remote_sync = defer_remote_sync;
    req
}

pub(crate) fn sync_request_attachment_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    local_id: &str,
    document_id: &str,
) -> pb::SyncStatus {
    status_rpc(
        host,
        state,
        SYNC_SVC,
        "SyncRequestAttachmentSync",
        &pb::SyncRequestAttachmentSyncRequest {
            local_id: local_id.to_owned(),
            document_id: document_id.to_owned(),
        },
        |r: pb::SyncRequestAttachmentSyncResponse| r.status,
    )
}

pub(crate) fn parse_taken_workflow_data(resp: &pb::TakeRemoteWorkflowResultResponse) -> Value {
    assert!(resp.found, "expected workflow result found: {resp:?}");
    serde_json::from_str(resp.data_json.as_deref().expect("taken data_json"))
        .expect("valid taken workflow data JSON")
}

pub(crate) fn take_remote_data_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    workflow_id: u64,
    claim_token: &str,
) -> Value {
    let resp = take_remote_result_proto(host, state, workflow_id, claim_token);
    parse_taken_workflow_data(&resp)
}
