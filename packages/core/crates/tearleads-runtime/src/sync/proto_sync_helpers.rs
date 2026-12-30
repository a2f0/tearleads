//! Shared sync core lifecycle helpers, HTTP response decoder, slice-delta
//! finalizers, and the local sync-reset handler for `proto_sync`.

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpHeader, HttpResponse};
use tearleads_engine::sync::coordinator::SyncEngineConfig;
use tearleads_engine::sync::http::SessionContext;
use tearleads_proto::engine::v1::{
    ClearRemoteSyncStateRequest, ClearRemoteSyncStateResponse, SyncDeliverHttpResponseRequest,
    SyncStatus,
};
use tearleads_viewmodels::slice::SliceId;

use super::{proto_sync_status::encode_sync_status_proto, sync_runtime::WasmSyncRuntime};
use crate::containers::proto_containers_recovery::reconcile_editing_sessions_refresh;
use crate::containers::proto_containers_recovery::usize_to_u64;
use crate::host_bridge::EngineHostCallbacks;
use crate::proto_dispatch::{
    EngineDispatchCtx, EngineProtoError, require_non_empty, validate_opt_non_empty,
};
use crate::remote::commands_remote_reset::RemoteResetReplacementCore;
use crate::remote::commands_remote_reset::clear_remote_sync_state_core;
use crate::session_state::{SyncHostDeps, WasmEngineState};
use crate::slice_dirty::push_host_effect_slices;

pub(crate) const SYNC_LIFECYCLE_SLICES: &[SliceId] = &[
    SliceId::Runtime,
    SliceId::SyncQueues,
    SliceId::SystemMonitor,
];

pub(crate) fn init_sync_runtime_core(
    state: &mut WasmEngineState,
    cfg: SyncEngineConfig,
) -> &mut WasmSyncRuntime {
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
    let trusted_device = state
        .sync
        .as_ref()
        .and_then(|prev| prev.session_renewal.trusted_device_for(&user_id));
    let open_enrollment = state
        .sync
        .as_mut()
        .map(|prev| prev.enrollment_retry.handed_to(&user_id));
    let personal_org_rotation = state
        .sync
        .as_mut()
        .map(|prev| prev.personal_org_rotation.handed_to(&user_id));
    let shared_org_rotation = state
        .sync
        .as_mut()
        .map(|prev| prev.shared_org_rotation.handed_to(&user_id));
    let wanted_names = state
        .sync
        .as_mut()
        .filter(|prev| prev.engine.config().user_id == user_id)
        .map(|prev| std::mem::take(&mut prev.checks.group_names).handed_over());
    let policy_warm = state
        .sync
        .as_mut()
        .filter(|prev| prev.engine.config().user_id == user_id)
        .map(|prev| std::mem::take(&mut prev.checks.org_policy_warm).handed_over());
    let mut runtime = WasmSyncRuntime::new(cfg);
    runtime.shared_org_rotation = shared_org_rotation.unwrap_or_default();
    #[cfg(not(target_arch = "wasm32"))]
    crate::proto_dispatch::test_control::apply_test_overrides(state, &mut runtime);
    runtime.checks.group_names = wanted_names.unwrap_or_default();
    runtime.checks.org_policy_warm = policy_warm.unwrap_or_default();
    runtime.enrollment_retry = open_enrollment.unwrap_or_default();
    runtime.personal_org_rotation = personal_org_rotation.unwrap_or_default();
    runtime.session_root_binding = carried_root_binding;
    runtime.pending_login_ws_ticket = carried_ws_ticket;
    runtime.primed_bootstrap = carried_primed;
    runtime
        .session_renewal
        .trust_device(&user_id, trusted_device);
    state.sync.insert(runtime)
}

