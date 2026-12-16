//! Shared sync core lifecycle helpers, HTTP response decoder, slice-delta
//! finalizers, and local sync-reset / KEK-unwrap handlers for `proto_sync`.

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpHeader, HttpResponse};
use tearleads_engine::sync::coordinator::SyncEngineConfig;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::http::SessionContext;
use tearleads_proto::engine::v1::{
    ClearRemoteSyncStateRequest, ClearRemoteSyncStateResponse, SyncDeliverHttpResponseRequest,
    SyncStatus, UnwrapContainerKeksRequest, UnwrapContainerKeksResponse,
};
use tearleads_viewmodels::slice::SliceId;

use crate::commands_remote_containers::unwrap_container_keks_core;
use crate::commands_remote_reset::{RemoteResetReplacementCore, clear_remote_sync_state_core};
use crate::host_bridge::EngineHostCallbacks;
use crate::proto_containers_recovery::{reconcile_editing_sessions_refresh, usize_to_u64};
use crate::proto_dispatch::{
    EngineDispatchCtx, EngineProtoError, require_non_empty, validate_opt_non_empty,
};
use crate::proto_sync_creds::decode_caller_keys_proto;
use crate::proto_sync_status::encode_sync_status_proto;
use crate::session_state::{InstalledBlobEncryption, WasmEngineState};
use crate::slice_dirty::push_host_effect_slices;
use crate::sync_runtime::WasmSyncRuntime;

pub(crate) const SYNC_LIFECYCLE_SLICES: &[SliceId] = &[
    SliceId::Runtime,
    SliceId::SyncQueues,
    SliceId::SystemMonitor,
];

pub(crate) fn init_sync_runtime_core(
    state: &mut WasmEngineState,
    cfg: SyncEngineConfig,
) -> &WasmSyncRuntime {
    let user_id = cfg.user_id.clone();
    let carried_root_binding = state
        .sync
        .as_ref()
        .and_then(|prev| prev.session_root_binding.clone())
        .filter(|(uid, _, _)| uid == &user_id);
    let carried_ws_ticket = state
        .sync
        .as_ref()
        .and_then(|prev| prev.pending_login_ws_ticket.clone())
        .filter(|(uid, _, _)| uid == &user_id);
    let carried_primed = state
        .sync
        .as_ref()
        .and_then(|prev| prev.primed_bootstrap.clone())
        .filter(|(uid, _)| uid == &user_id);
    let mut runtime = WasmSyncRuntime::new(cfg);
    runtime.session_root_binding = carried_root_binding;
    runtime.pending_login_ws_ticket = carried_ws_ticket;
    runtime.primed_bootstrap = carried_primed;
    state.sync.insert(runtime)
}

pub(crate) fn set_sync_session_core(
    state: &mut WasmEngineState,
    mut session: SessionContext,
) -> Result<&WasmSyncRuntime, (&'static str, String)> {
    let runtime = state.require_sync_mut()?;
    if session.login_ws_ticket.is_none() {
        let matches = runtime
            .pending_login_ws_ticket
            .as_ref()
            .is_some_and(|(uid, tok, _)| uid == &session.user_id && tok == &session.token);
        if matches {
            session.login_ws_ticket = runtime
                .pending_login_ws_ticket
                .take()
                .map(|(_, _, ticket)| ticket);
        }
    }
    runtime.set_session(session)?;
    runtime.clear_adoption_retry_backoff();
    runtime.engine.scheduler_mut().clear_all_backoff();
    Ok(runtime)
}

