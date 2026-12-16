//! Legacy JSON command handlers for per-instance blob key installation and
//! step-driven Sans-I/O sync (non-wasm32 only; wasm32 uses `proto_sync.rs`).

#![cfg(not(target_arch = "wasm32"))]

use serde_json::{Value, json};
use tearleads_client::ports::PortError;
use tearleads_engine::sync::coordinator::SyncEngineConfig;
use tearleads_engine::sync::document_sync_wire::DocumentPullFrontier;
use tearleads_engine::sync::http::{LoginWsTicket, SessionContext};

use crate::commands::{opt_bool, opt_str, req_str};
use crate::host_bridge::EngineHostCallbacks;
use crate::session_state::{InstalledBlobEncryption, WasmEngineState, decode_blob_key_params};
use crate::sync_effects::{
    MAX_SYNC_HTTP_BLOB_BODY_BYTES, MAX_SYNC_HTTP_BODY_BYTES, decode_http_response,
};
use crate::sync_runtime::WasmSyncRuntime;

fn req_u64(params: &Value, field: &str) -> Result<u64, (&'static str, String)> {
    params.get(field).and_then(Value::as_u64).ok_or_else(|| {
        (
            "invalid_params",
            format!("'{field}' must be a non-negative integer"),
        )
    })
}

fn require_sync(
    state: &mut WasmEngineState,
) -> Result<&mut WasmSyncRuntime, (&'static str, String)> {
    state.sync.as_mut().ok_or_else(|| {
        (
            "sync_not_initialized",
            "sync runtime is not initialized; call syncInit first".to_owned(),
        )
    })
}

fn split_sync(
    state: &mut WasmEngineState,
) -> Result<(&mut WasmSyncRuntime, Option<&InstalledBlobEncryption>), (&'static str, String)> {
    let WasmEngineState {
        ref blob_encryption,
        ref mut sync,
        ..
    } = *state;
    let runtime = sync.as_mut().ok_or_else(|| {
        (
            "sync_not_initialized",
            "sync runtime is not initialized; call syncInit first".to_owned(),
        )
    })?;
    Ok((runtime, blob_encryption.as_ref()))
}

pub(crate) fn cmd_install_blob_key(
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let allow_local_seeding = opt_bool(params, "allowLocalSeeding", false)?;
    let (key, namespace) = decode_blob_key_params(params)?;
    state.latch_local_seeding_policy(allow_local_seeding)?;
    state.install_blob_encryption(key, namespace);
    Ok(json!({ "installed": true }))
}

pub(crate) fn cmd_clear_session<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
) -> Value {
    state.backup_sessions.cleanup_all(host);
    state.clear();
    json!({ "cleared": true })
}

pub(crate) fn cmd_sync_init(
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let api_origin = req_str(params, "apiOrigin")?.to_owned();
    let app_kind = opt_str(params, "appKind")?
        .unwrap_or("documents")
        .to_owned();
    let user_id = req_str(params, "userId")?.to_owned();
    let device_id = req_str(params, "deviceId")?.to_owned();
    let rt = crate::proto_sync::init_sync_runtime_core(
        state,
        SyncEngineConfig {
            api_origin,
            app_kind,
            user_id,
            device_id,
        },
    );
    Ok(rt.status_json(&[]))
}

pub(crate) fn cmd_sync_set_session(
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let user_id = req_str(params, "userId")?.to_owned();
    let token = req_str(params, "token")?.to_owned();
    let issued_at_ms = req_u64(params, "issuedAtMs")?;
    let login_ws_ticket = match params.get("loginWsTicket") {
        None | Some(Value::Null) => None,
        Some(obj) => Some(LoginWsTicket {
            ticket: req_str(obj, "ticket")?.to_owned(),
            issued_at_ms: req_u64(obj, "issuedAtMs")?,
        }),
    };
    let rt = crate::proto_sync::set_sync_session_core(
        state,
        SessionContext {
            user_id,
            token,
            issued_at_ms,
            login_ws_ticket,
        },
    )?;
    Ok(rt.status_json(&[]))
}

pub(crate) fn cmd_sync_request_crawl<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let parent_id = opt_str(params, "parentId")?.map(str::to_owned);
    let container_id = opt_str(params, "containerId")?.map(str::to_owned);
    let rt = crate::proto_sync::request_crawl_core(host, state, parent_id, container_id)?;
    Ok(rt.status_json(&[]))
}

