//! Legacy JSON command handlers for step-driven Sans-I/O sync (test-only).

use serde_json::Value;
use tearleads_client::ports::PortError;

use crate::commands::{opt_bool, opt_str, req_str};
use crate::host_bridge::EngineHostCallbacks;
use crate::session_state::{SyncHostDeps, WasmEngineState};
use crate::sync::sync_effects::{
    MAX_SYNC_HTTP_BLOB_BODY_BYTES, MAX_SYNC_HTTP_BODY_BYTES, decode_http_response,
};
use crate::sync::sync_runtime::WasmSyncRuntime;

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
    state.require_sync_mut()
}

fn split_sync(
    state: &mut WasmEngineState,
) -> Result<(&mut WasmSyncRuntime, SyncHostDeps<'_>), (&'static str, String)> {
    state.split_sync_mut()
}

pub(crate) fn cmd_sync_request_crawl<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let parent_id = opt_str(params, "parentId")?.map(str::to_owned);
    let container_id = opt_str(params, "containerId")?.map(str::to_owned);
    let reset_backoff = opt_bool(params, "resetBackoff", false)?;
    let retry_item_id = opt_str(params, "retryItemId")?;
    let rt = crate::sync::proto_sync::request_crawl_core(
        host,
        state,
        parent_id,
        container_id,
        reset_backoff,
        retry_item_id,
    )?;
    Ok(rt.status_json(&[]))
}

pub(crate) fn cmd_sync_step<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
) -> Result<Value, (&'static str, String)> {
    let (runtime, mut sync_deps) = split_sync(state)?;
    let effects = runtime.step(host, &mut sync_deps);
    Ok(runtime.status_json(&effects))
}

pub(crate) fn cmd_sync_http_response<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let request_id = req_u64(params, "requestId")?;
    let (runtime, mut sync_deps) = split_sync(state)?;
    let max_body_bytes = if runtime.driver.is_attachment_sync_request(request_id) {
        MAX_SYNC_HTTP_BLOB_BODY_BYTES
    } else {
        MAX_SYNC_HTTP_BODY_BYTES
    };
    let (effects, workflow) = match decode_http_response(params, max_body_bytes) {
        Ok(response) => runtime.deliver_http(host, &mut sync_deps, request_id, Ok(response)),
        Err((_code, message)) => runtime.deliver_http(
            host,
            &mut sync_deps,
            request_id,
            Err(PortError::Io(message)),
        ),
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
    let err =
        crate::cmd_errors::host_http_error(message, opt_bool(params, "responseRejected", false)?);
    let (runtime, mut sync_deps) = split_sync(state)?;
    let (effects, workflow) = runtime.deliver_http(host, &mut sync_deps, request_id, Err(err));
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
    let (runtime, mut sync_deps) = split_sync(state)?;
    let (effects, workflow) = runtime.set_online(host, &mut sync_deps, online);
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