pub(crate) fn set_sync_session_core<'a, H: EngineHostCallbacks>(
    host: &H,
    state: &'a mut WasmEngineState,
    mut session: SessionContext,
) -> Result<&'a WasmSyncRuntime, (&'static str, String)> {
    let runtime = state.require_sync_mut()?;
    if session.login_ws_ticket.is_none()
        && runtime
            .pending_login_ws_ticket
            .as_ref()
            .is_some_and(|(uid, tok, _)| uid == &session.user_id && tok == &session.token)
    {
        session.login_ws_ticket = runtime
            .pending_login_ws_ticket
            .take()
            .map(|(_, _, ticket)| ticket);
    }
    runtime.set_session(session)?;
    runtime.reset_retry_state_after_session_or_retry(host, false)?;
    Ok(runtime)
}

pub(crate) fn request_crawl_core<'a, H: EngineHostCallbacks>(
    host: &H,
    state: &'a mut WasmEngineState,
    parent_id: Option<String>,
    container_id: Option<String>,
    reset_backoff: bool,
    retry_item_id: Option<&str>,
) -> Result<&'a WasmSyncRuntime, (&'static str, String)> {
    if parent_id.is_some() && container_id.is_some() {
        return Err(crate::cmd_errors::err_msg(
            "invalid_params",
            "specify either 'parentId' or 'containerId', not both",
        ));
    }
    let runtime = state.require_sync_mut()?;
    if let Some(id) = retry_item_id {
        runtime.wake_item_for_manual_retry(host, id)?;
    }
    if let Some(cid) = container_id {
        runtime.request_container_document_crawl_recovery(host, cid);
    } else {
        if reset_backoff && parent_id.is_none() {
            runtime.reset_retry_state_after_session_or_retry(host, true)?;
        } else {
            let key = match parent_id.as_deref() {
                None => "struct:parent:root".to_owned(),
                Some(pid) => format!("struct:parent:{pid}"),
            };
            runtime.engine.scheduler_mut().clear_backoff(&key);
        }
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

pub(crate) fn split_sync(
    state: &mut WasmEngineState,
) -> Result<(&mut WasmSyncRuntime, SyncHostDeps<'_>), EngineProtoError> {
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
        .map(|mut h| HttpHeader {
            name: std::mem::take(&mut h.name),
            value: std::mem::take(&mut h.value),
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

/// The state of the sync after a call that has changed it, so the views read it again.
pub(crate) fn status_after_change(
    state: &mut WasmEngineState,
) -> Result<Option<SyncStatus>, EngineProtoError> {
    let status = encode_current_status(state, &[], None)?;
    state.bump_slices(SYNC_LIFECYCLE_SLICES);
    Ok(status)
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

#[cfg(test)]
mod tests {
    use tearleads_proto::engine::v1::{
        RemoteAuthWorkflowOperation, RemoteAuthWorkflowRequest, RemoteAuthWorkflowResponse,
        SyncDeliverHttpResponseRequest, SyncDeliverHttpResponseResponse, SyncHttpHeader,
        SyncInitRequest, SyncInitResponse, SyncSetSessionRequest, SyncSetSessionResponse,
        sync_workflow_result,
    };

    use super::decode_http_response_proto;
    use crate::containers::tests_proto_containers::TestRes;
    use crate::sync::sync_effects::{MAX_SYNC_HTTP_BLOB_BODY_BYTES, MAX_SYNC_HTTP_BODY_BYTES};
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
                transparency_trust_manifest_json: None,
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

        let mut two_factor_req = RemoteAuthWorkflowRequest::default();
        two_factor_req.operation = RemoteAuthWorkflowOperation::TwoFactorStatus.into();

        // 1. Invalid HTTP status (600) delivered to an active workflow fails the workflow cleanly.
        let wf1: RemoteAuthWorkflowResponse = h.call(
            "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteAuthWorkflow",
            &two_factor_req,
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
            &two_factor_req,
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
        let data = ok_wf.data_json.as_deref().unwrap_or("");
        assert!(data.contains("\"enabled\":false"));
        Ok(())
    }
}