pub(crate) fn cmd_sync_refresh_root_lane<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let confirm_root_child_listing = opt_bool(params, "confirmRootChildListing", false)?;
    let include_active_root_child_lane = opt_bool(params, "includeActiveRootChildLane", false)?;
    let organization_id = opt_str(params, "organizationId")?;
    let (runtime, blob_enc) = split_sync(state)?;
    let effects = runtime.refresh_root_lane(
        host,
        blob_enc,
        confirm_root_child_listing,
        include_active_root_child_lane,
        organization_id,
    )?;
    Ok(runtime.status_json(&effects))
}

pub(crate) fn cmd_sync_step<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
) -> Result<Value, (&'static str, String)> {
    let (runtime, blob_enc) = split_sync(state)?;
    let effects = runtime.step(host, blob_enc);
    Ok(runtime.status_json(&effects))
}

pub(crate) fn cmd_sync_http_response<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let request_id = req_u64(params, "requestId")?;
    let (runtime, blob_enc) = split_sync(state)?;
    let max_body_bytes = if runtime.driver.is_attachment_sync_request(request_id) {
        MAX_SYNC_HTTP_BLOB_BODY_BYTES
    } else {
        MAX_SYNC_HTTP_BODY_BYTES
    };
    let (effects, workflow) = match decode_http_response(params, max_body_bytes) {
        Ok(response) => runtime.deliver_http(host, blob_enc, request_id, Ok(response)),
        Err((_code, message)) => {
            runtime.deliver_http(host, blob_enc, request_id, Err(PortError::Io(message)))
        }
    };
    let status = runtime.status_json_with_workflow(&effects, workflow.as_ref());
    if runtime.take_primary_doc_cache_dirty() {
        state.primary_doc_cache.clear();
    }
    Ok(status)
}

pub(crate) fn cmd_sync_http_error<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let request_id = req_u64(params, "requestId")?;
    let message = req_str(params, "message")?.to_owned();
    let (runtime, blob_enc) = split_sync(state)?;
    let (effects, workflow) =
        runtime.deliver_http(host, blob_enc, request_id, Err(PortError::Io(message)));
    Ok(runtime.status_json_with_workflow(&effects, workflow.as_ref()))
}

pub(crate) fn cmd_sync_ws_open<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
) -> Result<Value, (&'static str, String)> {
    let (runtime, blob_enc) = split_sync(state)?;
    let effects = runtime.on_ws_open(host, blob_enc)?;
    Ok(runtime.status_json(&effects))
}

pub(crate) fn cmd_sync_ws_frame<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let text = params.get("text").and_then(Value::as_str).ok_or_else(|| {
        crate::cmd_errors::err_msg("invalid_params", "missing string field 'text'")
    })?;
    let (runtime, blob_enc) = split_sync(state)?;
    let effects = runtime.on_ws_frame(host, blob_enc, text)?;
    Ok(runtime.status_json(&effects))
}

pub(crate) fn cmd_sync_ws_close<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let code = match params.get("code") {
        None | Some(Value::Null) => None,
        Some(raw) => Some(
            raw.as_u64()
                .and_then(|v| u16::try_from(v).ok())
                .ok_or_else(|| {
                    (
                        "invalid_params",
                        "'code' must be a 16-bit integer".to_owned(),
                    )
                })?,
        ),
    };
    let runtime = require_sync(state)?;
    let effects = runtime.on_ws_close(host, code);
    Ok(runtime.status_json(&effects))
}

pub(crate) fn cmd_sync_timer<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let timer_id = req_u64(params, "timerId")?;
    let (runtime, blob_enc) = split_sync(state)?;
    let effects = runtime.on_timer(host, blob_enc, timer_id);
    Ok(runtime.status_json(&effects))
}

pub(crate) fn cmd_sync_logout<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let revoke_session = opt_bool(params, "revokeSession", true)?;
    let runtime = require_sync(state)?;
    let (effects, workflow) = runtime.logout_with_options(host, revoke_session);
    Ok(runtime.status_json_with_workflow(&effects, workflow.as_ref()))
}

pub(crate) fn cmd_sync_set_online<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let online = params
        .get("online")
        .and_then(Value::as_bool)
        .ok_or_else(|| {
            (
                "invalid_params",
                "missing required boolean field 'online'".to_owned(),
            )
        })?;
    let (runtime, blob_enc) = split_sync(state)?;
    let (effects, workflow) = runtime.set_online(host, blob_enc, online);
    Ok(runtime.status_json_with_workflow(&effects, workflow.as_ref()))
}

pub(crate) fn cmd_sync_status(
    state: &mut WasmEngineState,
) -> Result<Value, (&'static str, String)> {
    Ok(require_sync(state)?.status_json(&[]))
}