pub(crate) fn request_crawl_core<'a, H: EngineHostCallbacks>(
    host: &H,
    state: &'a mut WasmEngineState,
    parent_id: Option<String>,
    container_id: Option<String>,
) -> Result<&'a WasmSyncRuntime, (&'static str, String)> {
    if parent_id.is_some() && container_id.is_some() {
        return Err(crate::cmd_errors::err_msg(
            "invalid_params",
            "specify either 'parentId' or 'containerId', not both",
        ));
    }
    let runtime = state.require_sync_mut()?;
    if let Some(cid) = container_id {
        runtime.request_container_document_crawl_recovery(host, cid);
    } else {
        if parent_id.is_none() {
            let now_iso = crate::host_bridge::format_epoch_ms_iso(host.now_ms());
            let mut storage = crate::host_bridge::HostStoragePort::new(host);
            let _ = tearleads_client::repos::intent_ops::wake_hydrated_parked_container_creates_on_startup(
                &mut storage,
                &now_iso,
            );
            runtime.clear_adoption_retry_backoff();
            runtime.engine.scheduler_mut().clear_backoff(
                &tearleads_engine::sync::coordinator_lanes::SyncLaneKind::LocalIntents.key(),
            );
            runtime.engine.request_local_intents_replay();
        }
        let key = match parent_id.as_deref() {
            None => "struct:parent:root".to_owned(),
            Some(pid) => format!("struct:parent:{pid}"),
        };
        runtime.engine.scheduler_mut().clear_backoff(&key);
        runtime.request_container_crawl(parent_id);
    }
    Ok(runtime)
}

pub(crate) fn require_sync(
    state: &mut WasmEngineState,
) -> Result<&mut WasmSyncRuntime, EngineProtoError> {
    state
        .require_sync_mut()
        .map_err(EngineProtoError::from_cmd_err)
}

pub(crate) fn require_sync_started(
    state: &mut WasmEngineState,
) -> Result<&mut WasmSyncRuntime, EngineProtoError> {
    state.sync.as_mut().ok_or_else(|| {
        EngineProtoError::from_cmd_err((
            "sync_not_started",
            "sync runtime has not been started".to_owned(),
        ))
    })
}

pub(crate) fn split_sync(
    state: &mut WasmEngineState,
) -> Result<(&mut WasmSyncRuntime, Option<&InstalledBlobEncryption>), EngineProtoError> {
    state
        .split_sync_mut()
        .map_err(EngineProtoError::from_cmd_err)
}

pub(crate) fn decode_http_response_proto(
    mut request: SyncDeliverHttpResponseRequest,
    max_body_bytes: usize,
) -> Result<HttpResponse, String> {
    if !(100..=599).contains(&request.status) {
        return Err("HTTP response 'status' must be an integer 100..=599".to_owned());
    }
    if request.body.len() > max_body_bytes {
        return Err(format!(
            "HTTP response body exceeds {max_body_bytes}-byte limit"
        ));
    }
    if request.headers.iter().any(|h| h.name.is_empty()) {
        return Err("HTTP header missing non-empty 'name'".to_owned());
    }
    let status = u16::try_from(request.status).unwrap_or(500);
    let headers = std::mem::take(&mut request.headers)
        .into_iter()
        .map(|h| HttpHeader {
            name: h.name,
            value: h.value,
        })
        .collect();
    let body = std::mem::take(&mut request.body);
    Ok(HttpResponse {
        status,
        headers,
        body,
    })
}

pub(crate) fn finalize_sync_workflow_slices<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    effects: &[HostEffect],
    refresh_sessions: bool,
) {
    let sessions_invalidated = if refresh_sessions {
        reconcile_editing_sessions_refresh(ctx)
    } else {
        false
    };
    let mut slices = SYNC_LIFECYCLE_SLICES.to_vec();
    push_host_effect_slices(effects, &mut slices);
    if sessions_invalidated && !slices.contains(&SliceId::DocumentSession) {
        slices.push(SliceId::DocumentSession);
    }
    ctx.state.bump_slices(&slices);
}

