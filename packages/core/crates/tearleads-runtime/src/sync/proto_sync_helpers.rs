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
use crate::host_bridge::EngineHostCallbacks;
use crate::proto_dispatch::{
    EngineDispatchCtx, EngineProtoError, require_non_empty, usize_to_u64, validate_opt_non_empty,
};
use crate::remote::commands_remote_reset::RemoteResetReplacementCore;
use crate::remote::commands_remote_reset::clear_remote_sync_state_core;
use crate::session_state::{SyncHostDeps, WasmEngineState};
use crate::slice_dirty::push_host_effect_slices;
use crate::sync::recovery::sync_loro_lifetime::SyncLoroLifetimeHostConfig;

pub(crate) const SYNC_LIFECYCLE_SLICES: &[SliceId] = &[
    SliceId::Runtime,
    SliceId::SyncQueues,
    SliceId::SystemMonitor,
];

fn carry_sync_handover(
    runtime: &mut WasmSyncRuntime,
    prev: &mut WasmSyncRuntime,
    has_explicit_loro_config: bool,
) {
    let user_id = runtime.engine.config().user_id.clone();
    if prev.engine.config().api_origin == runtime.engine.config().api_origin {
        runtime.set_transparency_manifest(prev.transparency_manifest().cloned());
        if prev.engine.config().user_id == user_id {
            runtime.transparency_freshness = std::mem::take(&mut prev.transparency_freshness);
        }
    }
    runtime.session_root_binding = prev
        .session_root_binding
        .clone()
        .filter(|(uid, _, _)| uid == &user_id);
    runtime.pending_login_ws_ticket = prev
        .pending_login_ws_ticket
        .clone()
        .filter(|(uid, _, _)| uid == &user_id);
    runtime.primed_bootstrap = prev
        .primed_bootstrap
        .clone()
        .filter(|(uid, _)| uid == &user_id);
    let trusted_device = prev.session_renewal.trusted_device_for(&user_id);
    runtime
        .session_renewal
        .trust_device(&user_id, trusted_device);
    runtime.enrollment_retry = prev.enrollment_retry.handed_to(&user_id);
    runtime.personal_org_rotation = prev.personal_org_rotation.handed_to(&user_id);
    runtime.shared_org_rotation = prev.shared_org_rotation.handed_to(&user_id);
    if prev.engine.config().user_id == user_id {
        runtime.checks.group_names = std::mem::take(&mut prev.checks.group_names).handed_over();
        runtime.checks.org_policy_warm =
            std::mem::take(&mut prev.checks.org_policy_warm).handed_over();
    }
    let prev_lifetime_id = prev.loro_lifetime.lifetime_id.clone().or_else(|| {
        prev.executor
            .as_ref()
            .and_then(|exec| exec.loro_lifetime_id())
            .map(str::to_owned)
    });
    runtime.loro_lifetime.carry_from(
        &prev.loro_lifetime,
        prev_lifetime_id,
        has_explicit_loro_config,
    );
}

pub(crate) fn init_sync_runtime_core(
    state: &mut WasmEngineState,
    cfg: SyncEngineConfig,
    loro_lifetime: Option<SyncLoroLifetimeHostConfig>,
) -> &mut WasmSyncRuntime {
    let mut runtime = WasmSyncRuntime::new(cfg);
    let has_explicit_loro_config = loro_lifetime.is_some();
    if let Some(loro_cfg) = loro_lifetime {
        runtime.loro_lifetime = loro_cfg;
    }
    if let Some(prev) = state.sync.as_mut() {
        carry_sync_handover(&mut runtime, prev, has_explicit_loro_config);
    }
    #[cfg(not(target_arch = "wasm32"))]
    crate::proto_dispatch::test_control::apply_test_overrides(state, &mut runtime);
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

/// Marks the views that a call to the sync has changed: those its effects name, those of
/// the sync's status, and the open document if its session had to be refreshed.
fn bump_sync_slices<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    status_changed: bool,
    effects: &[HostEffect],
    refresh_sessions: bool,
) {
    let sessions_invalidated = refresh_sessions && reconcile_editing_sessions_refresh(ctx);
    let mut slices = Vec::new();
    push_host_effect_slices(effects, &mut slices);
    if status_changed || !slices.is_empty() {
        slices.extend(SYNC_LIFECYCLE_SLICES);
    }
    if sessions_invalidated {
        slices.push(SliceId::DocumentSession);
    }
    ctx.state.bump_slices(&slices);
}

/// Ends a call that has changed what the sync works on, and answers with its status.
pub(crate) fn finish_sync_workflow<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    effects: &[HostEffect],
    workflow: Option<&Value>,
    refresh_sessions: bool,
) -> Result<Option<SyncStatus>, EngineProtoError> {
    let status = encode_current_status(ctx.state, effects, workflow)?;
    bump_sync_slices(ctx, true, effects, refresh_sessions);
    Ok(status)
}

/// What the host has to do after a step of the sync, and the workflow the step settled.
pub(crate) type SyncStepOutput = (Vec<HostEffect>, Option<Value>);

/// Runs one step of the sync and answers with its status. The views of the status are
/// marked only if the step changed it or has effects on other views.
pub(crate) fn run_sync_step<H: EngineHostCallbacks>(
    ctx: &mut EngineDispatchCtx<'_, H>,
    refresh_sessions: bool,
    step: impl FnOnce(
        &mut WasmSyncRuntime,
        &H,
        &mut SyncHostDeps<'_>,
    ) -> Result<SyncStepOutput, EngineProtoError>,
) -> Result<Option<SyncStatus>, EngineProtoError> {
    let before = ctx.state.sync_status_proto();
    let (rt, mut sync_deps) = ctx.state.split_sync_mut()?;
    let (effects, workflow) = step(rt, ctx.host, &mut sync_deps)?;
    let status = encode_current_status(ctx.state, &effects, workflow.as_ref())?;
    let status_changed = ctx.state.sync_status_proto() != before;
    bump_sync_slices(ctx, status_changed, &effects, refresh_sessions);
    Ok(status)
}

pub(crate) fn encode_current_status(
    state: &WasmEngineState,
    effects: &[HostEffect],
    workflow: Option<&Value>,
) -> Result<Option<SyncStatus>, EngineProtoError> {
    let rt = state.require_sync_ref()?;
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
        clear_remote_sync_state_core(ctx.host, ctx.state, org_id, now_iso, replacement.as_ref())?;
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
        crate::sync::tests_proto_sync_remote::init_authed_sync_with(
            &mut h, "dev-http", "tok-http", None,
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
