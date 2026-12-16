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
    let runtime = state.sync.as_mut().ok_or_else(|| {
        (
            "sync_not_initialized",
            "sync runtime is not initialized; call syncInit first".to_owned(),
        )
    })?;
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
    let runtime = state.sync.as_mut().ok_or_else(|| {
        (
            "sync_not_initialized",
            "sync runtime is not initialized; call syncInit first".to_owned(),
        )
    })?;
    if let Some(cid) = container_id {
        runtime.request_container_document_crawl_recovery(host, cid);
    } else {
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
    state.sync.as_mut().ok_or_else(|| {
        EngineProtoError::from_cmd_err((
            "sync_not_initialized",
            "sync runtime is not initialized; call syncInit first".to_owned(),
        ))
    })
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
    let WasmEngineState {
        ref blob_encryption,
        ref mut sync,
        ..
    } = *state;
    let runtime = sync.as_mut().ok_or_else(|| {
        EngineProtoError::from_cmd_err((
            "sync_not_initialized",
            "sync runtime is not initialized; call syncInit first".to_owned(),
        ))
    })?;
    Ok((runtime, blob_encryption.as_ref()))
}

pub(crate) fn decode_http_response_proto(
    mut request: SyncDeliverHttpResponseRequest,
    max_body_bytes: usize,
) -> Result<HttpResponse, String> {
    if !(100..=599).contains(&request.status) {
        return Err("HTTP response 'status' must be an integer 100..=599".to_owned());
    }
    let status = u16::try_from(request.status).unwrap_or(500);
    let raw_headers = std::mem::take(&mut request.headers);
    let mut headers = Vec::with_capacity(raw_headers.len());
    for h in raw_headers {
        if h.name.is_empty() {
            return Err("HTTP header missing non-empty 'name'".to_owned());
        }
        headers.push(HttpHeader {
            name: h.name,
            value: h.value,
        });
    }
    let body = std::mem::take(&mut request.body);
    if body.len() > max_body_bytes {
        return Err(format!(
            "HTTP response body exceeds {max_body_bytes}-byte limit"
        ));
    }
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
    let rt = state.sync.as_ref().ok_or_else(|| {
        EngineProtoError::from_cmd_err((
            "sync_not_initialized",
            "sync runtime is not initialized; call syncInit first".to_owned(),
        ))
    })?;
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