pub(crate) fn finalize_sync_delta_slices<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    prev_fp: Option<&SyncStatus>,
    effects: &[HostEffect],
    refresh_sessions: bool,
) {
    let sessions_invalidated = if refresh_sessions {
        reconcile_editing_sessions_refresh(ctx)
    } else {
        false
    };
    let mut slices = Vec::new();
    push_host_effect_slices(effects, &mut slices);
    let sync_changed = ctx.state.sync_status_proto_fingerprint().as_ref() != prev_fp;
    if sync_changed || !slices.is_empty() {
        slices.extend(SYNC_LIFECYCLE_SLICES);
    }
    if sessions_invalidated && !slices.contains(&SliceId::DocumentSession) {
        slices.push(SliceId::DocumentSession);
    }
    if !slices.is_empty() {
        ctx.state.bump_slices(&slices);
    }
}

pub(crate) fn encode_current_status(
    state: &WasmEngineState,
    effects: &[HostEffect],
    workflow: Option<&Value>,
) -> Result<Option<SyncStatus>, EngineProtoError> {
    let rt = state
        .require_sync_ref()
        .map_err(EngineProtoError::from_cmd_err)?;
    Ok(Some(encode_sync_status_proto(rt, effects, workflow)))
}

pub(crate) fn handle_clear_remote_sync_state<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    request: &ClearRemoteSyncStateRequest,
) -> Result<ClearRemoteSyncStateResponse, EngineProtoError> {
    let org_id = require_non_empty(&request.organization_id, "organizationId")?;
    let now_iso = validate_opt_non_empty(request.now_iso.as_deref(), "nowIso")?;
    let replacement = match request.replacement.as_ref() {
        None => None,
        Some(rep) => Some(RemoteResetReplacementCore {
            organization_id: require_non_empty(&rep.organization_id, "organizationId")?,
            root_container_id: require_non_empty(&rep.root_container_id, "rootContainerId")?,
            user_id: require_non_empty(&rep.user_id, "userId")?,
            identity_trust_domain: validate_opt_non_empty(
                rep.identity_trust_domain.as_deref(),
                "identityTrustDomain",
            )?,
        }),
    };
    let res =
        clear_remote_sync_state_core(ctx.host, ctx.state, org_id, now_iso, replacement.as_ref())
            .map_err(EngineProtoError::from_cmd_err)?;
    ctx.state.editing_sessions.clear();
    ctx.state.bump_slices(&SliceId::ALL);
    Ok(ClearRemoteSyncStateResponse {
        cleared_container_create_intent_count: usize_to_u64(
            res.cleared_container_create_intent_count,
        ),
        cleared_container_move_intent_count: usize_to_u64(res.cleared_container_move_intent_count),
        cleared_document_move_intent_count: usize_to_u64(res.cleared_document_move_intent_count),
        cleared_principal_policy_count: usize_to_u64(res.cleared_principal_policy_count),
        cleared_sync_cursor_count: usize_to_u64(res.cleared_sync_cursor_count),
        queued_attachment_upload_count: usize_to_u64(res.queued_attachment_upload_count),
        queued_container_create_count: usize_to_u64(res.queued_container_create_count),
        queued_document_update_count: usize_to_u64(res.queued_document_update_count),
        reset_container_count: usize_to_u64(res.reset_container_count),
        reset_document_count: usize_to_u64(res.reset_document_count),
    })
}

