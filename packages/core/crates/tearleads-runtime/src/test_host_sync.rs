//! Shared sync & remote-workflow binary Protobuf RPC test helpers.

use serde_json::Value;
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1::IdentityKeyPairs;

use crate::host_bridge::EngineHostCallbacks;
use crate::session_state::WasmEngineState;
use crate::test_host_proto::{call_proto_ok, find_send_http_effect};

const SYNC_SVC: &str = "tearleads.engine.v1.EngineSyncService";
const REMOTE_SVC: &str = "tearleads.engine.v1.EngineRemoteWorkflowService";

fn status_rpc<Req, Resp>(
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

pub(crate) fn remote_auth_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    req: &pb::RemoteAuthWorkflowRequest,
) -> pb::SyncStatus {
    status_rpc(
        host,
        state,
        REMOTE_SVC,
        "RemoteAuthWorkflow",
        req,
        |r: pb::RemoteAuthWorkflowResponse| r.status,
    )
}

pub(crate) fn remote_org_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    req: &pb::RemoteOrgWorkflowRequest,
) -> pb::SyncStatus {
    status_rpc(
        host,
        state,
        REMOTE_SVC,
        "RemoteOrgWorkflow",
        req,
        |r: pb::RemoteOrgWorkflowResponse| r.status,
    )
}

pub(crate) fn take_remote_result_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    workflow_id: u64,
    claim_token: &str,
) -> pb::TakeRemoteWorkflowResultResponse {
    call_proto_ok(
        host,
        state,
        "tearleads.engine.v1.EngineRemoteWorkflowService/TakeRemoteWorkflowResult",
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
) {
    let _: pb::SyncSetSessionResponse = call_proto_ok(
        host,
        state,
        "tearleads.engine.v1.EngineSyncService/SyncSetSession",
        &pb::SyncSetSessionRequest {
            user_id: user_id.to_owned(),
            token: token.to_owned(),
            issued_at_ms,
            login_ws_ticket: ws_ticket.map(|t| pb::SyncLoginWsTicket {
                ticket: t.to_owned(),
                issued_at_ms,
            }),
        },
    );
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
    status_rpc(
        host,
        state,
        SYNC_SVC,
        "SyncLogout",
        &pb::SyncLogoutRequest {
            revoke_session: None,
        },
        |r: pb::SyncLogoutResponse| r.status,
    )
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

pub(crate) fn sync_on_ws_close_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    code: Option<u32>,
) -> pb::SyncStatus {
    let req = pb::SyncOnWsCloseRequest { code };
    status_rpc(
        host,
        state,
        SYNC_SVC,
        "SyncOnWsClose",
        &req,
        |r: pb::SyncOnWsCloseResponse| r.status,
    )
}

pub(crate) fn sync_on_timer_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    timer_id: u64,
) -> pb::SyncStatus {
    let req = pb::SyncOnTimerRequest { timer_id };
    status_rpc(
        host,
        state,
        SYNC_SVC,
        "SyncOnTimer",
        &req,
        |r: pb::SyncOnTimerResponse| r.status,
    )
}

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

pub(crate) fn require_send_http_effect(status: &pb::SyncStatus) -> &pb::SendHttpEffect {
    find_send_http_effect(status).expect("expected sendHttp effect")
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