pub(crate) fn cmd_sync_request_document<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let local_id = req_str(params, "localId")?.to_owned();
    let document_id = req_str(params, "documentId")?.to_owned();
    let if_needed = opt_bool(params, "ifNeeded", false)?;
    let runtime = require_sync(state)?;
    if if_needed {
        let mut storage = crate::host_bridge::HostStoragePort::new(host);
        runtime.request_document_sync_if_needed(&mut storage, local_id, document_id);
    } else {
        runtime.request_document_sync(local_id, document_id);
    }
    Ok(runtime.status_json(&[]))
}

pub(crate) fn cmd_sync_request_attachment(
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let local_id = req_str(params, "localId")?.to_owned();
    let document_id = req_str(params, "documentId")?.to_owned();
    let runtime = require_sync(state)?;
    runtime.request_attachment_sync(local_id, document_id);
    Ok(runtime.status_json(&[]))
}

pub(crate) fn cmd_sync_pull_document_page<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let document_id = req_str(params, "documentId")?.to_owned();
    let content_key_epoch = u32::try_from(req_u64(params, "contentKeyEpoch")?).map_err(|_| {
        (
            "invalid_params",
            "'contentKeyEpoch' out of u32 range".to_owned(),
        )
    })?;
    let expected_link_set_manifest_hash =
        req_str(params, "expectedLinkSetManifestHash")?.to_owned();
    let expected_target_hash = req_str(params, "expectedTargetHash")?.to_owned();
    let max_page_updates = match params.get("maxPageUpdates") {
        None | Some(Value::Null) => None,
        Some(raw) => Some(
            raw.as_u64()
                .and_then(|v| u32::try_from(v).ok())
                .ok_or_else(|| {
                    (
                        "invalid_params",
                        "'maxPageUpdates' must be a non-negative 32-bit integer".to_owned(),
                    )
                })?,
        ),
    };
    let frontier = DocumentPullFrontier {
        document_id,
        content_key_epoch,
        expected_link_set_manifest_hash,
        expected_target_hash,
        local_version_vector: opt_str(params, "localVersionVector")?.map(str::to_owned),
        max_page_updates,
        min_lsn: opt_str(params, "minLsn")?.map(str::to_owned),
        processed_through_update_id: opt_str(params, "processedThroughUpdateId")?
            .map(str::to_owned),
        pull_cursor: opt_str(params, "pullCursor")?.map(str::to_owned),
    };
    let runtime = require_sync(state)?;
    let effects = runtime.start_document_pull_page(host, frontier)?;
    Ok(runtime.status_json(&effects))
}

pub(crate) fn cmd_sync_fetch_purge_proof<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let document_id = req_str(params, "documentId")?.to_owned();
    let checkpoint_manifest_hash = opt_str(params, "checkpointManifestHash")?.map(str::to_owned);
    let rt = state.sync.as_mut().ok_or_else(|| {
        crate::cmd_errors::err_msg("sync_not_started", "sync runtime has not been started")
    })?;
    let effects = rt.start_purge_proof_fetch(host, document_id, checkpoint_manifest_hash)?;
    Ok(rt.status_json(&effects))
}

pub(crate) fn cmd_sync_query_container_projections<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let Some(arr) = params.get("containerIds").and_then(Value::as_array) else {
        return Err(crate::cmd_errors::err_msg(
            "invalid_params",
            "missing required 'containerIds' array",
        ));
    };
    if arr.is_empty() {
        return Err(crate::cmd_errors::err_msg(
            "invalid_params",
            "'containerIds' must not be empty",
        ));
    }
    let mut container_ids = Vec::with_capacity(arr.len());
    for raw in arr {
        let Some(cid) = raw.as_str().filter(|s| !s.is_empty()) else {
            return Err(crate::cmd_errors::err_msg(
                "invalid_params",
                "every entry in 'containerIds' must be a non-empty string",
            ));
        };
        container_ids.push(cid.to_owned());
    }
    let include_metadata = opt_bool(params, "includeMetadataDocument", false)?;
    let bypass_cache = opt_bool(params, "bypassCache", false)?;
    let rt = state.sync.as_mut().ok_or_else(|| {
        crate::cmd_errors::err_msg("sync_not_started", "sync runtime has not been started")
    })?;
    let (effects, workflow) =
        rt.start_container_projections_query(host, container_ids, include_metadata, bypass_cache)?;
    Ok(rt.status_json_with_workflow(&effects, workflow.as_ref()))
}

pub(crate) fn cmd_sync_list_document_attachments<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let document_id = req_str(params, "documentId")?.to_owned();
    let rt = state.sync.as_mut().ok_or_else(|| {
        crate::cmd_errors::err_msg("sync_not_started", "sync runtime has not been started")
    })?;
    let effects = rt.start_document_attachments_list(host, document_id)?;
    Ok(rt.status_json(&effects))
}