pub(crate) fn handle_unwrap_container_keks<H: EngineHostCallbacks>(
    ctx: &EngineDispatchCtx<'_, H>,
    request: &UnwrapContainerKeksRequest,
) -> Result<UnwrapContainerKeksResponse, EngineProtoError> {
    let projection: Value = serde_json::from_str(&request.projection_json).map_err(|err| {
        EngineProtoError::invalid_argument(format!("invalid 'projectionJson': {err}"))
    })?;
    let parsed_keys = decode_caller_keys_proto(request.caller_keys.as_ref());
    let fallback_keys = ctx
        .state
        .sync
        .as_ref()
        .and_then(|s| s.executor.as_ref())
        .map(DefaultSyncLaneExecutor::caller_keys);
    let unwrapped = unwrap_container_keks_core(&projection, &parsed_keys, fallback_keys)
        .map_err(EngineProtoError::from_cmd_err)?;
    let keys_by_epoch_id = unwrapped
        .into_iter()
        .map(|(epoch_id, kek)| (epoch_id, kek.to_vec()))
        .collect();
    Ok(UnwrapContainerKeksResponse { keys_by_epoch_id })
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use tearleads_proto::engine::v1::{
        RemoteAuthWorkflowRequest, RemoteAuthWorkflowResponse, SyncDeliverHttpResponseRequest,
        SyncDeliverHttpResponseResponse, SyncHttpHeader, SyncInitRequest, SyncInitResponse,
        SyncSetSessionRequest, SyncSetSessionResponse, sync_workflow_result,
    };

    use super::decode_http_response_proto;
    use crate::sync_effects::{MAX_SYNC_HTTP_BLOB_BODY_BYTES, MAX_SYNC_HTTP_BODY_BYTES};
    use crate::tests_proto_containers::TestRes;
    use crate::tests_proto_dispatch::ProtoHarness;

    #[test]
    fn decode_http_response_proto_rejects_bad_status_headers_and_body_limits() -> TestRes<()> {
        for bad_status in [0, 99, 600] {
            let Err(err) = decode_http_response_proto(
                SyncDeliverHttpResponseRequest {
                    request_id: 1,
                    status: bad_status,
                    headers: Vec::new(),
                    body: Vec::new(),
                },
                MAX_SYNC_HTTP_BODY_BYTES,
            ) else {
                return Err(format!("expected status {bad_status} rejection").into());
            };
            assert!(err.contains("100..=599"), "unexpected error: {err}");
        }

        let Err(header_err) = decode_http_response_proto(
            SyncDeliverHttpResponseRequest {
                request_id: 1,
                status: 200,
                headers: vec![SyncHttpHeader {
                    name: String::new(),
                    value: "v".to_owned(),
                }],
                body: Vec::new(),
            },
            MAX_SYNC_HTTP_BODY_BYTES,
        ) else {
            return Err("expected empty header name rejection".into());
        };
        assert!(
            header_err.contains("name"),
            "unexpected error: {header_err}"
        );

        let over_normal = vec![0x41u8; MAX_SYNC_HTTP_BODY_BYTES + 1];
        let Err(norm_err) = decode_http_response_proto(
            SyncDeliverHttpResponseRequest {
                request_id: 1,
                status: 200,
                headers: Vec::new(),
                body: over_normal.clone(),
            },
            MAX_SYNC_HTTP_BODY_BYTES,
        ) else {
            return Err("expected normal body-limit rejection".into());
        };
        assert!(norm_err.contains("exceeds"), "unexpected error: {norm_err}");

        let ok_blob = decode_http_response_proto(
            SyncDeliverHttpResponseRequest {
                request_id: 1,
                status: 200,
                headers: Vec::new(),
                body: over_normal,
            },
            MAX_SYNC_HTTP_BLOB_BODY_BYTES,
        )?;
        assert_eq!(ok_blob.body.len(), MAX_SYNC_HTTP_BODY_BYTES + 1);

        let Err(blob_err) = decode_http_response_proto(
            SyncDeliverHttpResponseRequest {
                request_id: 1,
                status: 200,
                headers: Vec::new(),
                body: vec![0x42u8; MAX_SYNC_HTTP_BLOB_BODY_BYTES + 1],
            },
            MAX_SYNC_HTTP_BLOB_BODY_BYTES,
        ) else {
            return Err("expected blob body-limit rejection".into());
        };
        assert!(blob_err.contains("exceeds"), "unexpected error: {blob_err}");
        Ok(())
    }

    fn open_authed_http_harness() -> TestRes<ProtoHarness> {
        let mut h = ProtoHarness::open_migrated()?;
        let _: SyncInitResponse = h.call(
            "tearleads.engine.v1.EngineSyncService/SyncInit",
            &SyncInitRequest {
                api_origin: "https://api.example".to_owned(),
                app_kind: Some("documents".to_owned()),
                user_id: "alice".to_owned(),
                device_id: "dev-http".to_owned(),
            },
        )?;
        let _: SyncSetSessionResponse = h.call(
            "tearleads.engine.v1.EngineSyncService/SyncSetSession",
            &SyncSetSessionRequest {
                user_id: "alice".to_owned(),
                token: "tok-http".to_owned(),
                issued_at_ms: 1_775_044_800_000,
                login_ws_ticket: None,
            },
        )?;
        Ok(h)
    }

    #[test]
    fn sync_deliver_http_response_settles_inflight_workflow_on_valid_and_invalid_responses()
    -> TestRes<()> {
        let mut h = open_authed_http_harness()?;

        // 1. Invalid HTTP status (600) delivered to an active workflow fails the workflow cleanly.
        let wf1: RemoteAuthWorkflowResponse = h.call(
            "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteAuthWorkflow",
            &RemoteAuthWorkflowRequest {
                params_json: json!({ "operation": "twoFactorStatus" }).to_string(),
            },
        )?;
        let req1 = wf1
            .status
            .as_ref()
            .and_then(|s| s.pending_http_request_id)
            .ok_or("expected pending_http_request_id for wf1")?;
        let delivered_bad: SyncDeliverHttpResponseResponse = h.call(
            "tearleads.engine.v1.EngineSyncService/SyncDeliverHttpResponse",
            &SyncDeliverHttpResponseRequest {
                request_id: req1,
                status: 600,
                headers: Vec::new(),
                body: Vec::new(),
            },
        )?;
        let bad_wf = delivered_bad
            .status
            .as_ref()
            .and_then(|s| s.last_workflow_result.as_ref())
            .and_then(|w| match &w.result {
                Some(sync_workflow_result::Result::RemoteWorkflow(r)) => Some(r),
                _ => None,
            })
            .ok_or("expected settled remote workflow error")?;
        assert!(!bad_wf.ok);
        assert!(
            bad_wf
                .error
                .as_deref()
                .is_some_and(|e| e.contains("100..=599"))
        );

        // 2. Valid 200 JSON response delivered to an active workflow settles ok with decoded data.
        let mut h2 = open_authed_http_harness()?;
        let wf2: RemoteAuthWorkflowResponse = h2.call(
            "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteAuthWorkflow",
            &RemoteAuthWorkflowRequest {
                params_json: json!({ "operation": "twoFactorStatus" }).to_string(),
            },
        )?;
        let req2 = wf2
            .status
            .as_ref()
            .and_then(|s| s.pending_http_request_id)
            .ok_or("expected pending_http_request_id for wf2")?;
        let delivered_ok: SyncDeliverHttpResponseResponse = h2.call(
            "tearleads.engine.v1.EngineSyncService/SyncDeliverHttpResponse",
            &SyncDeliverHttpResponseRequest {
                request_id: req2,
                status: 200,
                headers: vec![SyncHttpHeader {
                    name: "content-type".to_owned(),
                    value: "application/json".to_owned(),
                }],
                body: br#"{"enabled":false,"recoveryCodesRemaining":0,"requiredByOrganizationIds":[],"sessionVerified":false}"#.to_vec(),
            },
        )?;
        let ok_wf = delivered_ok
            .status
            .as_ref()
            .and_then(|s| s.last_workflow_result.as_ref())
            .and_then(|w| match &w.result {
                Some(sync_workflow_result::Result::RemoteWorkflow(r)) => Some(r),
                _ => None,
            })
            .ok_or("expected settled remote workflow success")?;
        assert!(ok_wf.ok);
        assert!(
            ok_wf
                .data_json
                .as_deref()
                .is_some_and(|j| j.contains("\"enabled\":false"))
        );
        Ok(())
    }
}
